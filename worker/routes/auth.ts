import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppContext, Env } from "../env";
import { hashPassword, newId, randomToken, sha256, verifyPassword } from "../lib/crypto";
import { sendEmail } from "../lib/email";
import { inBackground, pingAdmins } from "../lib/notify";
import { recordReferral, tellInviterAboutJoin } from "../lib/referrals";
import { createSession, destroySession } from "../lib/session";
import { COMMON_PIN_ERROR, isCommonPin, placeholderEmail, quickSignInOn, validateQuickSignIn } from "../lib/quickSignIn";
import { clearWrongPins, lockWait, recordWrongPin } from "../lib/pinLock";
import { verifyTurnstile } from "../lib/turnstile";
import {
  afterSignIn,
  alertPinChanged,
  canEmail,
  findRecoveryToken,
  makeRecoveryToken,
  maskEmail,
  newPinError,
  RESET_LINK_MINUTES,
  RESET_RESEND_SECONDS,
} from "../lib/accountSafety";
import { validateSignUp } from "../lib/validation";
import { badWordError } from "../../shared/badWords";

const VERIFY_TOKEN_HOURS = 24;
const now = () => Math.floor(Date.now() / 1000);

export const auth = new Hono<AppContext>();

// Routes that guess-the-password or spam-sign-up bots would hammer are rate
// limited per IP address before any work is done.
const limitByIp = createMiddleware<AppContext>(async (c, next) => {
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  const { success } = await c.env.AUTH_LIMITER.limit({ key: `auth:${ip}` });
  if (!success) return c.json({ error: "Too many attempts. Wait a minute and try again." }, 429);
  await next();
});
auth.use("/signup", limitByIp);
auth.use("/login", limitByIp);
auth.use("/resend-verification", limitByIp);
auth.use("/quick", limitByIp);
auth.use("/forgot-pin", limitByIp);
auth.use("/reset-pin", limitByIp);

