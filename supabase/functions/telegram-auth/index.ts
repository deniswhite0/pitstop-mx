import { createClient } from "npm:@supabase/supabase-js@2";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY") ?? "";
const TELEGRAM_CLIENT_ID = Deno.env.get("TELEGRAM_CLIENT_ID") ?? "9241599111";
const APP_ORIGIN = Deno.env.get("APP_ORIGIN") ?? "https://deniswhite0.github.io";
const JWKS = createRemoteJWKSet(new URL("https://oauth.telegram.org/.well-known/jwks.json"));

function cors(origin: string | null) {
  const allowed = new Set([APP_ORIGIN, "https://deniswhite0.github.io"]);
  return {
    "Access-Control-Allow-Origin": origin && allowed.has(origin) ? origin : APP_ORIGIN,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
    "Content-Type": "application/json; charset=utf-8",
  };
}
function json(body: unknown, status: number, headers: HeadersInit) {
  return new Response(JSON.stringify(body), { status, headers });
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function cleanText(value: unknown, max = 120) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
async function findUserByEmail(admin: any, email: string) {
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 500 });
    if (error) throw error;
    const found = data.users.find((u) => (u.email || "").toLowerCase() === email.toLowerCase());
    if (found) return found;
    if (data.users.length < 500) break;
  }
  return null;
}

