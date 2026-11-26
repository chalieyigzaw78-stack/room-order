import { Telegraf, Markup } from "telegraf";
import http from "http";
import dotenv from "dotenv";
import { Pool } from "pg";

dotenv.config();

http.createServer((_, res) => res.end("OK")).listen(process.env.PORT || 3000);

// ─────────────────────────────────────────────
// ENVIRONMENT
// ─────────────────────────────────────────────
// Required: BOT_TOKEN, DATABASE_URL, ADMIN_IDS (comma-separated Telegram IDs,
//           the FIRST one is the super admin)
// Optional: HOTEL_NAME, BANK_ACCOUNT, BANK_ACCOUNT_NAME, TZ

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) throw new Error("BOT_TOKEN is not set in environment variables.");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set in environment variables.");

const ENV_ADMIN_IDS = (process.env.ADMIN_IDS || "")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
if (ENV_ADMIN_IDS.length === 0) {
  throw new Error("ADMIN_IDS is not set (comma-separated Telegram IDs; first one is super admin).");
}
const SUPER_ADMIN_ID = ENV_ADMIN_IDS[0];

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const bot = new Telegraf(BOT_TOKEN);

// ─────────────────────────────────────────────
// STATE
// ─────────────────────────────────────────────

type MenuItem = { id: number; name: string; price: number; available: boolean };
type CartLine = { id: number; name: string; price: number; quantity: number };
type Draft = { step?: "room" | "name"; awaitingScreenshotFor?: number };
type EditType =
  | "hotel_name"
  | "bank_account"
  | "bank_name"
  | "add_admin"
  | "item_name"
  | "item_price_new"
  | "item_price_edit";

const carts = new Map<number, CartLine[]>();
const drafts = new Map<number, Draft>();
const userRoom = new Map<number, string>(); // remembered from the room's QR code
const adminEditState = new Map<number, { type: EditType; itemId?: number; newName?: string }>();
const adminIdsCache = new Set<number>();

const runtimeSettings = {
  name: process.env.HOTEL_NAME || "Hotel",
  bankAccount: process.env.BANK_ACCOUNT || "-",
  bankAccountName: process.env.BANK_ACCOUNT_NAME || "-",
};

bot.catch((err, ctx) => {
  console.error(`Bot error for update type ${ctx.updateType}:`, err);
});

// ─────────────────────────────────────────────
// CART HELPERS
// ─────────────────────────────────────────────

function getCart(userId: number): CartLine[] {
  return carts.get(userId) ?? [];
}

function addToCart(userId: number, item: MenuItem) {
  const cart = getCart(userId);
  const existing = cart.find((i) => i.id === item.id);
  if (existing) existing.quantity += 1;
  else cart.push({ id: item.id, name: item.name, price: item.price, quantity: 1 });
  carts.set(userId, cart);
}

function removeFromCart(userId: number, itemId: number) {
  const cart = getCart(userId);
  const existing = cart.find((i) => i.id === itemId);
  if (!existing) return;
  existing.quantity -= 1;
  carts.set(userId, cart.filter((i) => i.quantity > 0));
}

function cartTotal(userId: number): number {
  return getCart(userId).reduce((sum, i) => sum + i.price * i.quantity, 0);
}

// ─────────────────────────────────────────────
// DATABASE SETUP, SETTINGS & ADMINS
// ─────────────────────────────────────────────

