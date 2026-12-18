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
