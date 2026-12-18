// Admin-triggered purchase congratulation email with attached PDF quick-start guide.
const env = (key: string) => Deno.env.get(key) ?? "";
const supabaseUrl = env("SUPABASE_URL").replace(/\/+$/, "");
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
const anonKey = env("SUPABASE_ANON_KEY");
const resendKey = env("RESEND_API_KEY");
const from = env("PURCHASE_EMAIL_FROM");
const manualUrl = env("PITSTOP_MANUAL_PDF_URL");
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
async function rest(path: string, init: RequestInit = {}, token = serviceKey): Promise<any> {
  const headers = new Headers(init.headers || {});
  headers.set("apikey", serviceKey);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("Accept", "application/json");
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, { ...init, headers });
  const txt = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${txt}`);
  return txt ? JSON.parse(txt) : null;
}
function b64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}
function escapeHtml(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
Deno.serve(async (req) => {
  let requestedOrderId = "";
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors });
  try {
    if (!supabaseUrl || !serviceKey || !resendKey || !from || !manualUrl) throw new Error("На сервере не настроены Supabase, Resend или URL PDF-инструкции.");
    const auth = req.headers.get("authorization") || "";
    const userToken = auth.replace(/^Bearer\s+/i, "");
    if (!userToken || userToken === auth) return Response.json({ ok: false, error: "Требуется авторизация администратора." }, { status: 401, headers: cors });
    const userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, { headers: { apikey: anonKey || serviceKey, Authorization: `Bearer ${userToken}` } });
    if (!userResponse.ok) return Response.json({ ok: false, error: "Сессия истекла. Войдите заново." }, { status: 401, headers: cors });
    const adminCheck = await fetch(`${supabaseUrl}/rest/v1/rpc/is_pitstop_admin`, {
      method: "POST", headers: { apikey: serviceKey, Authorization: `Bearer ${userToken}`, "content-type": "application/json" }, body: "{}",
    });
    if (!adminCheck.ok || (await adminCheck.json()) !== true) return Response.json({ ok: false, error: "Доступ разрешён только администратору PITSTOP MX." }, { status: 403, headers: cors });

    const body = await req.json();
    const orderId = String(body?.order_id || "").trim();
    requestedOrderId = orderId;
    if (!orderId) return Response.json({ ok: false, error: "Не указан номер заказа." }, { status: 400, headers: cors });
    const rows = await rest(`pitstop_orders?id=eq.${encodeURIComponent(orderId)}&select=id,order_type,payload&limit=1`);
    const order = rows?.[0];
    if (!order) return Response.json({ ok: false, error: "Заказ не найден." }, { status: 404, headers: cors });
    const p = order.payload || {};
    if (order.order_type !== "booking" || p.orderStatus !== "Закрыта") return Response.json({ ok: false, error: "Письмо можно отправить только по завершённой продаже." }, { status: 409, headers: cors });
    const email = String(p.email || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return Response.json({ ok: false, error: "В заказе отсутствует корректный email покупателя." }, { status: 400, headers: cors });

    const existing = await rest(`pitstop_purchase_email_log?order_id=eq.${encodeURIComponent(orderId)}&select=status&limit=1`);
    if (existing?.[0]?.status === "sent") return Response.json({ ok: true, already_sent: true }, { headers: cors });
    await rest("pitstop_purchase_email_log?on_conflict=order_id", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ order_id: orderId, recipient: email, status: "processing", last_error: null }),
    });

    const pdf = await fetch(manualUrl);
    if (!pdf.ok) throw new Error(`Не удалось загрузить PDF-инструкцию (${pdf.status}).`);
    const contentType = pdf.headers.get("content-type") || "application/pdf";
    if (!contentType.toLowerCase().includes("pdf")) throw new Error("По указанной ссылке находится не PDF-файл.");
    const bytes = await pdf.arrayBuffer();
    if (bytes.byteLength > 9 * 1024 * 1024) throw new Error("PDF больше лимита 9 МБ для вложения. Уменьшите файл.");
    const bike = escapeHtml(p.bikeTitle || "ваш байк");
    const buyer = escapeHtml(p.name || "друг");
    const site = escapeHtml(env("PITSTOP_SITE_URL") || "https://pitstop-mx.ru");
    const emailResponse = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: `Bearer ${resendKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        from, to: [email], subject: `Поздравляем с покупкой — ${p.bikeTitle || "PITSTOP MX"}`,
        html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#20242c;max-width:640px;margin:auto"><h1>Поздравляем с покупкой!</h1><p>Здравствуйте, ${buyer}!</p><p>Спасибо, что выбрали PITSTOP MX. Поздравляем с покупкой <b>${bike}</b>!</p><p>К письму приложена краткая памятка по осмотру, эксплуатации и уходу. Она носит общий информационный характер и не заменяет руководство производителя для вашей конкретной модели. Регламент обслуживания, типы жидкостей, давление и настройки проверяйте по документации производителя.</p><p>По вопросам обслуживания и поддержки ответьте на это письмо или посетите <a href="${site}">${site}</a>.</p><p>Команда PITSTOP MX</p></div>`,
        attachments: [{ filename: "PITSTOP-MX-quick-start.pdf", content: b64(bytes) }],
      }),
    });
    const sent = await emailResponse.json();
    if (!emailResponse.ok) throw new Error(sent?.message || `Resend ${emailResponse.status}`);
    await rest(`pitstop_purchase_email_log?order_id=eq.${encodeURIComponent(orderId)}`, {
      method: "PATCH", body: JSON.stringify({ status: "sent", provider_message_id: sent.id || null, sent_at: new Date().toISOString(), last_error: null }),
    });
    return Response.json({ ok: true, message_id: sent.id || null }, { headers: cors });
  } catch (error) {
    console.error("PITSTOP purchase email:", error);
    try {
      if (requestedOrderId && supabaseUrl && serviceKey) await rest(`pitstop_purchase_email_log?order_id=eq.${encodeURIComponent(requestedOrderId)}`, {
        method: "PATCH", body: JSON.stringify({ status: "failed", last_error: String(error?.message || error).slice(0, 1000) }),
      });
    } catch (_) { /* no-op */ }
    return Response.json({ ok: false, error: String(error?.message || error) }, { status: 500, headers: cors });
  }
});

export {};