async function ensureTables(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admins (
      telegram_id BIGINT PRIMARY KEY,
      added_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS menu_items (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      price INTEGER NOT NULL,
      available BOOLEAN NOT NULL DEFAULT true
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hotel_orders (
      id SERIAL PRIMARY KEY,
      customer_telegram_id BIGINT NOT NULL,
      room_number TEXT NOT NULL,
      guest_name TEXT,
      total_amount INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_payment',
      payment_screenshot_file_id TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hotel_order_items (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES hotel_orders(id) ON DELETE CASCADE,
      item_name TEXT NOT NULL,
      item_price INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1
    )`);
  console.log("Database initialized.");
}

async function getSetting(key: string): Promise<string | null> {
  const result = await pool.query(`SELECT value FROM settings WHERE key = $1`, [key]);
  return result.rows.length ? result.rows[0].value : null;
}

async function setSetting(key: string, value: string): Promise<void> {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = $2`,
    [key, value]
  );
}

async function loadSettings(): Promise<void> {
  runtimeSettings.name = (await getSetting("hotel_name")) ?? runtimeSettings.name;
  runtimeSettings.bankAccount = (await getSetting("bank_account")) ?? runtimeSettings.bankAccount;
  runtimeSettings.bankAccountName =
    (await getSetting("bank_account_name")) ?? runtimeSettings.bankAccountName;
}

async function loadAdmins(): Promise<void> {
  const result = await pool.query(`SELECT telegram_id FROM admins`);
  adminIdsCache.clear();
  for (const row of result.rows) adminIdsCache.add(Number(row.telegram_id));
  if (adminIdsCache.size === 0) {
    for (const id of ENV_ADMIN_IDS) {
      adminIdsCache.add(id);
      await pool.query(
        `INSERT INTO admins (telegram_id) VALUES ($1) ON CONFLICT (telegram_id) DO NOTHING`,
        [id]
      );
    }
  }
  adminIdsCache.add(SUPER_ADMIN_ID);
}

function isAdmin(userId: number) {
  return adminIdsCache.has(Number(userId));
}

function isSuperAdmin(userId: number) {
  return Number(userId) === SUPER_ADMIN_ID;
}

// ─────────────────────────────────────────────
// MENU (DATABASE-BACKED)
// ─────────────────────────────────────────────

async function getMenu(onlyAvailable: boolean): Promise<MenuItem[]> {
  const result = await pool.query(
    `SELECT id, name, price, available FROM menu_items
     ${onlyAvailable ? "WHERE available = true" : ""}
     ORDER BY id`
  );
  return result.rows.map((r: any) => ({
    id: Number(r.id),
    name: String(r.name),
    price: Number(r.price),
    available: Boolean(r.available),
  }));
}

async function getMenuItem(id: number): Promise<MenuItem | null> {
  const result = await pool.query(
    `SELECT id, name, price, available FROM menu_items WHERE id = $1`,
    [id]
  );
  if (result.rows.length === 0) return null;
  const r = result.rows[0];
  return { id: Number(r.id), name: String(r.name), price: Number(r.price), available: r.available };
}

// ─────────────────────────────────────────────
// GUEST MENU TEXT & KEYBOARDS
// ─────────────────────────────────────────────

function roomLine(userId: number): string {
  const room = userRoom.get(userId);
  return room ? `🛏 ክፍል ${room}\n` : "";
}

function buildMenuText(userId: number): string {
  const cart = getCart(userId);
  if (cart.length > 0) {
    const lines = cart.map((i) => `• ${i.name} x${i.quantity} — ${i.price * i.quantity} ብር`);
    return (
      `🛒 የተመረጡ ምግቦች:\n${roomLine(userId)}${lines.join("\n")}\n\n` +
      `ድምር: ${cartTotal(userId)} ብር\n\n${"─".repeat(16)}\nለማዘዝ ምግብ ይምረጡ:`
    );
  }
  return `🍽 እንኳን ደህና መጡ ወደ ${runtimeSettings.name}!\n${roomLine(userId)}\nለክፍልዎ ለማዘዝ ምግብ ይምረጡ:`;
}

async function menuKeyboard(userId: number) {
  const items = await getMenu(true);
  const buttons = items.map((item) =>
    Markup.button.callback(`${item.name} — ${item.price} ብር`, `add_${item.id}`)
  );
  const rows: any[] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));

  if (getCart(userId).length > 0) {
    rows.push([
      Markup.button.callback(
        `🛒 ዝርዝር ይመልከቱ | ✅ ትዕዛዝ ጨርስ — ${cartTotal(userId)} ብር`,
        "checkout"
      ),
    ]);
  }
  return Markup.inlineKeyboard(rows);
}

function cartKeyboard(userId: number) {
  const rows: any[] = getCart(userId).map((item) => [
    Markup.button.callback(`${item.name} x${item.quantity}`, "noop"),
    Markup.button.callback("➖", `remove_${item.id}`),
    Markup.button.callback("➕", `add_${item.id}`),
  ]);
  rows.push([Markup.button.callback("✅ ትዕዛዝ ጨርስ", "checkout")]);
  rows.push([Markup.button.callback("🍽 ወደ ምግብ ዝርዝር ተመለስ", "back_to_menu")]);
  return Markup.inlineKeyboard(rows);
}

async function showMenu(ctx: any) {
  const userId = ctx.from.id;
  const items = await getMenu(true);
  if (items.length === 0) {
    return ctx.reply("የምግብ ዝርዝሩ አሁን አይገኝም። እባክዎ ቆየት ብለው ይሞክሩ!");
  }
  return ctx.reply(buildMenuText(userId), await menuKeyboard(userId));
}

// ─────────────────────────────────────────────
// ADMIN KEYBOARDS
// ─────────────────────────────────────────────

const MANAGE_TITLE = "🍽 የምግብ ዝርዝር ያስተዳድሩ:";

async function manageMenuKeyboard() {
  const items = await getMenu(false);
  const rows: any[] = items.map((item) => [
    Markup.button.callback(
      `${item.available ? "✅" : "❌"} ${item.name} — ${item.price} ብር`,
      `toggle_${item.id}`
    ),
    Markup.button.callback("💰", `price_${item.id}`),
    Markup.button.callback("🗑", `del_${item.id}`),
  ]);
  rows.push([Markup.button.callback("➕ ምግብ ጨምር", "item_add")]);
  rows.push([Markup.button.callback("✔️ ተጠናቋል", "manage_done")]);
  return Markup.inlineKeyboard(rows);
}

async function settingsKeyboard(userId: number) {
  const rows: any[] = [
    [Markup.button.callback("🏨 የሆቴል ስም ቀይር", "settings_name")],
    [Markup.button.callback("🏦 የባንክ ሂሳብ ቁጥር ቀይር", "settings_bank_account")],
    [Markup.button.callback("👤 የባንክ ሂሳብ ስም ቀይር", "settings_bank_name")],
    [Markup.button.callback("📋 የአድሚን ዝርዝር", "settings_list_admins")],
  ];
  if (isSuperAdmin(userId)) {
    rows.push([
      Markup.button.callback("➕ አድሚን ጨምር", "settings_add_admin"),
      Markup.button.callback("➖ አድሚን አስወግድ", "settings_remove_admin"),
    ]);
  }
  rows.push([Markup.button.callback("✔️ ዝጋ", "settings_close")]);
  return Markup.inlineKeyboard(rows);
}

function removeAdminKeyboard() {
  const rows: any[] = [...adminIdsCache]
    .filter((id) => id !== SUPER_ADMIN_ID)
    .map((id) => [Markup.button.callback(`➖ ${id}`, `rm_admin_${id}`)]);
  if (rows.length === 0) {
    rows.push([Markup.button.callback("(ከዋና አድሚን በቀር ሌላ አድሚን የለም)", "noop")]);
  }
  return Markup.inlineKeyboard(rows);
}

