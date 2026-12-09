// Keeping accounts safe: changing your PIN, a recovery email for resetting a
// forgotten PIN, and a message when your account is signed into on a device
// it hasn't been used on before.
//
// The pure rules (labels, masks, which PINs are allowed) sit at the top so
// tests can check them without a database. The database steps follow.

import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { AppContext, Env } from "../env";
import { randomToken, sha256 } from "./crypto";
import { sendEmail } from "./email";
import { inBackground, pushToUser } from "./notify";
import { COMMON_PIN_ERROR, isCommonPin, PIN_RE } from "./quickSignIn";
import { SESSION_COOKIE } from "./session";

const now = () => Math.floor(Date.now() / 1000);

export const CONFIRM_LINK_HOURS = 24;
export const RESET_LINK_MINUTES = 60;
/** A second "forgot PIN" email for the same name within this long is skipped, so nobody can fill an inbox. */
export const RESET_RESEND_SECONDS = 2 * 60;

// The device cookie: a random id per browser, kept for as long as browsers
// allow (Chrome caps cookies at 400 days; each sign-in sets it again).
export const DEVICE_COOKIE = "sc_device";
const DEVICE_COOKIE_DAYS = 400;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Real email can only go out once Resend is set up (see lib/email.ts). */
export const canEmail = (env: Pick<Env, "EMAIL_MODE" | "RESEND_API_KEY">) => env.EMAIL_MODE === "resend" && !!env.RESEND_API_KEY;

/** Tidy and check an email address typed into Settings. */
export function cleanEmail(raw: unknown): string | null {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return EMAIL_RE.test(email) && email.length <= 254 ? email : null;
}

/** "jase@outlook.com" -> "j***@outlook.com", for emails to an old address about a new one. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** Why a new PIN can't be used, or null if it's fine. Same rules as a new account. */
export function newPinError(pin: unknown, current?: string): string | null {
  if (typeof pin !== "string" || !PIN_RE.test(pin)) return "PINs are 4 to 8 digits.";
  if (isCommonPin(pin)) return COMMON_PIN_ERROR;
  if (current !== undefined && pin === current) return "That's the PIN you have now. Pick a different one.";
  return null;
}

/**
 * A rough, human description of a device from its browser details and
 * Cloudflare's guess at where the request came from, e.g.
 * "iPhone, Safari, near Leeds". Only for showing people; never trusted.
 */
export function deviceLabel(userAgent: string | undefined, place?: { city?: unknown; country?: unknown }): string {
  const ua = userAgent ?? "";
  const device = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? /Mobile/.test(ua)
          ? "Android phone"
          : "Android tablet"
        : /Macintosh|Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows PC"
            : /CrOS/.test(ua)
              ? "Chromebook"
              : /Linux/.test(ua)
                ? "Linux computer"
                : "Unknown device";
  // Order matters: Edge and Samsung's browser also say "Chrome", and Chrome says "Safari".
  const browser = /EdgA?\//.test(ua)
    ? "Edge"
    : /SamsungBrowser/.test(ua)
      ? "Samsung Internet"
      : /Firefox|FxiOS/.test(ua)
        ? "Firefox"
        : /Chrome|CriOS/.test(ua)
          ? "Chrome"
          : /Safari/.test(ua)
            ? "Safari"
            : null;
  const city = typeof place?.city === "string" && place.city ? place.city : null;
  const country = typeof place?.country === "string" && place.country ? place.country : null;
  const where = city ? `near ${city}` : country ? `in ${country}` : null;
  return [device, browser, where].filter(Boolean).join(", ");
}

// Devices ---------------------------------------------------------------------

/** This browser's device id: read from its cookie, or made now (and the cookie set on the reply). */
async function deviceHash(c: Context<AppContext>): Promise<{ hash: string; fresh: boolean }> {
  let token = getCookie(c, DEVICE_COOKIE);
  const fresh = !token;
  if (!token) token = randomToken();
  // Set every time, so the 400 days start again from each sign-in.
  setCookie(c, DEVICE_COOKIE, token, {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: DEVICE_COOKIE_DAYS * 24 * 60 * 60,
  });
  return { hash: await sha256(token), fresh };
}

const labelFor = (c: Context<AppContext>) =>
  deviceLabel(c.req.header("user-agent"), (c.req.raw as { cf?: { city?: unknown; country?: unknown } }).cf);

/** Note a device against an account. True if the account had never been used on it before. */
export async function rememberDevice(db: D1Database, userId: string, hash: string, label: string, time: number): Promise<boolean> {
  const added = await db
    .prepare("INSERT OR IGNORE INTO known_devices (user_id, device_hash, label, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)")
    .bind(userId, hash, label, time, time)
    .run();
  if (added.meta.changes === 1) return true;
  await db.prepare("UPDATE known_devices SET label = ?, last_seen = ? WHERE user_id = ? AND device_hash = ?").bind(label, time, userId, hash).run();
  return false;
}

/**
 * Call after every successful sign-in. A brand new account just has its
 * device noted. Anyone else signing in on a device their account hasn't
 * been used on gets a push on their other phones, and an email if they
 * have a recovery email. All of it runs after the reply, so sign-in is
 * no slower.
 */
export async function afterSignIn(c: Context<AppContext>, userId: string, opts: { newAccount?: boolean } = {}): Promise<void> {
  const { hash } = await deviceHash(c);
  const label = labelFor(c);
  const origin = new URL(c.req.url).origin;
  inBackground(
    c,
    (async () => {
      const isNew = await rememberDevice(c.env.DB, userId, hash, label, now());
      if (isNew && !opts.newAccount) await alertNewSignIn(c.env, origin, userId, label);
    })().catch((err) => console.error("[safety] afterSignIn failed", err)),
  );
}

