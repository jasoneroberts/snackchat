import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AppContext, Env } from "../worker/env";
import { auth } from "../worker/routes/auth";
import { account } from "../worker/routes/account";
import { getSessionUser } from "../worker/lib/session";
import { cleanEmail, deviceLabel, maskEmail, newPinError, RESET_RESEND_SECONDS } from "../worker/lib/accountSafety";
import { COMMON_PIN_ERROR } from "../worker/lib/quickSignIn";

// Node's own modules, loaded by name so the type check (which has no Node types) skips them.
const nodeModule = (name: string) => import(name);
const { readdirSync, readFileSync } = await nodeModule("node:fs");
const { DatabaseSync } = await nodeModule("node:sqlite");

// D1 stand-in on Node's SQLite with every migration applied.
function fakeD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of (readdirSync("migrations") as string[]).sort()) sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  const statement = (sql: string, args: unknown[] = []) => ({
    sql,
    args,
    bind: (...next: unknown[]) => statement(sql, next),
    first: async (col?: string) => {
      const row = sqlite.prepare(sql).get(...(args as never[])) as Record<string, unknown> | undefined;
      return row ? (col ? row[col] : row) : null;
    },
    all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...(args as never[])).changes) } }),
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (list: ReturnType<typeof statement>[]) => {
      sqlite.exec("BEGIN");
      try {
        const out = list.map((s) => ({ meta: { changes: Number(sqlite.prepare(s.sql).run(...(s.args as never[])).changes) } }));
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;
}

describe("the rules", () => {
  it("describes devices roughly", () => {
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
    const android = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
    const edge = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0";
    expect(deviceLabel(iphone, { city: "Leeds", country: "GB" })).toBe("iPhone, Safari, near Leeds");
    expect(deviceLabel(android, { country: "GB" })).toBe("Android phone, Chrome, in GB");
    expect(deviceLabel(edge)).toBe("Windows PC, Edge");
    expect(deviceLabel(undefined)).toBe("Unknown device");
  });

  it("masks an email address", () => {
    expect(maskEmail("jase@outlook.com")).toBe("j***@outlook.com");
    expect(maskEmail("nope")).toBe("***");
  });

  it("holds new PINs to the new-account rules", () => {
    expect(newPinError("12")).toBe("PINs are 4 to 8 digits.");
    expect(newPinError("1234")).toBe(COMMON_PIN_ERROR);
    expect(newPinError("4831", "4831")).toMatch(/PIN you have now/);
    expect(newPinError("4831", "9264")).toBeNull();
  });

  it("checks email addresses", () => {
    expect(cleanEmail("  Sam@Example.COM ")).toBe("sam@example.com");
    expect(cleanEmail("not an email")).toBeNull();
  });
});

// The routes, end to end, on the fake database. Each "phone" keeps its own cookies.
describe("account safety routes", () => {
  let db: D1Database;
  let emails: { to: string; subject: string; text: string }[];
  let app: Hono<AppContext>;
  const env = () =>
    ({
      DB: db,
      AUTH_LIMITER: { limit: async () => ({ success: true }) },
      APP_NAME: "Crunchd",
      EMAIL_MODE: "resend",
      RESEND_API_KEY: "test",
      EMAIL_FROM: "Crunchd <hello@getcrunchd.com>",
      QUICK_SIGNIN: "on",
    }) as unknown as Env;

  beforeEach(() => {
    db = fakeD1();
    emails = [];
    // Turnstile always passes; emails to Resend are kept instead of sent.
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.includes("api.resend.com")) {
        emails.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });
    app = new Hono<AppContext>().basePath("/api");
    app.use("*", async (c, next) => {
      c.set("user", await getSessionUser(c));
      await next();
    });
    app.route("/auth", auth);
    app.route("/account", account);
    app.onError((err, c) => c.json({ error: err.message }, (err as { status?: number }).status === 401 ? 401 : 500));
  });
  afterEach(() => vi.unstubAllGlobals());

  // Background jobs (alerts) run without waiting; give them a moment.
  const settle = () => new Promise((r) => setTimeout(r, 30));

  function phone(ua = "Mozilla/5.0 (iPhone) Safari/604.1") {
    const jar = new Map<string, string>();
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(
        `https://getcrunchd.com/api${path}`,
        {
          method,
          headers: {
            "content-type": "application/json",
            "user-agent": ua,
            cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        env(),
      );
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attrs] = line.split(";");
        const [k, v] = pair.split("=");
        if (attrs.some((a) => /max-age=0\b/i.test(a)) || v === "") jar.delete(k.trim());
        else jar.set(k.trim(), v);
      }
      await settle();
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown>, location: res.headers.get("location") };
    };
    return {
      jar,
      get: (path: string) => call("GET", path),
      post: (path: string, body: unknown = {}) => call("POST", path, body),
      signIn: (username: string, pin: string) => call("POST", "/auth/quick", { username, pin, turnstileToken: "ok" }),
    };
  }

  const tokenFrom = (text: string) => decodeURIComponent(/token=([^\s]+)/.exec(text)![1]);

  /** Sam joins on phone A and confirms a recovery email. */
  async function samWithEmail() {
    const a = phone();
    expect((await a.signIn("sam", "4831")).status).toBe(201);
    expect((await a.post("/account/recovery-email", { email: "sam@example.com", pin: "4831" })).status).toBe(200);
    const confirm = await a.get(`/auth/recovery/confirm?token=${encodeURIComponent(tokenFrom(emails.at(-1)!.text))}`);
    expect(confirm.location).toBe("/settings?recovery=confirmed#security");
    emails = [];
    return a;
  }

  it("only keeps a recovery email once its link is opened, and needs the PIN", async () => {
    const a = phone();
    await a.signIn("sam", "4831");
    expect((await a.post("/account/recovery-email", { email: "sam@example.com", pin: "0000" })).status).toBe(401);
    expect(emails).toHaveLength(0);
    await a.post("/account/recovery-email", { email: "sam@example.com", pin: "4831" });
    expect(emails[0].to).toBe("sam@example.com");
    let info = (await a.get("/account/security")).body;
    expect(info).toMatchObject({ canEmail: true, recoveryEmail: null, pendingEmail: "sam@example.com" });
    await a.get(`/auth/recovery/confirm?token=${encodeURIComponent(tokenFrom(emails[0].text))}`);
    info = (await a.get("/account/security")).body;
    expect(info).toMatchObject({ recoveryEmail: "sam@example.com", pendingEmail: null });
  });

  it("flags a sign-in on a new device, but not a known one or a brand new account", async () => {
    const a = await samWithEmail();
    expect(emails).toHaveLength(0); // joining on phone A wasn't flagged
    const b = phone("Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36");
    await b.signIn("sam", "4831");
    expect(emails).toHaveLength(1);
    expect(emails[0].subject).toMatch(/New sign-in/);
    expect(emails[0].text).toContain("Android phone, Chrome");
    await a.post("/auth/logout");
    await a.signIn("sam", "4831");
    await b.signIn("sam", "4831");
    expect(emails).toHaveLength(1); // both phones are known now
    const devices = (await a.get("/account/security")).body.devices as { thisDevice: boolean }[];
    expect(devices).toHaveLength(2);
    expect(devices.filter((d) => d.thisDevice)).toHaveLength(1);
  });

  it("changes the PIN, signs out everyone else, keeps this phone", async () => {
    const a = await samWithEmail();
    const b = phone("Other");
    await b.signIn("sam", "4831");
    const wrong = await a.post("/account/pin", { current: "1111", pin: "5927" });
    expect(wrong.status).toBe(401);
    expect(await db.prepare("SELECT wrong FROM pin_failures").first("wrong")).toBe(1);

    expect((await a.post("/account/pin", { current: "4831", pin: "1234" })).body.error).toBe(COMMON_PIN_ERROR);
    const ok = await a.post("/account/pin", { current: "4831", pin: "5927" });
    expect(ok.body).toEqual({ ok: true, signedOut: 1 });
    expect((await a.get("/account/security")).status).toBe(200); // still signed in
    expect((await b.get("/account/security")).status).toBe(401); // signed out
    expect((await b.signIn("sam", "4831")).status).toBe(401);
    expect((await b.signIn("sam", "5927")).status).toBe(200);
    expect(emails.some((e) => /PIN was changed/.test(e.subject))).toBe(true);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM pin_failures").first("n")).toBe(0);
  });

  it("resets a forgotten PIN from the email link, once", async () => {
    const a = await samWithEmail();
    const other = phone("Another");
    const unknown = await other.post("/auth/forgot-pin", { username: "nobody", turnstileToken: "ok" });
    const forgot = await other.post("/auth/forgot-pin", { username: "sam", turnstileToken: "ok" });
    expect(forgot.body.message).toBe(unknown.body.message); // can't tell who has an email
    expect(emails).toHaveLength(1);
    await other.post("/auth/forgot-pin", { username: "sam", turnstileToken: "ok" });
    expect(emails).toHaveLength(1); // a second ask straight away is skipped
    expect(RESET_RESEND_SECONDS).toBeGreaterThan(0);

    const token = tokenFrom(emails[0].text);
    expect(emails[0].text).toContain("https://getcrunchd.com/reset-pin?token=");
    expect((await other.get(`/auth/reset-pin?token=${encodeURIComponent(token)}`)).body).toEqual({ ok: true, username: "sam" });
    expect((await other.post("/auth/reset-pin", { token, pin: "0000" })).body.error).toBe(COMMON_PIN_ERROR);
    expect((await other.post("/auth/reset-pin", { token, pin: "6152" })).status).toBe(200);

    expect((await other.get("/account/security")).status).toBe(200); // signed in by the reset
    expect((await a.get("/account/security")).status).toBe(401); // everyone else signed out
    expect((await a.signIn("sam", "6152")).status).toBe(200);
    expect((await other.post("/auth/reset-pin", { token, pin: "7381" })).status).toBe(400); // used up
    expect(emails.some((e) => /PIN was reset/.test(e.subject))).toBe(true);
  });

  it("kills a reset link if the recovery email is removed", async () => {
    const a = await samWithEmail();
    const other = phone("Another");
    await other.post("/auth/forgot-pin", { username: "sam", turnstileToken: "ok" });
    const token = tokenFrom(emails[0].text);
    expect((await a.post("/account/recovery-email/remove", { pin: "4831" })).status).toBe(200);
    expect((await other.get(`/auth/reset-pin?token=${encodeURIComponent(token)}`)).body.ok).toBe(false);
    expect((await other.post("/auth/reset-pin", { token, pin: "6152" })).status).toBe(400);
  });

  it("refuses recovery email and forgot-PIN while email is off", async () => {
    const a = phone();
    await a.signIn("sam", "4831");
    const off = () => ({ ...env(), EMAIL_MODE: "log" }) as unknown as Env;
    const res = await app.request("https://getcrunchd.com/api/auth/forgot-pin", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }, off());
    expect(res.status).toBe(503);
  });
});