function orderButtons(orderId: number, status: string) {
  if (status === "payment_submitted") {
    return Markup.inlineKeyboard([
      [
        Markup.button.callback("✅ አረጋግጥ", `confirm_${orderId}`),
        Markup.button.callback("❌ ውድቅ", `reject_${orderId}`),
      ],
    ]);
  }
  if (status === "confirmed") {
    return Markup.inlineKeyboard([[Markup.button.callback("🚚 ደርሷል", `delivered_${orderId}`)]]);
  }
  return null;
}

// ─────────────────────────────────────────────
// REPORTS
// ─────────────────────────────────────────────

async function buildReport(): Promise<string> {
  const today = new Date().toLocaleDateString("en-GB");
  const result = await pool.query(
    `SELECT room_number, status, total_amount
     FROM hotel_orders
     WHERE created_at >= CURRENT_DATE
       AND status IN ('payment_submitted', 'confirmed', 'delivered')
     ORDER BY room_number`
  );
  if (result.rows.length === 0) {
    return `🌙 የምሽት ሪፖርት — ${today}\n\nዛሬ ምንም ትዕዛዝ አልተቀበለም።`;
  }

  const byRoom = new Map<string, { count: number; total: number }>();
  let revenue = 0;
  let waiting = 0;
  for (const row of result.rows) {
    const amount = Number(row.total_amount);
    const entry = byRoom.get(row.room_number) ?? { count: 0, total: 0 };
    entry.count += 1;
    entry.total += amount;
    byRoom.set(row.room_number, entry);
    if (row.status === "payment_submitted") waiting += 1;
    else revenue += amount;
  }

  const roomLines = [...byRoom.entries()].map(
    ([room, e]) => `🛏 ክፍል ${room}: ${e.count} ትዕዛዝ — ${e.total} ብር`
  );

  return (
    `🌙 የምሽት ሪፖርት — ${today}\n${"═".repeat(24)}\n\n` +
    `💰 የተረጋገጠ ገቢ: ${revenue} ብር\n` +
    `⏳ ማረጋገጫ የሚጠብቁ: ${waiting} ትዕዛዝ\n\n` +
    `${roomLines.join("\n")}\n\n🏨 ${runtimeSettings.name}`
  );
}

async function sendToAdmins(text: string) {
  for (const adminId of adminIdsCache) {
    try {
      await bot.telegram.sendMessage(adminId, text);
    } catch (err) {
      console.error(`Failed to message admin ${adminId}:`, err);
    }
  }
}

function scheduleNightlyReport() {
  const now = new Date();
  const next = new Date();
  next.setHours(21, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  setTimeout(async () => {
    try {
      await sendToAdmins(await buildReport());
    } catch (err) {
      console.error("Nightly report error:", err);
    }
    scheduleNightlyReport();
  }, next.getTime() - now.getTime());
}

// ─────────────────────────────────────────────
// COMMANDS — EVERYONE
// ─────────────────────────────────────────────

bot.start(async (ctx) => {
  const userId = ctx.from.id;
  console.log("Telegram user ID:", userId);
  carts.delete(userId);
  drafts.delete(userId);

  // QR code deep link: https://t.me/<bot>?start=room_204
  const payload = (ctx.startPayload || "").trim();
  const match = /^room_([A-Za-z0-9-]{1,10})$/.exec(payload);
  if (match) userRoom.set(userId, match[1]);

  await showMenu(ctx);

  if (isAdmin(userId)) {
    await setAdminCommands(userId);
    await ctx.reply("🛠 እርስዎ አድሚን ነዎት። ፓነሉን ለመክፈት ይጫኑ:", adminPanelKeyboard());
  }
});

bot.command("menu", async (ctx) => {
  await showMenu(ctx);
});

bot.command("room", async (ctx) => {
  const value = ctx.message.text.split(" ")[1]?.trim();
  if (!value || !/^[A-Za-z0-9-]{1,10}$/.test(value)) {
    return ctx.reply("አጠቃቀም: /room <የክፍል ቁጥር>\nምሳሌ: /room 204");
  }
  userRoom.set(ctx.from.id, value);
  await ctx.reply(`🛏 ክፍል ${value} ተመዝግቧል። ✅`);
  await showMenu(ctx);
});

bot.command("id", (ctx) => {
  ctx.reply(`🆔 የቴሌግራም ID: ${ctx.from.id}`);
});

// ─────────────────────────────────────────────
// COMMANDS — ADMINS
// ─────────────────────────────────────────────

async function sendManage(ctx: any) {
  await ctx.reply(MANAGE_TITLE, await manageMenuKeyboard());
}

async function sendSettings(ctx: any) {
  await ctx.reply(
    `⚙️ ማዋቀሪያ\n\nየአሁኑ መረጃ፦\n` +
      `🏨 ስም: ${runtimeSettings.name}\n` +
      `🏦 ሂሳብ ቁጥር: ${runtimeSettings.bankAccount}\n` +
      `👤 የሂሳብ ስም: ${runtimeSettings.bankAccountName}\n\nለመቀየር ይምረጡ:`,
    await settingsKeyboard(ctx.from.id)
  );
}

async function sendOpenOrders(ctx: any) {
  const result = await pool.query(
    `SELECT o.id, o.room_number, o.guest_name, o.total_amount, o.status,
            STRING_AGG(oi.item_name || ' x' || oi.quantity, ', ') AS items
     FROM hotel_orders o
     LEFT JOIN hotel_order_items oi ON oi.order_id = o.id
     WHERE o.status IN ('payment_submitted', 'confirmed')
     GROUP BY o.id
     ORDER BY o.room_number, o.created_at
     LIMIT 15`
  );
  if (result.rows.length === 0) return ctx.reply("ክፍት ትዕዛዝ የለም። ✅");
  for (const o of result.rows) {
    const statusText =
      o.status === "confirmed"
        ? "✅ ተረጋግጧል — ለማድረስ ዝግጁ"
        : "💳 ክፍያ ተልኳል — ማረጋገጫ ይጠብቃል";
    const kb = orderButtons(Number(o.id), o.status);
    await ctx.reply(
      `#${o.id} — 🛏 ክፍል ${o.room_number}\n👤 ${o.guest_name || "—"}\n${o.items}\nድምር: ${o.total_amount} ብር\n${statusText}`,
      kb ? kb : undefined
    );
  }
}

async function sendReport(ctx: any) {
  await ctx.reply(await buildReport());
}

bot.command("manage", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  await sendManage(ctx);
});

