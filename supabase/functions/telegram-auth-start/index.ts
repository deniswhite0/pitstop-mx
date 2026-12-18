import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY") ?? "";
const APP_ORIGIN = Deno.env.get("APP_ORIGIN") ?? "https://deniswhite0.github.io";

function cors(origin: string | null) {
  const allowed = new Set([APP_ORIGIN, "https://deniswhite0.github.io"]);
  const value = origin && allowed.has(origin) ? origin : APP_ORIGIN;
  return {
    "Access-Control-Allow-Origin": value,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
    "Content-Type": "application/json; charset=utf-8",
  };
}
function json(body: unknown, status: number, headers: HeadersInit) {
  return new Response(JSON.stringify(body), { status, headers });
}
function base64Url(bytes: Uint8Array) {
  let binary = "";
  bytes.forEach((b) => binary += String.fromCharCode(b));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  const headers = cors(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, headers);
  if (!SUPABASE_URL || !SERVICE_KEY) return json({ ok: false, error: "server_auth_not_configured" }, 500, headers);
  try {
    const origin = req.headers.get("origin");
    if (!origin || (origin !== APP_ORIGIN && origin !== "https://deniswhite0.github.io")) {
      return json({ ok: false, error: "origin_not_allowed" }, 403, headers);
    }
    const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    // Opportunistic bounded cleanup; authentication does not depend on cron availability.
    await admin.rpc('cleanup_pitstop_telegram_challenges').then(({ error }) => {
      if (error) console.warn('Telegram challenge cleanup skipped:', error.message);
    });
    let userId: string | null = null;
    const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (bearer) {
      const { data, error } = await admin.auth.getUser(bearer);
      if (error || !data.user) return json({ ok: false, error: "invalid_supabase_session" }, 401, headers);
      userId = data.user.id;
    }
    const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
    const nonce = base64Url(nonceBytes);
    const nonceHash = await sha256(nonce);
    const purpose = userId ? "link" : "login";
    const expiresAt = new Date(Date.now() + 8 * 60 * 1000).toISOString();
    const { error: insertError } = await admin.from("pitstop_telegram_auth_challenges").insert({
      nonce_hash: nonceHash,
      purpose,
      user_id: userId,
      expires_at: expiresAt,
    });
    if (insertError) throw insertError;
    return json({ ok: true, nonce, purpose, expires_at_ms: Date.parse(expiresAt) }, 200, headers);
  } catch (error) {
    console.error("telegram-auth-start", error);
    return json({ ok: false, error: "challenge_creation_failed" }, 500, headers);
  }
});
