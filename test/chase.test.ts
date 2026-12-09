import { beforeEach, describe, expect, it, vi } from "vitest";
import { chaseMessage, pickRace, raceOn, sendChasePushes, type Race } from "../worker/lib/chase";
import type { Env } from "../worker/env";

// Pushes are recorded instead of sent.
const pushed: { userId: string; title: string; body: string; kind: string }[] = [];
vi.mock("../worker/lib/notify", () => ({
  pushToUser: async (_env: unknown, _origin: string, userId: string, event: { title: string; body: string; kind: string }) => {
    pushed.push({ userId, title: event.title, body: event.body, kind: event.kind });
    return 1;
  },
}));

// Node's own modules, loaded by name so the type check (which has no Node types) skips them.
const nodeModule = (name: string) => import(name);
const { readdirSync, readFileSync } = await nodeModule("node:fs");
const { DatabaseSync } = await nodeModule("node:sqlite");

// Cloudflare D1 stood in for by Node's SQLite, with every migration applied.
function fakeD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of (readdirSync("migrations") as string[]).sort()) sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  const run = (sql: string, args: unknown[]) => {
    const r = sqlite.prepare(sql).run(...(args as never[]));
    return { meta: { changes: Number(r.changes) } };
  };
  const statement = (sql: string, args: unknown[] = []) => ({
    sql,
    args,
    bind: (...next: unknown[]) => statement(sql, next),
    first: async (col?: string) => {
      const row = sqlite.prepare(sql).get(...(args as never[])) as Record<string, unknown> | undefined;
      return row ? (col ? row[col] : row) : null;
    },
    all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
    run: async () => run(sql, args),
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (list: ReturnType<typeof statement>[]) => {
      sqlite.exec("BEGIN");
      try {
        const out = list.map((s) => run(s.sql, s.args));
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;
}

const DAY = 86400;
const MONDAY = Date.UTC(2026, 11, 7) / 1000; // Monday 2026-12-07
const SUNDAY_6PM = MONDAY + 6 * DAY + 18 * 3600;

let db: D1Database;
let n = 0;
const env = () => ({ DB: db }) as unknown as Env;
const addUser = async (id: string, opts: { push?: boolean; private?: boolean } = {}) => {
  await db
    .prepare("INSERT INTO users (id, username, email, created_at, is_private) VALUES (?, ?, ?, ?, ?)")
    .bind(id, id, `${id}@x.invalid`, MONDAY - 90 * DAY, opts.private ? 1 : 0)
    .run();
  if (opts.push !== false)
    await db.prepare("INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, 'k', 'a', 0)").bind(`https://p/${id}`, id).run();
};
/** A check-in this week worth `points`. */
const score = async (userId: string, points: number, time = MONDAY + DAY) => {
  const id = `c${++n}`;
  await db.prepare("INSERT INTO checkins (id, user_id, snack_id, overall, created_at) VALUES (?, ?, 'seed-scampi-fries', 4, ?)").bind(id, userId, time).run();
  await db.prepare("INSERT INTO points_ledger (user_id, checkin_id, reason, points, created_at) VALUES (?, ?, 'new_snack', ?, ?)").bind(userId, id, points, time).run();
};
const squad = async (id: string, mode: string, members: string[]) => {
  await db
    .prepare("INSERT INTO groups (id, name, invite_code, scoring_mode, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0)")
    .bind(id, id, `inv-${id}`, mode, members[0])
    .run();
  for (const m of members) await db.prepare("INSERT INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, 0)").bind(id, m).run();
};

beforeEach(() => {
  db = fakeD1();
  pushed.length = 0;
  n = 0;
});

describe("who's in a race with who", () => {
  const row = (userId: string, value: number, lastAt: number | null = value ? 1 : null) => ({ userId, username: userId, value, lastAt });

  it("chases whoever is directly above", () => {
    const rows = [row("dave", 5), row("sam", 3), row("jase", 1)];
    expect(raceOn(rows, "jase", "checkins", "Pub Lads")).toEqual({ kind: "behind", rival: "sam", gap: 2, mode: "checkins", squad: "Pub Lads" });
  });

  it("defends top spot, and says nothing when nobody else has scored", () => {
    expect(raceOn([row("jase", 4), row("dave", 3)], "jase", "checkins", null)).toMatchObject({ kind: "ahead", rival: "dave", gap: 1 });
    expect(raceOn([row("jase", 4), row("dave", 0)], "jase", "checkins", null)).toBeNull();
    expect(raceOn([row("jase", 0), row("dave", 0)], "jase", "checkins", null)).toBeNull();
    expect(raceOn([row("jase", 4)], "jase", "checkins", null)).toBeNull();
  });

  it("spots a tie, whichever side of it you are", () => {
    // Same score: whoever got there first ranks higher, but it's a tie either way.
    expect(raceOn([row("dave", 2, 1), row("jase", 2, 2)], "jase", "checkins", null)).toMatchObject({ kind: "level", rival: "dave", gap: 0 });
    expect(raceOn([row("dave", 2, 2), row("jase", 2, 1)], "jase", "checkins", null)).toMatchObject({ kind: "level", rival: "dave", gap: 0 });
  });

  it("never names someone blocked", () => {
    const rows = [row("dave", 5), row("sam", 3), row("jase", 1)];
    expect(raceOn(rows, "jase", "checkins", null, new Set(["sam"]))).toMatchObject({ rival: "dave", gap: 4 });
  });

  it("prefers being behind, then the closest race, then squads over the global board", () => {
    const r = (kind: Race["kind"], gap: number, mode: Race["mode"] = "checkins"): Race => ({ kind, gap, mode, rival: "x", squad: `${kind}${gap}${mode}` });
    expect(pickRace([r("ahead", 1), r("behind", 3)], null)?.kind).toBe("behind");
    // 15 points is about 1.5 check-ins, so 1 check-in is closer.
    expect(pickRace([r("behind", 15, "points"), r("behind", 1)], null)?.mode).toBe("checkins");
    expect(pickRace([], r("behind", 9))?.gap).toBe(9);
    expect(pickRace([r("ahead", 2)], r("behind", 1))?.kind).toBe("ahead");
  });
});

describe("chase messages", () => {
  const race: Race = { kind: "behind", rival: "Dave", gap: 2, mode: "checkins", squad: "Pub Lads" };
  it("says how far behind, where and in what", () => {
    expect(chaseMessage("grownup", race)).toEqual({
      title: "2 check-ins behind Dave",
      body: "That's in Pub Lads this week. It closes at midnight, so there's still time to catch up.",
    });
    expect(chaseMessage("grownup", { ...race, gap: 1, mode: "unique", squad: null }).title).toBe("1 different snack behind Dave");
    expect(chaseMessage("grownup", { ...race, squad: null }).body).toContain("this week's board");
  });
  it("speaks lad", () => {
    expect(chaseMessage("lad", race).title).toBe("Dave's got you by 2 check-ins");
    expect(chaseMessage("lad", { ...race, squad: null }).body).toContain("the Table");
    expect(chaseMessage("lad", { ...race, kind: "ahead", gap: 10, mode: "points" }).title).toBe("Dave's 10 points behind you");
  });
});

describe("Sunday chase pushes", () => {
  it("tells squad members how close they are, by the squad's own scoring", async () => {
    for (const id of ["jase", "dave", "sam"]) await addUser(id);
    await squad("Pub Lads", "checkins", ["jase", "dave", "sam"]);
    await score("dave", 10);
    await score("dave", 10);
    await score("dave", 10);
    await score("jase", 50); // lots of points, but only 1 check-in
    const sent = await sendChasePushes(env(), "https://x", SUNDAY_6PM);
    expect([...sent].sort()).toEqual(["dave", "jase", "sam"]);
    const by = Object.fromEntries(pushed.map((p) => [p.userId, p.title]));
    expect(by.jase).toBe("2 check-ins behind dave");
    expect(by.dave).toBe("You're top, jase is 2 check-ins behind");
    expect(by.sam).toBe("1 check-in behind jase");
    expect(pushed.every((p) => p.kind === "chase")).toBe(true);
  });

  it("falls back to this week's global board, by points, naming only public profiles", async () => {
    await addUser("jase");
    await addUser("dave");
    await addUser("hidden", { push: false, private: true });
    await score("dave", 40);
    await score("hidden", 25);
    await score("jase", 20);
    await score("jase", 10, MONDAY - DAY); // last week: doesn't count
    await sendChasePushes(env(), "https://x", SUNDAY_6PM);
    const jase = pushed.find((p) => p.userId === "jase")!;
    expect(jase.title).toBe("20 points behind dave");
    expect(jase.body).toContain("this week's board");
  });

  it("skips people already nudged, with reminders off, or with no phone", async () => {
    await addUser("jase");
    await addUser("dave");
    await addUser("sam", { push: false });
    await addUser("pat");
    for (const id of ["jase", "dave", "sam", "pat"]) await score(id, 10 + n);
    await db.prepare("UPDATE users SET reminders = 0 WHERE id = 'pat'").run();
    const sent = await sendChasePushes(env(), "https://x", SUNDAY_6PM, new Set(["jase"]));
    expect([...sent]).toEqual(["dave"]);
  });

  it("says nothing when nobody has checked in this week", async () => {
    await addUser("jase");
    await addUser("dave");
    expect((await sendChasePushes(env(), "https://x", SUNDAY_6PM)).size).toBe(0);
  });
});