bot.command("settings", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  await sendSettings(ctx);
});

bot.command("orders", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  await sendOpenOrders(ctx);
});

bot.command("report", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  await sendReport(ctx);
});

// Button panel with everything an admin needs, one tap away.
bot.command("admin", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  await ctx.reply("🛠 የአድሚን ፓነል — ይምረጡ:", adminPanelKeyboard());
});

function adminPanelKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("📋 ክፍት ትዕዛዞች", "admin_orders")],
    [Markup.button.callback("🍽 የምግብ ዝርዝር አስተዳድር", "admin_manage")],
    [Markup.button.callback("📊 የዛሬ ሪፖርት", "admin_report")],
    [Markup.button.callback("⚙️ ማዋቀሪያ", "admin_settings")],
    [Markup.button.callback("🛏 የክፍል ሊንኮች (QR)", "admin_roomlink_help")],
  ]);
}

bot.action("admin_orders", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  await ctx.answerCbQuery();
  await sendOpenOrders(ctx);
});
bot.action("admin_manage", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  await ctx.answerCbQuery();
  await sendManage(ctx);
});
bot.action("admin_report", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  await ctx.answerCbQuery();
  await sendReport(ctx);
});
bot.action("admin_settings", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  await ctx.answerCbQuery();
  await sendSettings(ctx);
});
bot.action("admin_roomlink_help", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  await ctx.answerCbQuery();
  await ctx.reply("ለክፍሎች ሊንክ ለማግኘት ይላኩ:\n/roomlink 204\n/roomlink 101-120");
});

bot.command("reply", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  const parts = ctx.message.text.split(" ");
  const orderId = parseInt(parts[1], 10);
  if (parts.length < 3 || isNaN(orderId)) {
    return ctx.reply("አጠቃቀም: /reply <order_id> <መልዕክት>\nምሳሌ: /reply 42 ትዕዛዝዎ እየተዘጋጀ ነው!");
  }
  const result = await pool.query(
    `SELECT customer_telegram_id, room_number FROM hotel_orders WHERE id = $1`,
    [orderId]
  );
  if (result.rows.length === 0) return ctx.reply(`ትዕዛዝ #${orderId} አልተገኘም።`);
  try {
    await bot.telegram.sendMessage(
      result.rows[0].customer_telegram_id,
      `📨 ${runtimeSettings.name}:\n\n${parts.slice(2).join(" ")}`
    );
    ctx.reply(`✅ መልዕክት ለክፍል ${result.rows[0].room_number} (ትዕዛዝ #${orderId}) ተልኳል።`);
  } catch {
    ctx.reply("❌ መልዕክት መላክ አልተቻለም። እንግዳው ቦቱን አቁሞ ሊሆን ይችላል።");
  }
});

// /roomlink 204        → one link
// /roomlink 101-120    → links for a range (numbers only)
bot.command("roomlink", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  const arg = ctx.message.text.split(" ")[1]?.trim();
  if (!arg) {
    return ctx.reply("አጠቃቀም:\n/roomlink 204\n/roomlink 101-120 (ከ100 ክፍሎች አይበልጥም)");
  }

  const rooms: string[] = [];
  const range = /^(\d{1,5})-(\d{1,5})$/.exec(arg);
  if (range) {
    const from = Number(range[1]);
    const to = Number(range[2]);
    if (to < from || to - from >= 100) {
      return ctx.reply("ክልሉ ትክክል አይደለም (ከ100 ክፍሎች አይበልጥም)።");
    }
    for (let n = from; n <= to; n++) rooms.push(String(n));
  } else if (/^[A-Za-z0-9]{1,10}$/.test(arg)) {
    rooms.push(arg);
  } else {
    return ctx.reply("የክፍል ቁጥሩ ትክክል አይደለም።");
  }

  const username = ctx.botInfo.username;
  const lines = rooms.map((r) => `ክፍል ${r}: https://t.me/${username}?start=room_${r}`);
  await ctx.reply("📎 ለእያንዳንዱ ክፍል የQR ኮድ ለመስራት እነዚህን ሊንኮች ይጠቀሙ:");
  for (let i = 0; i < lines.length; i += 40) {
    await ctx.reply(lines.slice(i, i + 40).join("\n"));
  }
});

// ─────────────────────────────────────────────
// SETTINGS ACTIONS
// ─────────────────────────────────────────────