Deno.serve(async (req) => {
  const headers = cors(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, headers);
  if (!SUPABASE_URL || !SERVICE_KEY || !/^\d{5,20}$/.test(TELEGRAM_CLIENT_ID)) {
    return json({ ok: false, error: "telegram_server_config_missing" }, 500, headers);
  }
  let stage = "request_validation";
  try {
    stage = "origin_validation";
    const origin = req.headers.get("origin");
    if (!origin || (origin !== APP_ORIGIN && origin !== "https://deniswhite0.github.io")) {
      return json({ ok: false, error: "origin_not_allowed" }, 403, headers);
    }
    stage = "read_request_body";
    const body = await req.json().catch(() => ({}));
    const idToken = typeof body.id_token === "string" ? body.id_token : "";
    if (idToken.length < 100 || idToken.length > 12000) return json({ ok: false, error: "invalid_id_token" }, 400, headers);

    stage = "verify_telegram_id_token";
    let verified;
    try {
      verified = await jwtVerify(idToken, JWKS, {
        issuer: "https://oauth.telegram.org",
        audience: TELEGRAM_CLIENT_ID,
        algorithms: ["RS256"],
        clockTolerance: 30,
      });
    } catch (tokenError) {
      console.warn("Telegram ID token rejected:", tokenError);
      return json({ ok: false, error: "telegram_id_token_invalid" }, 401, headers);
    }
    const claims = verified.payload;
    const telegramSub = cleanText(claims.sub, 64);
    const telegramId = String(claims.id ?? claims.sub ?? "");
    const nonce = cleanText(claims.nonce, 200);
    if (!telegramSub || !/^\d{5,24}$/.test(telegramId) || !nonce) {
      return json({ ok: false, error: "telegram_claims_incomplete" }, 401, headers);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const issuedAt = Number(claims.iat || 0);
    const expiresAt = Number(claims.exp || 0);
    if (!issuedAt || issuedAt > nowSec + 60 || nowSec - issuedAt > 10 * 60 || !expiresAt || expiresAt <= nowSec) {
      return json({ ok: false, error: "telegram_token_too_old" }, 401, headers);
    }

    stage = "initialize_supabase_admin";
    const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    stage = "consume_login_challenge";
    const nonceHash = await sha256(nonce);
    const { data: challenge, error: challengeError } = await admin
      .from("pitstop_telegram_auth_challenges")
      .update({ consumed_at: new Date().toISOString() })
      .eq("nonce_hash", nonceHash)
      .is("consumed_at", null)
      .gt("expires_at", new Date().toISOString())
      .select("purpose,user_id")
      .maybeSingle();
    if (challengeError || !challenge) return json({ ok: false, error: "telegram_nonce_expired_or_replayed" }, 401, headers);

    // A link callback must still be initiated by the exact Auth user that requested the nonce.
    const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    let callerUserId: string | null = null;
    if (bearer) {
      const { data: callerData, error: callerError } = await admin.auth.getUser(bearer);
      if (callerError || !callerData.user) return json({ ok: false, error: "invalid_supabase_session" }, 401, headers);
      callerUserId = callerData.user.id;
    }

    const displayName = cleanText(claims.name, 100) || [cleanText(claims.given_name, 50), cleanText(claims.family_name, 50)].filter(Boolean).join(" ") || "Покупатель";
    const username = cleanText(claims.preferred_username, 32);
    const picture = cleanText(claims.picture, 500);
    const phoneVerified = claims.phone_number_verified === true && typeof claims.phone_number === "string";
    const telegramPhone = phoneVerified ? cleanText(claims.phone_number, 40) : "";

    stage = "lookup_telegram_subject";
    const { data: bySub, error: subError } = await admin.from("pitstop_user_profiles")
      .select("user_id,telegram_id,telegram_sub,display_name,phone,telegram_username")
      .eq("telegram_sub", telegramSub).maybeSingle();
    if (subError) throw subError;
    stage = "lookup_telegram_id";
    const { data: byId, error: idError } = await admin.from("pitstop_user_profiles")
      .select("user_id,telegram_id,telegram_sub,display_name,phone,telegram_username")
      .eq("telegram_id", telegramId).maybeSingle();
    if (idError) throw idError;
    if (bySub && byId && bySub.user_id !== byId.user_id) {
      return json({ ok: false, error: "telegram_identity_conflict" }, 409, headers);
    }
    const mapped = bySub || byId;
    let userId: string;
    let linked = false;

    if (challenge.purpose === "login" && callerUserId) {
      return json({ ok: false, error: "auth_session_changed_restart_login" }, 409, headers);
    }
    if (challenge.purpose === "link") {
      if (!challenge.user_id || !callerUserId || callerUserId !== challenge.user_id) {
        return json({ ok: false, error: "link_session_mismatch" }, 401, headers);
      }
      userId = challenge.user_id;
      if (mapped && mapped.user_id !== userId) return json({ ok: false, error: "telegram_already_linked_to_another_account" }, 409, headers);
      const { data: ownRow, error: ownError } = await admin.from("pitstop_user_profiles")
        .select("telegram_id,telegram_sub,display_name,phone")
        .eq("user_id", userId).maybeSingle();
      if (ownError) throw ownError;
      if (ownRow?.telegram_sub && ownRow.telegram_sub !== telegramSub) return json({ ok: false, error: "account_already_has_another_telegram" }, 409, headers);
      if (ownRow?.telegram_id && ownRow.telegram_id !== telegramId) return json({ ok: false, error: "account_already_has_another_telegram" }, 409, headers);
      linked = true;
    } else if (challenge.purpose === "login") {
      if (mapped) userId = mapped.user_id;
      else {
        stage = "create_or_find_supabase_user";
        const syntheticEmail = `tg-${telegramId}@accounts.pitstopmx.invalid`;
        let user = await findUserByEmail(admin, syntheticEmail);
        if (!user) {
          // Telegram-only accounts are passwordless. Supabase supports creating an
          // email-confirmed user without a password; the verified Telegram callback
          // below issues a one-time magic-link token to establish the Auth session.
          // This also avoids bcrypt's 72-character password limit entirely.
          const { data, error } = await admin.auth.admin.createUser({
            email: syntheticEmail,
            email_confirm: true,
            user_metadata: {
              auth_provider: "telegram",
              display_name: displayName,
              telegram_username: username,
              avatar_url: picture,
              phone: telegramPhone,
            },
          });
          if (error) {
            if (/already|exists|registered/i.test(error.message)) {
              for (let i = 0; i < 5 && !user; i++) {
                await new Promise((resolve) => setTimeout(resolve, 120 * (i + 1)));
                user = await findUserByEmail(admin, syntheticEmail);
              }
              if (!user) throw error;
            } else throw error;
          } else user = data.user;
        }
        if (!user) throw new Error("telegram_auth_user_creation_failed");
        userId = user.id;
        stage = "set_telegram_auth_provider";
        const { error: appMetadataError } = await admin.auth.admin.updateUserById(userId, {
          app_metadata: { ...(user.app_metadata || {}), auth_provider: "telegram", providers: ["telegram"] },
        });
        if (appMetadataError) throw appMetadataError;
      }
    } else {
      return json({ ok: false, error: "invalid_login_challenge" }, 401, headers);
    }

    stage = "read_existing_profile";
    const { data: priorProfile, error: priorError } = await admin.from("pitstop_user_profiles")
      .select("display_name,phone,telegram_username,telegram_photo_url")
      .eq("user_id", userId).maybeSingle();
    if (priorError) throw priorError;
    const profilePatch = {
      user_id: userId,
      display_name: displayName || priorProfile?.display_name || "Покупатель",
      phone: phoneVerified ? telegramPhone : (priorProfile?.phone || ""),
      telegram_username: username,
      avatar_url: picture,
      telegram_id: telegramId,
      telegram_sub: telegramSub,
      telegram_first_name: cleanText(claims.given_name, 50),
      telegram_last_name: cleanText(claims.family_name, 50),
      telegram_photo_url: picture,
      telegram_verified_at: new Date().toISOString(),
      telegram_phone_verified: phoneVerified,
      updated_at: new Date().toISOString(),
    };
    stage = "write_verified_telegram_profile";
    const { error: profileWriteError } = await admin.from("pitstop_user_profiles")
      .upsert(profilePatch, { onConflict: "user_id" });
    if (profileWriteError) throw profileWriteError;

    stage = "read_auth_user";
    const { data: userRecord, error: userReadError } = await admin.auth.admin.getUserById(userId);
    if (userReadError) throw userReadError;
    const oldMetadata = userRecord.user.user_metadata || {};
    stage = "update_auth_user_metadata";
    const { error: metadataError } = await admin.auth.admin.updateUserById(userId, {
      user_metadata: {
        ...oldMetadata,
        display_name: profilePatch.display_name,
        phone: profilePatch.phone,
        telegram_username: username,
        avatar_url: picture,
      },
    });
    if (metadataError) throw metadataError;

    stage = "grant_welcome_bonus";
    const { error: bonusError } = await admin.rpc("grant_pitstop_telegram_welcome_bonus", { p_user_id: userId });
    if (bonusError) console.error("welcome bonus grant failed", bonusError);

    if (linked) {
      return json({ ok: true, linked: true, user_id: userId, bonus_granted: !bonusError, bonus_error: bonusError?.message }, 200, headers);
    }

    stage = "generate_supabase_session_link";
    const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({ type: "magiclink", email: userRecord.user.email! });
    if (linkError) throw linkError;
    const tokenHash = linkData?.properties?.hashed_token;
    if (!tokenHash) throw new Error("supabase_magic_link_token_missing");
    return json({
      ok: true,
      linked: false,
      email: userRecord.user.email,
      token_hash: tokenHash,
      bonus_granted: !bonusError,
      bonus_error: bonusError?.message,
    }, 200, headers);
  } catch (error) {
    const err = error as { name?: string; message?: string; code?: string; status?: number };
    // Keep details in protected Edge Function logs, not in the browser response.
    console.error("telegram-auth internal error", {
      stage,
      name: err?.name || "Error",
      message: String(err?.message || error).slice(0, 500),
      code: err?.code || "",
      status: err?.status || 0,
    });
    return json({ ok: false, error: "telegram_auth_server_error", stage }, 500, headers);
  }
});