auth.post("/signup", async (c) => {
  const parsed = validateSignUp(await c.req.json().catch(() => null));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const input = parsed.value;

  if (!(await verifyTurnstile(c.env.TURNSTILE_SECRET_KEY, input.turnstileToken, c.req.header("cf-connecting-ip") ?? null))) {
    return c.json({ error: "The bot check didn't pass. Please try again." }, 400);
  }

  const db = c.env.DB;
  const taken = await db
    .prepare("SELECT username, email FROM users WHERE username = ? OR email = ? LIMIT 1")
    .bind(input.username, input.email)
    .first<{ username: string; email: string }>();
  if (taken) {
    const field = taken.email.toLowerCase() === input.email ? "email address" : "username";
    return c.json({ error: `That ${field} is already taken.` }, 409);
  }

  // Use up one invite. The WHERE clause makes this atomic: two people cannot
  // both take the last use of a code.
  const claimed = await db
    .prepare(
      `UPDATE invite_codes SET uses = uses + 1
        WHERE code = ? AND uses < max_uses AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .bind(input.inviteCode, now())
    .run();
  if (claimed.meta.changes !== 1) return c.json({ error: "That invite code isn't valid or has been used up." }, 400);

  const userId = newId();
  try {
    await db
      .prepare("INSERT INTO users (id, username, email, password_hash, created_at, signup_ref) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(userId, input.username, input.email, await hashPassword(input.password), now(), input.ref)
      .run();
  } catch (err) {
    // Most likely someone took the same name a moment ago: give the invite back.
    await db.prepare("UPDATE invite_codes SET uses = uses - 1 WHERE code = ?").bind(input.inviteCode).run();
    console.error("signup insert failed", err);
    return c.json({ error: "That username or email address is already taken." }, 409);
  }

  await sendVerificationEmail(c.env, new URL(c.req.url).origin, userId, input.email);
  await createSession(c, userId);
  await afterSignIn(c, userId, { newAccount: true });
  await creditInviter(c, userId, input.username, input.inviter);
  pingAdmins(c, newPerson(input.username, input.ref));
  return c.json({ ok: true }, 201);
});

/** A new account from someone's invite link: record it, pay the join bonus, tell the inviter. */
async function creditInviter(c: Context<AppContext>, friendId: string, friendName: string, inviter: string | null) {
  const paid = await recordReferral(c.env.DB, { friendId, inviter, time: now() });
  if (!paid) return;
  inBackground(c, tellInviterAboutJoin(c.env, new URL(c.req.url).origin, { ...paid, friendName }));
}

const newPerson = (username: string, ref: string | null) => ({
  kind: "user" as const,
  title: "New person",
  body: `${username} just joined Crunchd${ref ? ` (via ${ref})` : ""}.`,
  url: "/admin/users",
});

// Quick sign-in: a name and a PIN.
// - Every try needs the Turnstile bot check, so a script can't sweep common
//   PINs across the (public) names.
// - A new name makes an account, if its PIN isn't one guessers try first.
// - An existing name signs in with its PIN. Wrong PINs are limited per name
//   (lib/pinLock.ts).
//
// Speed: the bot check is a call to Cloudflare, so it runs at the same time
// as the database lookup and the PIN check instead of before them. Nothing
// here waits on the other, so sign-in takes as long as the slower of the two.
auth.post("/quick", async (c) => {
  if (!quickSignInOn(c.env)) return c.json({ error: "Not found" }, 404);
  const parsed = validateQuickSignIn(await c.req.json().catch(() => null));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const { username, pin, turnstileToken, ref } = parsed.value;
  const db = c.env.DB;
  const time = now();

  const botCheck = verifyTurnstile(c.env.TURNSTILE_SECRET_KEY, turnstileToken, c.req.header("cf-connecting-ip") ?? null);
  const lookup = db
    .prepare(
      `SELECT u.id, u.password_hash AS hash, f.locked_until AS lockedUntil, f.user_id IS NOT NULL AS hasFailures
         FROM users u LEFT JOIN pin_failures f ON f.user_id = u.id
        WHERE u.username = ?`,
    )
    .bind(username)
    .first<{ id: string; hash: string | null; lockedUntil: number | null; hasFailures: number }>();
  // The PIN check starts as soon as the row arrives, while the bot check may still be running.
  // No PIN (demo people, or an account an admin has locked) can't be signed into.
  const pinCheck = lookup.then((user) =>
    user?.hash && !(user.lockedUntil && user.lockedUntil > time) ? verifyPassword(pin, user.hash) : false,
  );
  const [human, user, pinRight] = await Promise.all([botCheck, lookup, pinCheck]);

  if (user?.lockedUntil && user.lockedUntil > time) {
    return c.json({ error: `Too many wrong PINs for this name. Try again in ${lockWait(user.lockedUntil, time)}.` }, 429);
  }
  // Checked after the lock so a locked name says so, but before the PIN result
  // is used: without a passing bot check, a try tells nobody anything, and a
  // wrong PIN isn't counted (so bots can't lock people out without solving it).
  if (!human) return c.json({ error: "The bot check didn't pass. Wait a moment and try again." }, 400);

  if (user) {
    if (!pinRight) {
      const after = await recordWrongPin(db, user.id, time);
      if (after.lockedUntil > time) {
        return c.json({ error: `Too many wrong PINs for this name. Try again in ${lockWait(after.lockedUntil, time)}.` }, 429);
      }
      // Names are public (boards, profiles), so saying it's taken gives nothing away,
      // and it tells a new person to pick another name instead of retrying.
      return c.json({ error: "That name's taken. If it's yours, check your PIN. If not, pick another name." }, 401);
    }
    // Only names with a wrong PIN on record have a row to clear, and it needn't hold up sign-in.
    if (user.hasFailures) inBackground(c, clearWrongPins(db, user.id));
    await createSession(c, user.id);
    await afterSignIn(c, user.id);
    return c.json({ ok: true, created: false });
  }

  // A new account.
  if (isCommonPin(pin)) return c.json({ error: COMMON_PIN_ERROR }, 400);
  const rude = badWordError({ name: username });
  if (rude) return c.json({ error: rude }, 400);

  const userId = newId();
  try {
    await db
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, email_verified, created_at, signup_ref)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
      )
      .bind(userId, username, placeholderEmail(username), await hashPassword(pin), now(), ref)
      .run();
  } catch (err) {
    console.error("quick sign-in insert failed", err);
    return c.json({ error: "That name was just taken. Try another." }, 409);
  }
  await createSession(c, userId);
  await afterSignIn(c, userId, { newAccount: true });
  await creditInviter(c, userId, username, parsed.value.inviter);
  pingAdmins(c, newPerson(username, ref));
  return c.json({ ok: true, created: true }, 201);
});

auth.post("/login", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (!(await verifyTurnstile(c.env.TURNSTILE_SECRET_KEY, body.turnstileToken, c.req.header("cf-connecting-ip") ?? null))) {
    return c.json({ error: "The bot check didn't pass. Please try again." }, 400);
  }

  const user = await c.env.DB.prepare("SELECT id, password_hash FROM users WHERE email = ?")
    .bind(email)
    .first<{ id: string; password_hash: string | null }>();
  // Same message whether the email or the password was wrong, so the form
  // can't be used to find out who has an account.
  if (!user?.password_hash || !(await verifyPassword(password, user.password_hash))) {
    return c.json({ error: "Wrong email or password." }, 401);
  }

  await createSession(c, user.id);
  await afterSignIn(c, user.id);
  return c.json({ ok: true });
});

auth.post("/logout", async (c) => {
  await destroySession(c);
  return c.json({ ok: true });
});

// The link in the verification email lands here.
auth.get("/verify", async (c) => {
  const token = c.req.query("token");
  if (!token) return c.redirect("/?verified=0");
  const tokenHash = await sha256(token);
  const row = await c.env.DB.prepare(
    "SELECT user_id FROM email_tokens WHERE token_hash = ? AND purpose = 'verify' AND expires_at > ?",
  )
    .bind(tokenHash, now())
    .first<{ user_id: string }>();
  if (!row) return c.redirect("/?verified=0");

  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").bind(row.user_id),
    c.env.DB.prepare("DELETE FROM email_tokens WHERE user_id = ? AND purpose = 'verify'").bind(row.user_id),
  ]);
  return c.redirect("/?verified=1");
});

auth.post("/resend-verification", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "Log in first." }, 401);
  if (user.email_verified) return c.json({ ok: true });
  await sendVerificationEmail(c.env, new URL(c.req.url).origin, user.id, user.email);
  return c.json({ ok: true });
});

// Forgotten PIN, by email ----------------------------------------------------
//
// 1. POST /forgot-pin { username, turnstileToken }: if that name has a
//    recovery email, a link valid for RESET_LINK_MINUTES goes to it.
// 2. The link opens /reset-pin?token=... in the app, which asks for a new PIN.
// 3. POST /reset-pin { token, pin }: sets it, signs out every device, and
//    signs this one in.
//
// The answer to step 1 is the same whether or not the name has a recovery
// email, so the form can't be used to find out who has one.
const FORGOT_SENT = "If that name has a recovery email, a link to set a new PIN is on its way. Check your inbox (and spam).";

auth.post("/forgot-pin", async (c) => {
  if (!canEmail(c.env)) return c.json({ error: "Email isn't switched on yet." }, 503);
  const body = (await c.req.json().catch(() => null)) as { username?: unknown; turnstileToken?: unknown } | null;
  const username = typeof body?.username === "string" ? body.username.trim().replace(/\s+/g, "_") : "";
  if (!username || username.length > 20) return c.json({ error: "Type the name you sign in with." }, 400);
  if (!(await verifyTurnstile(c.env.TURNSTILE_SECRET_KEY, body?.turnstileToken, c.req.header("cf-connecting-ip") ?? null))) {
    return c.json({ error: "The bot check didn't pass. Wait a moment and try again." }, 400);
  }
  const db = c.env.DB;
  const time = now();
  const user = await db
    .prepare(
      `SELECT u.id, u.username, u.recovery_email AS email,
              (SELECT MAX(created_at) FROM recovery_tokens t WHERE t.user_id = u.id AND t.purpose = 'reset') AS lastSent
         FROM users u WHERE u.username = ?`,
    )
    .bind(username)
    .first<{ id: string; username: string; email: string | null; lastSent: number | null }>();
  if (!user?.email || (user.lastSent && user.lastSent > time - RESET_RESEND_SECONDS)) return c.json({ ok: true, message: FORGOT_SENT });

  const token = await makeRecoveryToken(db, user.id, "reset", user.email, time);
  const link = `${new URL(c.req.url).origin}/reset-pin?token=${encodeURIComponent(token)}`;
  try {
    await sendEmail(c.env, {
      to: user.email,
      subject: `Set a new ${c.env.APP_NAME} PIN`,
      text: `Hi ${user.username},\n\nSomeone (hopefully you) asked to reset the PIN for your ${c.env.APP_NAME} account. Tap this link to pick a new one:\n${link}\n\nIt works once, for ${RESET_LINK_MINUTES} minutes. If you didn't ask, ignore this email: your PIN stays the same.`,
    });
  } catch (err) {
    console.error("[safety] reset email failed", err);
    return c.json({ error: "We couldn't send the email. Try again in a bit." }, 502);
  }
  return c.json({ ok: true, message: FORGOT_SENT });
});