function startSettingEdit(
  action: string,
  type: EditType,
  prompt: () => string
) {
  bot.action(action, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
    adminEditState.set(ctx.from.id, { type });
    await ctx.answerCbQuery();
    await ctx.reply(prompt());
  });
}

startSettingEdit("settings_name", "hotel_name", () => `🏨 አዲሱን የሆቴል ስም ይላኩ (የአሁኑ: ${runtimeSettings.name}):`);
startSettingEdit("settings_bank_account", "bank_account", () => `🏦 አዲሱን የባንክ ሂሳብ ቁጥር ይላኩ (የአሁኑ: ${runtimeSettings.bankAccount}):`);
startSettingEdit("settings_bank_name", "bank_name", () => `👤 አዲሱን የባንክ ሂሳብ ስም ይላኩ (የአሁኑ: ${runtimeSettings.bankAccountName}):`);

bot.action("settings_list_admins", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  await ctx.answerCbQuery();
  const lines = [...adminIdsCache].map((id) =>
    id === SUPER_ADMIN_ID ? `👑 ${id} (ዋና አድሚን)` : `👤 ${id}`
  );
  await ctx.reply(`📋 የአድሚን ዝርዝር:\n\n${lines.join("\n")}`);
});

bot.action("settings_add_admin", async (ctx) => {
  if (!isSuperAdmin(ctx.from.id)) return ctx.answerCbQuery("የዋና አድሚን ብቻ ስልጣን አለው።");
  adminEditState.set(ctx.from.id, { type: "add_admin" });
  await ctx.answerCbQuery();
  await ctx.reply(
    "➕ አዲሱን አድሚን የቴሌግራም ID ይላኩ።\n\nID ለማግኘት: አዲሱ ሰው ቦቱን ከፍቶ /id ብሎ ይላክልዎት።"
  );
});

bot.action("settings_remove_admin", async (ctx) => {
  if (!isSuperAdmin(ctx.from.id)) return ctx.answerCbQuery("የዋና አድሚን ብቻ ስልጣን አለው።");
  await ctx.answerCbQuery();
  await ctx.reply("➖ የትኛውን አድሚን ማስወገድ ይፈልጋሉ?", removeAdminKeyboard());
});

bot.action(/^rm_admin_(\d+)$/, async (ctx) => {
  if (!isSuperAdmin(ctx.from.id)) return ctx.answerCbQuery("የዋና አድሚን ብቻ ስልጣን አለው።");
  const targetId = Number(ctx.match[1]);
  if (targetId === SUPER_ADMIN_ID) return ctx.answerCbQuery("ዋና አድሚን ሊወገድ አይችልም።");
  await pool.query(`DELETE FROM admins WHERE telegram_id = $1`, [targetId]);
  adminIdsCache.delete(targetId);
  await clearAdminCommands(targetId);
  await ctx.answerCbQuery("ተወግዷል ✅");
  try {
    await ctx.editMessageText(`✅ አድሚን ${targetId} ተወግዷል።`);
  } catch {}
});

bot.action("settings_close", async (ctx) => {
  await ctx.answerCbQuery("ተዘግቷል");
  try {
    await ctx.editMessageText("⚙️ ማዋቀሪያ ተዘግቷል።");
  } catch {}
});

// ─────────────────────────────────────────────
// FOOD LIST MANAGEMENT ACTIONS (ADD / REMOVE / PRICE / ON-OFF)
// ─────────────────────────────────────────────

bot.action(/^toggle_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  const id = Number(ctx.match[1]);
  const result = await pool.query(
    `UPDATE menu_items SET available = NOT available WHERE id = $1 RETURNING name, available`,
    [id]
  );
  if (result.rows.length === 0) return ctx.answerCbQuery("ምግቡ አልተገኘም።");
  const row = result.rows[0];
  await ctx.answerCbQuery(`${row.name} አሁን ${row.available ? "✅ አለ" : "❌ የለም"}`);
  try {
    await ctx.editMessageReplyMarkup((await manageMenuKeyboard()).reply_markup);
  } catch {}
});

bot.action(/^price_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  const item = await getMenuItem(Number(ctx.match[1]));
  if (!item) return ctx.answerCbQuery("ምግቡ አልተገኘም።");
  adminEditState.set(ctx.from.id, { type: "item_price_edit", itemId: item.id });
  await ctx.answerCbQuery();
  await ctx.reply(`${item.name} (አሁን ${item.price} ብር) — አዲስ ዋጋ ያስገቡ (በቁጥር ብቻ):`);
});

bot.action("item_add", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  adminEditState.set(ctx.from.id, { type: "item_name" });
  await ctx.answerCbQuery();
  await ctx.reply("➕ የአዲሱን ምግብ ስም ይላኩ:");
});

bot.action(/^del_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  const item = await getMenuItem(Number(ctx.match[1]));
  if (!item) return ctx.answerCbQuery("ምግቡ አልተገኘም።");
  await ctx.answerCbQuery();
  try {
    await ctx.editMessageText(
      `🗑 "${item.name}" ከዝርዝሩ ይሰረዝ?`,
      Markup.inlineKeyboard([
        [
          Markup.button.callback("✅ አዎ ሰርዝ", `delok_${item.id}`),
          Markup.button.callback("↩️ አይ", "delno"),
        ],
      ])
    );
  } catch {}
});

bot.action(/^delok_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  const id = Number(ctx.match[1]);
  await pool.query(`DELETE FROM menu_items WHERE id = $1`, [id]);
  await ctx.answerCbQuery("ተሰርዟል ✅");
  try {
    await ctx.editMessageText(MANAGE_TITLE, await manageMenuKeyboard());
  } catch {}
});

