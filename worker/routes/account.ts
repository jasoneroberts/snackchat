import { Hono } from "hono";
import type { AppContext } from "../env";
import { deleteAccount, exportAccount } from "../lib/account";
import { hashPassword, verifyPassword } from "../lib/crypto";
import {
  alertPinChanged,
  canEmail,
  cleanEmail,
  CONFIRM_LINK_HOURS,
  listDevices,
  makeRecoveryToken,
  newPinError,
  signOutOthers,
} from "../lib/accountSafety";
import { sendEmail } from "../lib/email";
import { inBackground } from "../lib/notify";
import { clearWrongPins, lockWait, recordWrongPin } from "../lib/pinLock";
import { currentUser } from "../lib/currentUser";
import { inviteStats } from "../lib/referrals";
import { destroySession } from "../lib/session";

// Your data: download it all, or delete your account. Settings links here.
export const account = new Hono<AppContext>();

// Everything about you as a JSON file.
account.get("/export", async (c) => {
  const user = currentUser(c);
  const data = await exportAccount(c.env.DB, user.id, new URL(c.req.url).origin);
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="crunchd-${user.username}.json"`,
      "Cache-Control": "no-store",
    },
  });
});

// The friends who joined from your invite link, for the card on your profile.
account.get("/invites", async (c) => c.json(await inviteStats(c.env.DB, currentUser(c).id)));

// Delete your account for good: { pin } (your PIN or password), to be sure it's you.
account.post("/delete", async (c) => {
  const user = currentUser(c);
  const body = (await c.req.json().catch(() => null)) as { pin?: unknown } | null;
  const pin = typeof body?.pin === "string" ? body.pin : "";
  const row = await c.env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first<{ password_hash: string | null }>();
  if (!row?.password_hash || !(await verifyPassword(pin, row.password_hash))) {
    return c.json({ error: "That PIN isn't right." }, 401);
  }
  if (user.is_admin === 1) {
    const admins = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE is_admin = 1").first<{ n: number }>();
    if ((admins?.n ?? 0) <= 1) return c.json({ error: "You're the only admin. Make someone else an admin first." }, 400);
  }
  await destroySession(c);
  await deleteAccount(c.env, user.id);
  return c.json({ ok: true });
});

// Keeping your account safe (Settings > Keep your account safe) ---------------

const now = () => Math.floor(Date.now() / 1000);

/**
 * Check the PIN someone typed to prove it's them before a change. Wrong PINs
 * count towards the same lock as sign-in (lib/pinLock.ts), so a phone left
 * signed in can't be used to guess the PIN and then change it.
 */
async function checkOwnPin(db: D1Database, userId: string, pin: unknown): Promise<string | null> {
  const time = now();
  const row = await db
    .prepare(
      `SELECT u.password_hash AS hash, f.locked_until AS lockedUntil
         FROM users u LEFT JOIN pin_failures f ON f.user_id = u.id WHERE u.id = ?`,
    )
    .bind(userId)
    .first<{ hash: string | null; lockedUntil: number | null }>();
  if (row?.lockedUntil && row.lockedUntil > time) return `Too many wrong PINs. Try again in ${lockWait(row.lockedUntil, time)}.`;
  if (typeof pin === "string" && pin && row?.hash && (await verifyPassword(pin, row.hash))) return null;
  const after = await recordWrongPin(db, userId, time);
  if (after.lockedUntil > time) return `Too many wrong PINs. Try again in ${lockWait(after.lockedUntil, time)}.`;
  return "That PIN isn't right.";
}

// What Settings shows: your recovery email (and one waiting to be confirmed),
// whether email can be sent at all yet, and the devices you've signed in on.
account.get("/security", async (c) => {
  const user = currentUser(c);
  const db = c.env.DB;
  const [row, pending, devices] = await Promise.all([
    db.prepare("SELECT recovery_email FROM users WHERE id = ?").bind(user.id).first<{ recovery_email: string | null }>(),
    db
      .prepare("SELECT email FROM recovery_tokens WHERE user_id = ? AND purpose = 'confirm' AND expires_at > ?")
      .bind(user.id, now())
      .first<{ email: string }>(),
    listDevices(c, user.id),
  ]);
  return c.json({
    canEmail: canEmail(c.env),
    recoveryEmail: row?.recovery_email ?? null,
    pendingEmail: pending?.email ?? null,
    devices,
  });
});

// Change your PIN: { current, pin }. Everyone else signed in as you is
// signed out; this phone stays signed in.
account.post("/pin", async (c) => {
  const user = currentUser(c);
  const body = (await c.req.json().catch(() => null)) as { current?: unknown; pin?: unknown } | null;
  const db = c.env.DB;
  const wrong = await checkOwnPin(db, user.id, body?.current);
  if (wrong) return c.json({ error: wrong }, wrong.startsWith("Too many") ? 429 : 401);
  const bad = newPinError(body?.pin, typeof body?.current === "string" ? body.current : undefined);
  if (bad) return c.json({ error: bad }, 400);

  await db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(body!.pin as string), user.id).run();
  const signedOut = await signOutOthers(c, user.id);
  await clearWrongPins(db, user.id);
  inBackground(c, alertPinChanged(c.env, new URL(c.req.url).origin, user.id, "changed"));
  return c.json({ ok: true, signedOut });
});

// Sign out everywhere except this phone.
account.post("/sign-out-others", async (c) => c.json({ ok: true, signedOut: await signOutOthers(c, currentUser(c).id) }));

// Add or change your recovery email: { email, pin }. Nothing changes until
// the link in the email is opened (GET /api/auth/recovery/confirm).
account.post("/recovery-email", async (c) => {
  const user = currentUser(c);
  if (!canEmail(c.env)) return c.json({ error: "Email isn't switched on yet. Try again soon." }, 503);
  const body = (await c.req.json().catch(() => null)) as { email?: unknown; pin?: unknown } | null;
  const email = cleanEmail(body?.email);
  if (!email) return c.json({ error: "That email address doesn't look right." }, 400);
  const wrong = await checkOwnPin(c.env.DB, user.id, body?.pin);
  if (wrong) return c.json({ error: wrong }, wrong.startsWith("Too many") ? 429 : 401);

  const token = await makeRecoveryToken(c.env.DB, user.id, "confirm", email);
  const link = `${new URL(c.req.url).origin}/api/auth/recovery/confirm?token=${encodeURIComponent(token)}`;
  try {
    await sendEmail(c.env, {
      to: email,
      subject: `Confirm your ${c.env.APP_NAME} recovery email`,
      text: `Hi ${user.username},\n\nTap this link to make this your recovery email for ${c.env.APP_NAME}:\n${link}\n\nIf you ever forget your PIN, we'll send a reset link here. Nobody else on ${c.env.APP_NAME} can see this address.\n\nThe link works for ${CONFIRM_LINK_HOURS} hours. If you didn't ask for this, ignore this email.`,
    });
  } catch (err) {
    console.error("[safety] confirm email failed", err);
    return c.json({ error: "We couldn't send the email. Try again in a bit." }, 502);
  }
  return c.json({ ok: true });
});

// Remove your recovery email: { pin }. The old address is told.
account.post("/recovery-email/remove", async (c) => {
  const user = currentUser(c);
  const body = (await c.req.json().catch(() => null)) as { pin?: unknown } | null;
  const db = c.env.DB;
  const wrong = await checkOwnPin(db, user.id, body?.pin);
  if (wrong) return c.json({ error: wrong }, wrong.startsWith("Too many") ? 429 : 401);
  const old = await db.prepare("SELECT recovery_email AS email FROM users WHERE id = ?").bind(user.id).first<{ email: string | null }>();
  await db.batch([
    db.prepare("UPDATE users SET recovery_email = NULL WHERE id = ?").bind(user.id),
    db.prepare("DELETE FROM recovery_tokens WHERE user_id = ?").bind(user.id),
  ]);
  if (old?.email && canEmail(c.env)) {
    inBackground(
      c,
      sendEmail(c.env, {
        to: old.email,
        subject: `Recovery email removed from ${c.env.APP_NAME}`,
        text: `Hi ${user.username},\n\nThis address is no longer the recovery email for your ${c.env.APP_NAME} account (${user.username}). If you didn't do this, change your PIN in Settings straight away.`,
      }).catch((err) => console.error("[safety] email failed", err)),
    );
  }
  return c.json({ ok: true });
});