// Is this reset link still good? The page asks before showing the PIN boxes.
auth.get("/reset-pin", async (c) => {
  const found = await findRecoveryToken(c.env.DB, c.req.query("token"), "reset");
  if (!found) return c.json({ ok: false });
  const user = await c.env.DB.prepare("SELECT username, recovery_email AS email FROM users WHERE id = ?")
    .bind(found.userId)
    .first<{ username: string; email: string | null }>();
  return c.json({ ok: !!user && user.email === found.email, username: user?.username ?? null });
});

auth.post("/reset-pin", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { token?: unknown; pin?: unknown } | null;
  const db = c.env.DB;
  const found = await findRecoveryToken(db, body?.token, "reset");
  const user = found
    ? await db.prepare("SELECT recovery_email AS email FROM users WHERE id = ?").bind(found.userId).first<{ email: string | null }>()
    : null;
  // A link sent to an address that's since been removed or changed doesn't work.
  if (!found || !user || user.email !== found.email) {
    return c.json({ error: "That link has expired or been used. Ask for a new one from the sign-in page." }, 400);
  }
  const bad = newPinError(body?.pin);
  if (bad) return c.json({ error: bad }, 400);

  // Use the link up first, so it can't be used twice at once.
  const used = await db.prepare("DELETE FROM recovery_tokens WHERE user_id = ? AND purpose = 'reset'").bind(found.userId).run();
  if (!used.meta.changes) return c.json({ error: "That link has just been used." }, 400);
  await db.batch([
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(body!.pin as string), found.userId),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(found.userId),
    db.prepare("DELETE FROM pin_failures WHERE user_id = ?").bind(found.userId),
  ]);
  await createSession(c, found.userId);
  await afterSignIn(c, found.userId);
  inBackground(c, alertPinChanged(c.env, new URL(c.req.url).origin, found.userId, "reset"));
  return c.json({ ok: true });
});