bot.action("delno", async (ctx) => {
  await ctx.answerCbQuery();
  try {
    await ctx.editMessageText(MANAGE_TITLE, await manageMenuKeyboard());
  } catch {}
});

bot.action("manage_done", async (ctx) => {
  await ctx.answerCbQuery("ተጠናቋል!");
  try {
    await ctx.editMessageText("የምግብ ዝርዝር በተሳካ ሁኔታ ተዘምኗል። ✅");
  } catch {}
});

// ─────────────────────────────────────────────
// ORDER ACTIONS (ADMIN BUTTONS ON EACH ORDER)
// ─────────────────────────────────────────────

async function changeOrderStatus(
  ctx: any,
  orderId: number,
  from: string,
  to: string,
  guestMessage: (room: string) => string,
  toast: string
) {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("አልተፈቀደም።");
  const result = await pool.query(
    `UPDATE hotel_orders SET status = $3 WHERE id = $1 AND status = $2
     RETURNING customer_telegram_id, room_number`,
    [orderId, from, to]
  );
  if (result.rows.length === 0) {
    return ctx.answerCbQuery("ትዕዛዙ አስቀድሞ ተስተናግዷል።");
  }
  await ctx.answerCbQuery(toast);

  const next = orderButtons(orderId, to);
  try {
    await ctx.editMessageReplyMarkup(next ? next.reply_markup : { inline_keyboard: [] });
  } catch {}

  try {
    await bot.telegram.sendMessage(
      result.rows[0].customer_telegram_id,
      guestMessage(result.rows[0].room_number)
    );
  } catch {}
}

bot.action(/^confirm_(\d+)$/, (ctx) =>
  changeOrderStatus(
    ctx,
    Number(ctx.match[1]),
    "payment_submitted",
    "confirmed",
    () => `✅ ትዕዛዝ #${ctx.match[1]} ተረጋግጧል! ${runtimeSettings.name} እያዘጋጀ ነው። 🍽`,
    "ተረጋግጧል ✅"
  )
);

bot.action(/^reject_(\d+)$/, (ctx) =>
  changeOrderStatus(
    ctx,
    Number(ctx.match[1]),
    "payment_submitted",
    "rejected",
    () =>
      `❌ ትዕዛዝ #${ctx.match[1]} ክፍያው ሊረጋገጥ አልቻለም። እባክዎ ሬስቶራንቱን ወይም ሪሴፕሽንን ያነጋግሩ።`,
    "ውድቅ ተደርጓል"
  )
);

bot.action(/^delivered_(\d+)$/, (ctx) =>
  changeOrderStatus(
    ctx,
    Number(ctx.match[1]),
    "confirmed",
    "delivered",
    (room) => `🚚 ትዕዛዝ #${ctx.match[1]} ወደ ክፍል ${room} ደርሷል። መልካም ጊዜ! 🙏`,
    "ደርሷል 🚚"
  )
);

// ─────────────────────────────────────────────
// GUEST ACTIONS
// ─────────────────────────────────────────────

bot.action(/^add_(\d+)$/, async (ctx) => {
  const userId = ctx.from.id;
  const item = await getMenuItem(Number(ctx.match[1]));
  if (!item || !item.available) return ctx.answerCbQuery("ይቅርታ፣ ይህ ምግብ አሁን አይገኝም።");
  addToCart(userId, item);
  await ctx.answerCbQuery(`${item.name} ታክሏል ✅`);
  try {
    await ctx.editMessageText(buildMenuText(userId), await menuKeyboard(userId));
  } catch {}
});

bot.action(/^remove_(\d+)$/, async (ctx) => {
  removeFromCart(ctx.from.id, Number(ctx.match[1]));
  await ctx.answerCbQuery("ተወግዷል");
  await showCart(ctx);
});

bot.action("noop", async (ctx) => {
  await ctx.answerCbQuery();
});

bot.action("back_to_menu", async (ctx) => {
  await ctx.answerCbQuery();
  try {
    await ctx.editMessageText(buildMenuText(ctx.from.id), await menuKeyboard(ctx.from.id));
  } catch {}
});

async function showCart(ctx: any) {
  const userId = ctx.from.id;
  const cart = getCart(userId);
  if (cart.length === 0) {
    try {
      return await ctx.editMessageText(buildMenuText(userId), await menuKeyboard(userId));
    } catch {
      return ctx.reply(buildMenuText(userId), await menuKeyboard(userId));
    }
  }
  const lines = cart.map((i) => `• ${i.name} x${i.quantity} — ${i.price * i.quantity} ብር`);
  const text = `🛒 የምግብ ዝርዝርዎ:\n${roomLine(userId)}\n${lines.join("\n")}\n\nድምር: ${cartTotal(userId)} ብር`;
  try {
    await ctx.editMessageText(text, cartKeyboard(userId));
  } catch {
    await ctx.reply(text, cartKeyboard(userId));
  }
}

// ─────────────────────────────────────────────
// CHECKOUT
// ─────────────────────────────────────────────

bot.action("checkout", async (ctx) => {
  const userId = ctx.from.id;
  if (getCart(userId).length === 0) return ctx.answerCbQuery("የምግብ ዝርዝርዎ ባዶ ነው።");
  await ctx.answerCbQuery();

  if (!userRoom.get(userId)) {
    drafts.set(userId, { step: "room" });
    return ctx.reply("እባክዎ የክፍል ቁጥርዎን ይላኩ:");
  }
  drafts.set(userId, { step: "name" });
  await ctx.reply(`🛏 ክፍል ${userRoom.get(userId)}\n\nእባክዎ ስምዎን ይላኩ:`);
});

