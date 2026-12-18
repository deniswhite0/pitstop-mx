// Telegram webhook for PITSTOP MX. Uses service-role credentials only on the server.
// Supports: /start, /catalog, /status.
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-telegram-bot-api-secret-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type Json = Record<string, unknown>;
const env = (key: string) => Deno.env.get(key) ?? "";
const supabaseUrl = env("SUPABASE_URL").replace(/\/+$/, "");
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
const botToken = env("TELEGRAM_BOT_TOKEN");
const webhookSecret = env("TELEGRAM_WEBHOOK_SECRET");
const siteUrl = env("PITSTOP_SITE_URL") || "https://pitstop-mx.ru";

function html(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}
function price(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? `${Math.round(n).toLocaleString("ru-RU")} ₽` : "Цена уточняется";
}
async function db(path: string): Promise<any> {
  const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, Accept: "application/json" },
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
  return await r.json();
}
async function telegram(method: string, payload: Json): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  const data = await r.json();
  if (!r.ok || !data.ok) throw new Error(data.description || `Telegram ${r.status}`);
  return data.result;
}
async function send(chatId: number | string, text: string, parseMode = "HTML") {
  return await telegram("sendMessage", { chat_id: chatId, text, parse_mode: parseMode, disable_web_page_preview: true });
}
async function linkedProfile(telegramId: number | string): Promise<any | null> {
  const rows = await db(`pitstop_user_profiles?telegram_id=eq.${encodeURIComponent(String(telegramId))}&telegram_verified_at=not.is.null&select=user_id,telegram_id,display_name&limit=1`);
  return rows?.[0] ?? null;
}
function currentTallinnWeekStart(now = new Date()): number {
  const tz = "Europe/Tallinn";
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  const year = get("year"), month = get("month"), day = get("day");
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const mondayOffset = (weekday + 6) % 7;
  const guessedUtc = Date.UTC(year, month - 1, day - mondayOffset);
  const midnightParts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(guessedUtc));
  const val = (type: string) => Number(midnightParts.find((p) => p.type === type)?.value || 0);
  const localRepresentation = Date.UTC(val("year"), val("month") - 1, val("day"), val("hour"), val("minute"), val("second"));
  const offsetMs = localRepresentation - guessedUtc;
  return guessedUtc - offsetMs;
}
function getWeeklyDeal(state: any, bikes: any[]): { bikeId: string; pct: number; price: number } | null {
  const cfg = state?.bikeOfWeek || {};
  if (cfg.mode === "off") return null;
  const now = Date.now();
  const weekStart = currentTallinnWeekStart(new Date(now));
  const weekEnd = weekStart + 7 * 86400000;
  let bike: any = null;
  let end = weekEnd;
  if (cfg.mode === "manual") {
    bike = bikes.find((b) => String(b.id) === String(cfg.bikeId) && b.status !== "Продан");
    if (Number(cfg.endsAt) > 0) end = Number(cfg.endsAt);
  } else {
    const available = bikes.filter((b) => b.status === "В наличии");
    if (available.length) {
      const idx = Math.floor(weekStart / (7 * 86400000)) % available.length;
      bike = available[(idx + available.length) % available.length];
    }
  }
  if (!bike || end <= now) return null;
  const pct = Math.min(50, Math.max(1, Number(cfg.percent) || 5));
  return { bikeId: String(bike.id), pct, price: Math.round(Number(bike.price || 0) * (1 - pct / 100) / 500) * 500 };
}
async function showCatalog(chatId: number | string) {
  const rows = await db("pitstop_state?id=eq.main&select=payload&limit=1");
  const state = rows?.[0]?.payload?.state ?? rows?.[0]?.payload ?? {};
  const bikes = Array.isArray(state.bikes) ? state.bikes : [];
  const visible = bikes.filter((b: any) => b && !["hidden", "draft"].includes(String(b.publicationStatus || "published").toLowerCase())).slice(0, 10);
  if (!visible.length) {
    await send(chatId, `Сейчас каталог пуст или временно недоступен. Откройте сайт: ${html(siteUrl)}`, "HTML");
    return;
  }
  const weekly = getWeeklyDeal(state, bikes);
  const lines = visible.map((b: any, i: number) => {
    const title = html(b.title || "Модель без названия");
    const status = html(b.status || "Уточняйте наличие");
    const isWeekly = weekly?.bikeId === String(b.id) && b.status !== "Продан";
    const currentPrice = isWeekly ? price(weekly.price) : price(b.price);
    const oldPrice = isWeekly ? ` <s>${price(b.price)}</s>` : "";
    const week = isWeekly ? ` • <b>Байк недели −${weekly.pct}%</b>` : "";
    return `${i + 1}. <b>${title}</b> — ${currentPrice}${oldPrice}\n   ${status}${week}`;
  });
  await send(chatId, `<b>Каталог PITSTOP MX</b>\n\n${lines.join("\n\n")}\n\nПолный каталог, фото и карточки моделей: ${html(siteUrl)}#catalogSection`);
}
async function showStatus(chatId: number | string, telegramId: number | string) {
  const profile = await linkedProfile(telegramId);
  if (!profile?.user_id) {
    await send(chatId, `Чтобы смотреть свои брони, сначала войдите на сайте через Telegram и привяжите этот аккаунт: ${html(siteUrl)}\n\nЗатем снова отправьте /status.`);
    return;
  }
  const orders = await db(`pitstop_orders?owner_user_id=eq.${encodeURIComponent(profile.user_id)}&select=id,order_type,payload,created_at&order=created_at.desc&limit=10`);
  if (!orders?.length) {
    await send(chatId, "Пока не нашёл заявок, связанных с этим Telegram-аккаунтом.");
    return;
  }
  const lines = orders.map((row: any) => {
    const p = row.payload || {};
    return `• <b>${html(p.bikeTitle || "Заявка")}</b>\n  Статус: <b>${html(p.orderStatus || "Новая")}</b>\n  Номер: <code>${html(row.id)}</code>\n  Дата: ${html(new Date(row.created_at).toLocaleDateString("ru-RU"))}`;
  });
  await send(chatId, `<b>Ваши заявки PITSTOP MX</b>\n\n${lines.join("\n\n")}`);
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: corsHeaders });
  if (!supabaseUrl || !serviceKey || !botToken || !webhookSecret) {
    return new Response("Server secrets are not configured", { status: 500, headers: corsHeaders });
  }
  if (req.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret) {
    return new Response("Unauthorized", { status: 401, headers: corsHeaders });
  }
  try {
    const update = await req.json();
    const message = update?.message;
    const chatId = message?.chat?.id;
    const fromId = message?.from?.id;
    const raw = String(message?.text || "").trim();
    if (!chatId || !fromId || !raw) return new Response("ok", { headers: corsHeaders });
    const command = raw.split(/\s+/)[0].split("@")[0].toLowerCase();
    if (command === "/start") {
      const profile = await linkedProfile(fromId);
      await send(chatId, profile
        ? `Привет, ${html(profile.display_name || "друг")}! PITSTOP MX на связи.\n\n/catalog — каталог байков\n/status — статус ваших броней и заявок\n\n${html(siteUrl)}`
        : `Привет! Это бот PITSTOP MX.\n\n/catalog — каталог байков\n/status — статус брони после привязки Telegram на сайте.\n\nОткройте ${html(siteUrl)}, войдите через Telegram, затем вернитесь сюда и нажмите /start ещё раз.`);
    } else if (command === "/catalog") {
      await showCatalog(chatId);
    } else if (command === "/status") {
      await showStatus(chatId, fromId);
    } else {
      await send(chatId, "Команды: /catalog — каталог; /status — ваши заявки; /start — помощь.");
    }
    return new Response("ok", { headers: corsHeaders });
  } catch (error) {
    console.error("PITSTOP Telegram webhook:", error);
    return new Response("ok", { headers: corsHeaders }); // avoid Telegram retry storms; inspect Edge Function logs.
  }
});

export {};