/**
 * People signed in before this feature have no device cookie yet. The first
 * time each of them opens the app, note the browser they're already using,
 * so signing in there again later isn't flagged as new. (Called from /api/me.)
 */
export async function noteCurrentDevice(c: Context<AppContext>, userId: string): Promise<void> {
  if (getCookie(c, DEVICE_COOKIE)) return;
  const { hash } = await deviceHash(c);
  inBackground(c, rememberDevice(c.env.DB, userId, hash, labelFor(c), now()).catch(() => {}));
}

/**
 * The devices to list in Settings, most recent first, marking this one.
 * Rows with the same description are shown once: two first visits at the
 * same moment can each make a cookie, and "iPhone, Safari" twice helps nobody.
 */
export async function listDevices(c: Context<AppContext>, userId: string) {
  const token = getCookie(c, DEVICE_COOKIE);
  const mine = token ? await sha256(token) : "";
  const { results } = await c.env.DB.prepare(
    `SELECT label, MIN(first_seen) AS firstSeen, MAX(last_seen) AS lastSeen, MAX(device_hash = ?2) AS thisDevice
       FROM known_devices WHERE user_id = ?1 GROUP BY label ORDER BY thisDevice DESC, lastSeen DESC LIMIT 10`,
  )
    .bind(userId, mine)
    .all<{ label: string; firstSeen: number; lastSeen: number; thisDevice: number }>();
  return results.map((d) => ({ ...d, thisDevice: d.thisDevice === 1 }));
}

// Alerts ------------------------------------------------------------------------

async function recoveryEmailOf(db: D1Database, userId: string) {
  return db.prepare("SELECT username, recovery_email AS email FROM users WHERE id = ?").bind(userId).first<{ username: string; email: string | null }>();
}

/** Email someone if they have a recovery email and email is on. Never throws. */
async function emailIfPossible(env: Env, to: string | null | undefined, subject: string, text: string) {
  if (!to || !canEmail(env)) return;
  try {
    await sendEmail(env, { to, subject, text });
  } catch (err) {
    console.error("[safety] email failed", err);
  }
}

export async function alertNewSignIn(env: Env, origin: string, userId: string, label: string): Promise<void> {
  const body = `${label}. If that wasn't you, change your PIN in Settings: it signs everyone else out.`;
  await pushToUser(env, origin, userId, { kind: "signin", title: "New sign-in to your Crunchd account", body, url: "/settings#security" });
  const who = await recoveryEmailOf(env.DB, userId);
  await emailIfPossible(
    env,
    who?.email,
    `New sign-in to your ${env.APP_NAME} account`,
    `Hi ${who?.username},\n\nYour ${env.APP_NAME} account (${who?.username}) was just signed into on a device it hasn't used before:\n\n  ${label}\n\nIf that was you, there's nothing to do.\n\nIf it wasn't, open ${origin}/settings and change your PIN. That signs out every other device straight away.`,
  );
}

/** "Your PIN was changed / reset": a push and (if they have one) an email, so a takeover can't go unnoticed. */
export async function alertPinChanged(env: Env, origin: string, userId: string, how: "changed" | "reset"): Promise<void> {
  const body = `Your PIN was just ${how}${how === "reset" ? " from the link in your email" : ""}. If that wasn't you, use Forgotten your PIN? to get back in.`;
  await pushToUser(env, origin, userId, { kind: "signin", tag: "pin", title: `Your Crunchd PIN was ${how}`, body, url: "/settings#security" });
  const who = await recoveryEmailOf(env.DB, userId);
  await emailIfPossible(
    env,
    who?.email,
    `Your ${env.APP_NAME} PIN was ${how}`,
    `Hi ${who?.username},\n\nThe PIN for your ${env.APP_NAME} account (${who?.username}) was just ${how}, and every other device was signed out.\n\nIf that was you, there's nothing to do.\n\nIf it wasn't, go to ${origin}, tap "Forgotten your PIN?" and we'll email this address a link to set a new one.`,
  );
}

// Links ---------------------------------------------------------------------------

/** Make a one-time link token. Earlier unused links of the same kind stop working. */
export async function makeRecoveryToken(
  db: D1Database,
  userId: string,
  purpose: "confirm" | "reset",
  email: string,
  time = now(),
): Promise<string> {
  const token = randomToken();
  const life = purpose === "confirm" ? CONFIRM_LINK_HOURS * 60 * 60 : RESET_LINK_MINUTES * 60;
  await db.batch([
    db.prepare("DELETE FROM recovery_tokens WHERE user_id = ? AND purpose = ?").bind(userId, purpose),
    db
      .prepare("INSERT INTO recovery_tokens (token_hash, user_id, purpose, email, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(await sha256(token), userId, purpose, email, time + life, time),
  ]);
  return token;
}

/** Look up a link's token without using it up. Null if it's wrong, used or out of date. */
export async function findRecoveryToken(db: D1Database, token: unknown, purpose: "confirm" | "reset", time = now()) {
  if (typeof token !== "string" || !token || token.length > 200) return null;
  return db
    .prepare("SELECT user_id AS userId, email FROM recovery_tokens WHERE token_hash = ? AND purpose = ? AND expires_at > ?")
    .bind(await sha256(token), purpose, time)
    .first<{ userId: string; email: string }>();
}

/** Sign out every session of this person except the one making the request. Returns how many went. */
export async function signOutOthers(c: Context<AppContext>, userId: string): Promise<number> {
  const token = getCookie(c, SESSION_COOKIE);
  const keep = token ? await sha256(token) : "";
  const gone = await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").bind(userId, keep).run();
  return gone.meta.changes ?? 0;
}