async function finalizeOrder(ctx: any, guestName: string) {
  const userId = ctx.from.id;
  const room = userRoom.get(userId)!;
  const cart = getCart(userId);
  if (cart.length === 0) {
    drafts.delete(userId);
    return ctx.reply("የምግብ ዝርዝርዎ ባዶ ነው። ለማዘዝ /menu ይጫኑ።");
  }
  const total = cartTotal(userId);

  const result = await pool.query(
    `INSERT INTO hotel_orders (customer_telegram_id, room_number, guest_name, total_amount, status)
     VALUES ($1, $2, $3, $4, 'pending_payment') RETURNING id`,
    [userId, room, guestName, total]
  );
  const orderId = Number(result.rows[0].id);

  for (const item of cart) {
    await pool.query(
      `INSERT INTO hotel_order_items (order_id, item_name, item_price, quantity)
       VALUES ($1, $2, $3, $4)`,
      [orderId, item.name, item.price, item.quantity]
    );
  }

  const summary = cart
    .map((i) => `• ${i.name} x${i.quantity} — ${i.price * i.quantity} ብር`)
    .join("\n");

  drafts.set(userId, { awaitingScreenshotFor: orderId });
  carts.delete(userId);

  await ctx.reply(
    `ትዕዛዝ #${orderId} ተቀብለናል! ✅\n🛏 ክፍል ${room}\n\n${summary}\n\nድምር: ${total} ብር\n\n` +
      `እባክዎ ወደ ሂሳብ ቁጥሩ ያስተላልፉ:\n🏦 የኢትዮጵያ ንግድ ባንክ (CBE)\n` +
      `ሂሳብ ቁጥር: ${runtimeSettings.bankAccount}\n` +
      `ስም: ${runtimeSettings.bankAccountName}\n\n` +
      `ክፍያ ከፈጸሙ በኋላ የክፍያ ስክሪንሾት እዚህ ይላኩ።`
  );
}

// ─────────────────────────────────────────────
// TEXT HANDLER
// ─────────────────────────────────────────────

bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const raw = ctx.message.text.trim();

  // ── Admin typing a new value (settings / menu items / price) ──
  if (isAdmin(userId) && adminEditState.has(userId)) {
    const state = adminEditState.get(userId)!;

    if (state.type === "add_admin") {
      if (!isSuperAdmin(userId)) {
        adminEditState.delete(userId);
        return;
      }
      if (!/^\d+$/.test(raw)) {
        return ctx.reply("የቴሌግራም ID ቁጥር ብቻ (ለምሳሌ 123456789) መሆን አለበት። እባክዎ እንደገና ይላኩ:");
      }
      const newAdminId = Number(raw);
      await pool.query(
        `INSERT INTO admins (telegram_id) VALUES ($1) ON CONFLICT (telegram_id) DO NOTHING`,
        [newAdminId]
      );
      adminIdsCache.add(newAdminId);
      adminEditState.delete(userId);
      await setAdminCommands(newAdminId);
      await ctx.reply(`✅ አድሚን ${newAdminId} ታክሏል።`);
      try {
        await bot.telegram.sendMessage(
          newAdminId,
          `🎉 የ${runtimeSettings.name} አድሚን ሆነዋል።\n\nለማስተዳደር /manage ወይም /settings ይጫኑ።`
        );
      } catch {}
      return;
    }

    if (!raw) return ctx.reply("ባዶ መሆን የለበትም። እባክዎ እንደገና ይላኩ:");

    if (state.type === "hotel_name") {
      await setSetting("hotel_name", raw);
      runtimeSettings.name = raw;
      adminEditState.delete(userId);
      return ctx.reply(`✅ የሆቴል ስም ወደ "${raw}" ተቀይሯል።`);
    }

    if (state.type === "bank_account") {
      await setSetting("bank_account", raw);
      runtimeSettings.bankAccount = raw;
      adminEditState.delete(userId);
      return ctx.reply(`✅ የባንክ ሂሳብ ቁጥር ወደ "${raw}" ተቀይሯል።`);
    }

    if (state.type === "bank_name") {
      await setSetting("bank_account_name", raw);
      runtimeSettings.bankAccountName = raw;
      adminEditState.delete(userId);
      return ctx.reply(`✅ የባንክ ሂሳብ ስም ወደ "${raw}" ተቀይሯል።`);
    }

    if (state.type === "item_name") {
      if (raw.length > 40) return ctx.reply("ስሙ በጣም ረጅም ነው (ከ40 ፊደል አይበልጥም)። እንደገና ይላኩ:");
      adminEditState.set(userId, { type: "item_price_new", newName: raw });
      return ctx.reply(`"${raw}" — ዋጋ ያስገቡ (በቁጥር ብቻ):`);
    }

    if (state.type === "item_price_new" || state.type === "item_price_edit") {
      if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
        return ctx.reply("እባክዎ ትክክለኛ ዋጋ (አዎንታዊ ቁጥር) ያስገቡ:");
      }
      const price = Number(raw);
      adminEditState.delete(userId);

      if (state.type === "item_price_new") {
        await pool.query(`INSERT INTO menu_items (name, price) VALUES ($1, $2)`, [
          state.newName,
          price,
        ]);
        await ctx.reply(`✅ "${state.newName}" — ${price} ብር ታክሏል።`);
      } else {
        const result = await pool.query(
          `UPDATE menu_items SET price = $2 WHERE id = $1 RETURNING name`,
          [state.itemId, price]
        );
        if (result.rows.length === 0) return ctx.reply("ምግቡ አልተገኘም።");
        await ctx.reply(`✅ ${result.rows[0].name} ዋጋ ወደ ${price} ብር ተቀይሯል።`);
      }
      return ctx.reply(MANAGE_TITLE, await manageMenuKeyboard());
    }
  }

  // ── Guest checkout steps ──
  const draft = drafts.get(userId);
  if (!draft?.step) return;

  if (draft.step === "room") {
    if (!/^[A-Za-z0-9-]{1,10}$/.test(raw)) {
      return ctx.reply("የክፍል ቁጥሩ ትክክል አይደለም። እባክዎ እንደገና ይላኩ (ምሳሌ: 204):");
    }
    userRoom.set(userId, raw);
    drafts.set(userId, { step: "name" });
    return ctx.reply(`🛏 ክፍል ${raw}\n\nእባክዎ ስምዎን ይላኩ:`);
  }

  if (draft.step === "name") {
    if (raw.length > 60) return ctx.reply("ስሙ በጣም ረጅም ነው። እንደገና ይላኩ:");
    return finalizeOrder(ctx, raw);
  }
});

