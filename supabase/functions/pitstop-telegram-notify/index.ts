// Queue worker. Invoke from a trusted cron every minute with x-pitstop-worker-secret.
const env = (key: string) => Deno.env.get(key) ?? "";
const supabaseUrl = env("SUPABASE_URL").replace(/\/+$/, "");
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
const botToken = env("TELEGRAM_BOT_TOKEN");
const workerSecret = env("PITSTOP_WORKER_SECRET");

async function rest(path: string, init: RequestInit = {}): Promise<any> {
  const headers = new Headers(init.headers || {});
  headers.set("apikey", serviceKey);
  headers.set("Authorization", `Bearer ${serviceKey}`);
  headers.set("Accept", "application/json");
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, { ...init, headers });
  const txt = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${txt}`);
  return txt ? JSON.parse(txt) : null;
}
async function sendTelegram(chatId: string, text: string) {
  const r = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  const d = await r.json();
  if (!r.ok || !d.ok) throw new Error(d.description || `Telegram ${r.status}`);
}
Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!supabaseUrl || !serviceKey || !botToken || !workerSecret) return new Response("Missing server secrets", { status: 500 });
  if (req.headers.get("x-pitstop-worker-secret") !== workerSecret) return new Response("Unauthorized", { status: 401 });
  try {
    const rows = await rest("pitstop_telegram_notification_queue?sent_at=is.null&select=id,order_id,user_id,order_status,order_type,bike_title,attempts&order=created_at.asc&limit=25");
    let sent = 0, skipped = 0, failed = 0;
    for (const row of rows || []) {
      try {
        if (!row.user_id) {
          await rest(`pitstop_telegram_notification_queue?id=eq.${row.id}`, { method: "PATCH", body: JSON.stringify({ sent_at: new Date().toISOString(), last_error: "No linked user_id" }) });
          skipped++; continue;
        }
        const profiles = await rest(`pitstop_user_profiles?user_id=eq.${encodeURIComponent(row.user_id)}&telegram_verified_at=not.is.null&select=telegram_id&limit=1`);
        const chatId = profiles?.[0]?.telegram_id ? String(profiles[0].telegram_id) : "";
        if (!chatId) {
          await rest(`pitstop_telegram_notification_queue?id=eq.${row.id}`, { method: "PATCH", body: JSON.stringify({ sent_at: new Date().toISOString(), last_error: "Telegram not linked/verified" }) });
          skipped++; continue;
        }
        const title = String(row.bike_title || "Заявка PITSTOP MX").slice(0, 160);
        const type = row.order_type === "buyout" ? "заявки на выкуп" : row.order_type === "tradein" ? "заявки на трейд-ин" : "брони";
        const message = `PITSTOP MX: обновился статус ${type}.\n${title}\nСтатус: ${row.order_status}\nНомер: ${row.order_id}\n\nПодробности: ${env("PITSTOP_SITE_URL") || ""}`;
        await sendTelegram(chatId, message);
        await rest(`pitstop_telegram_notification_queue?id=eq.${row.id}`, { method: "PATCH", body: JSON.stringify({ sent_at: new Date().toISOString(), attempts: Number(row.attempts || 0) + 1, last_error: null }) });
        sent++;
      } catch (error) {
        failed++;
        await rest(`pitstop_telegram_notification_queue?id=eq.${row.id}`, { method: "PATCH", body: JSON.stringify({ attempts: Number(row.attempts || 0) + 1, last_error: String(error?.message || error).slice(0, 1000) }) });
      }
    }
    return Response.json({ ok: true, processed: (rows || []).length, sent, skipped, failed });
  } catch (error) {
    console.error("PITSTOP notify worker:", error);
    return Response.json({ ok: false, error: String(error?.message || error) }, { status: 500 });
  }
});

export {};