// The link in the "confirm your recovery email" email lands here.
auth.get("/recovery/confirm", async (c) => {
  const db = c.env.DB;
  const found = await findRecoveryToken(db, c.req.query("token"), "confirm");
  if (!found) return c.redirect("/settings?recovery=expired#security");
  const old = await db.prepare("SELECT username, recovery_email AS email FROM users WHERE id = ?")
    .bind(found.userId)
    .first<{ username: string; email: string | null }>();
  await db.batch([
    db.prepare("UPDATE users SET recovery_email = ? WHERE id = ?").bind(found.email, found.userId),
    db.prepare("DELETE FROM recovery_tokens WHERE user_id = ?").bind(found.userId),
  ]);
  // Swapped one address for another? Tell the old one, in case it wasn't them.
  if (old?.email && old.email !== found.email && canEmail(c.env)) {
    inBackground(
      c,
      sendEmail(c.env, {
        to: old.email,
        subject: `Your ${c.env.APP_NAME} recovery email was changed`,
        text: `Hi ${old.username},\n\nThe recovery email for your ${c.env.APP_NAME} account (${old.username}) is now ${maskEmail(found.email)}, so this address won't get PIN reset links any more. If you didn't do this, change your PIN in Settings straight away.`,
      }).catch((err) => console.error("[safety] email failed", err)),
    );
  }
  return c.redirect("/settings?recovery=confirmed#security");
});

async function sendVerificationEmail(env: Env, origin: string, userId: string, email: string): Promise<void> {
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM email_tokens WHERE user_id = ? AND purpose = 'verify'").bind(userId),
    env.DB.prepare("INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, 'verify', ?)").bind(
      await sha256(token),
      userId,
      now() + VERIFY_TOKEN_HOURS * 60 * 60,
    ),
  ]);
  const link = `${origin}/api/auth/verify?token=${encodeURIComponent(token)}`;
  await sendEmail(env, {
    to: email,
    subject: `Confirm your ${env.APP_NAME} email`,
    text: `Welcome to ${env.APP_NAME}!\n\nConfirm your email address to start logging snacks:\n${link}\n\nThis link expires in ${VERIFY_TOKEN_HOURS} hours. If you didn't sign up, ignore this email.`,
  });
}