// ─────────────────────────────────────────────
// PAYMENT SCREENSHOT
// ─────────────────────────────────────────────

bot.on("photo", async (ctx) => {
  const userId = ctx.from.id;
  const orderId = drafts.get(userId)?.awaitingScreenshotFor;
  if (!orderId) return ctx.reply("ፎቶ አልጠበቅሁም። ለማዘዝ /menu ይጫኑ።");

  const photos = ctx.message.photo;
  const fileId = photos[photos.length - 1].file_id;

  await pool.query(
    `UPDATE hotel_orders SET payment_screenshot_file_id = $1, status = 'payment_submitted' WHERE id = $2`,
    [fileId, orderId]
  );

  await ctx.reply(
    `እናመሰግናለን! የክፍያ ስክሪንሾትዎ ለትዕዛዝ #${orderId} ደርሷል። ${runtimeSettings.name} በቅርቡ ያረጋግጥልዎታል። 🙏`
  );

  const orderResult = await pool.query(`SELECT * FROM hotel_orders WHERE id = $1`, [orderId]);
  const order = orderResult.rows[0];
  const itemsResult = await pool.query(`SELECT * FROM hotel_order_items WHERE order_id = $1`, [orderId]);
  const itemLines = itemsResult.rows
    .map((i: any) => `• ${i.item_name} x${i.quantity} — ${i.item_price * i.quantity} ብር`)
    .join("\n");

  const caption =
    `🆕 ትዕዛዝ #${order.id} — 🛏 ክፍል ${order.room_number}\n` +
    `👤 ${order.guest_name || "—"}\n\n${itemLines}\n\nድምር: ${order.total_amount} ብር\n\n` +
    `💬 ለእንግዳው ለመልስ: /reply ${order.id} <መልዕክት>`;

  const kb = orderButtons(Number(order.id), "payment_submitted")!;
  for (const adminId of adminIdsCache) {
    try {
      await bot.telegram.sendPhoto(adminId, fileId, { caption, reply_markup: kb.reply_markup });
    } catch (err) {
      console.error(`Failed to notify admin ${adminId}:`, err);
    }
  }

  drafts.delete(userId);
});

// ─────────────────────────────────────────────
// TELEGRAM COMMAND MENU (the "/" button next to the message box)
// ─────────────────────────────────────────────

const GUEST_COMMANDS = [
  { command: "start", description: "🍽 ምናሌ ክፈት" },
  { command: "menu", description: "🍽 የምግብ ዝርዝር" },
  { command: "room", description: "🛏 የክፍል ቁጥር ያስገቡ" },
  { command: "id", description: "🆔 የቴሌግራም ID ያሳይ" },
];

const ADMIN_COMMANDS = [
  { command: "admin", description: "🛠 የአድሚን ፓነል (አዝራሮች)" },
  { command: "orders", description: "📋 ክፍት ትዕዛዞች" },
  { command: "manage", description: "🍽 የምግብ ዝርዝር አስተዳድር" },
  { command: "report", description: "📊 የዛሬ ሪፖርት" },
  { command: "settings", description: "⚙️ ማዋቀሪያ" },
  { command: "roomlink", description: "🛏 የክፍል QR ሊንኮች" },
  { command: "reply", description: "💬 ለእንግዳ መልስ ላክ" },
  ...GUEST_COMMANDS,
];

async function setAdminCommands(adminId: number) {
  try {
    await bot.telegram.setMyCommands(ADMIN_COMMANDS, {
      scope: { type: "chat", chat_id: adminId },
    });
  } catch {
    // The admin hasn't opened the bot yet; they get the list after their first /start.
  }
}

async function clearAdminCommands(adminId: number) {
  try {
    await bot.telegram.deleteMyCommands({ scope: { type: "chat", chat_id: adminId } });
  } catch {}
}

async function registerCommands() {
  await bot.telegram.setMyCommands(GUEST_COMMANDS);
  for (const adminId of adminIdsCache) await setAdminCommands(adminId);
}

// ─────────────────────────────────────────────
// STARTUP
// ─────────────────────────────────────────────

ensureTables()
  .then(loadAdmins)
  .then(loadSettings)
  .then(() => bot.launch({ dropPendingUpdates: true }))
  .then(() => {
    console.log(`${runtimeSettings.name} bot is running.`);
    scheduleNightlyReport();
    return registerCommands();
  })
  .catch((err) => console.error("Startup error:", err));

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
