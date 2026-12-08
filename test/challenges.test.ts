import { beforeEach, describe, expect, it, vi } from "vitest";
import { challengesFor, monthBounds, monthIndexOf, monthKey, parseChallengeBadgeId, challengeBadgeId, TYPE_CHALLENGES } from "../shared/challenges";
import { checkChallenges, challengeWins, newMonthMessage, sendNewMonthPushes } from "../worker/lib/challenges";
import { checkAchievements, newBadgesSafely } from "../worker/lib/achievements";
import type { Env } from "../worker/env";

const pushed: { userId: string; title: string; kind: string }[] = [];
vi.mock("../worker/lib/notify", () => ({
  pushToUser: async (_env: unknown, _origin: string, userId: string, event: { title: string; kind: string }) => {
    pushed.push({ userId, title: event.title, kind: event.kind });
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
// Tuesday 2026-12-08 12:00 UTC. December 2026: Choc Hunter (3 new chocolates),
// Fresh Faces (5 new snacks), Every Week (3 different weeks).
const NOW = Date.UTC(2026, 11, 8, 12) / 1000;
const DEC1 = Date.UTC(2026, 11, 1) / 1000;

let db: D1Database;
let n = 0;
const addUser = (id: string) =>
  db.prepare("INSERT INTO users (id, username, email, created_at) VALUES (?, ?, ?, ?)").bind(id, id, `${id}@x.invalid`, NOW - 90 * DAY).run();
const checkIn = (userId: string, snackId: string, time: number, review: string | null = null) =>
  db
    .prepare("INSERT INTO checkins (id, user_id, snack_id, overall, review, created_at) VALUES (?, ?, ?, 4, ?, ?)")
    .bind(`c${++n}`, userId, snackId, review, time)
    .run();
const snacksOf = async (category: string, count: number) =>
  (await db.prepare("SELECT id FROM snacks WHERE category_id = ? ORDER BY id LIMIT ?").bind(category, count).all<{ id: string }>()).results.map((r) => r.id);

beforeEach(async () => {
  db = fakeD1();
  pushed.length = 0;
  n = 0;
  await addUser("jase");
  // The seed has only 3 chocolates: add a couple more.
  for (const id of ["test-choc-1", "test-choc-2"]) {
    await db.prepare("INSERT INTO snacks (id, name, category_id, country, status, created_at) VALUES (?, ?, 'chocolate', 'GB', 'approved', 0)").bind(id, id).run();
  }
});

describe("the rotation", () => {
  it("starts in December 2026 with chocolate, and changes every month", () => {
    const dec = monthIndexOf(NOW);
    expect(monthKey(dec)).toBe("2026-12");
    expect(challengesFor(dec).map((c) => c.id)).toEqual(["choc", "fresh", "weekly"]);
    expect(challengesFor(dec + 1).map((c) => c.id)).toEqual(["healthy", "mix", "days"]);
    // The type comes round again after 8 months.
    expect(challengesFor(dec + TYPE_CHALLENGES.length)[0].id).toBe("choc");
  });

  it("pairs every explore challenge with every habit challenge within 9 months", () => {
    const dec = monthIndexOf(NOW);
    const pairs = new Set(Array.from({ length: 9 }, (_, i) => challengesFor(dec + i).slice(1).map((c) => c.id).join("+")));
    expect(pairs.size).toBe(9);
  });

  it("gives month bounds in UTC and reads Chieve ids back", () => {
    const dec = monthIndexOf(NOW);
    expect(monthBounds(dec)).toEqual({ start: DEC1, end: Date.UTC(2027, 0, 1) / 1000 });
    const def = challengesFor(dec)[0];
    expect(challengeBadgeId(dec, def)).toBe("challenge:2026-12:choc");
    expect(parseChallengeBadgeId("challenge:2026-12:choc")).toEqual({ month: dec, def });
    expect(parseChallengeBadgeId("first_crunch")).toBeNull();
  });
});

describe("progress and Chieves", () => {
  it("only counts snacks you've never had before", async () => {
    const [a, b, c, d] = await snacksOf("chocolate", 4);
    await checkIn("jase", a, DEC1 - 10 * DAY); // tried in November: not new
    await checkIn("jase", a, DEC1 + DAY);
    await checkIn("jase", b, DEC1 + DAY);
    await checkIn("jase", b, DEC1 + 2 * DAY); // twice still counts once
    let { page, newly } = await checkChallenges(db, "jase", NOW);
    expect(page.challenges[0]).toMatchObject({ id: "choc", progress: 1, goal: 3, doneAt: null });
    expect(newly).toEqual([]);

    await checkIn("jase", c, NOW - 60);
    await checkIn("jase", d, NOW - 30);
    ({ page, newly } = await checkChallenges(db, "jase", NOW));
    expect(page.challenges[0]).toMatchObject({ progress: 3, doneAt: NOW });
    expect(newly.map((x) => x.name)).toEqual(["Choc Hunter · Dec 2026"]);
    expect(newly[0].description).toBe("Try 3 chocolates you've never had before in December 2026.");
    // Only once.
    expect((await checkChallenges(db, "jase", NOW)).newly).toEqual([]);
  });

  it("ignores check-ins that don't count and other months", async () => {
    const [a, b, c] = await snacksOf("chocolate", 3);
    await checkIn("jase", a, NOW);
    await checkIn("jase", b, NOW);
    await checkIn("jase", c, Date.UTC(2027, 0, 1) / 1000); // January
    await db.prepare("UPDATE checkins SET scored = 0 WHERE snack_id = ?").bind(b).run();
    const { page } = await checkChallenges(db, "jase", NOW);
    expect(page.challenges[0].progress).toBe(1);
  });

  it("counts different weeks for Every Week", async () => {
    const [s] = await snacksOf("crisps", 1);
    await checkIn("jase", s, DEC1 + 60); // Tuesday 1st (week 1)
    await checkIn("jase", s, DEC1 + DAY); // same week
    await checkIn("jase", s, NOW); // Tuesday 8th (week 2)
    let { page } = await checkChallenges(db, "jase", NOW);
    expect(page.challenges[2]).toMatchObject({ id: "weekly", progress: 2 });
    const later = NOW + 7 * DAY;
    await checkIn("jase", s, later);
    ({ page } = await checkChallenges(db, "jase", later));
    expect(page.challenges[2].doneAt).toBe(later);
  });

  it("counts days on a UK clock and proper reviews", async () => {
    // January 2027 is Good Intentions, Mix It Up, Five Day Feast.
    const jan = Date.UTC(2027, 0, 1) / 1000;
    const [s] = await snacksOf("crisps", 1);
    for (let i = 0; i < 5; i++) await checkIn("jase", s, jan + i * DAY + 3600);
    const { page } = await checkChallenges(db, "jase", jan + 10 * DAY);
    expect(page.challenges.map((c) => c.id)).toEqual(["healthy", "mix", "days"]);
    expect(page.challenges[2].doneAt).not.toBeNull();
    expect(page.challenges[1].progress).toBe(1); // one type so far
  });

  it("hands out Challenge Accepted and Clean Sweep with the check-in that finishes them", async () => {
    const choc = await snacksOf("chocolate", 3);
    const crisps = await snacksOf("crisps", 2);
    // Two different weeks so far, 5 new snacks, 3 new chocolates.
    await checkIn("jase", choc[0], DEC1 + 60);
    for (const id of [choc[1], choc[2], ...crisps]) await checkIn("jase", id, NOW - 600);
    let got = await newBadgesSafely(db, "jase", NOW);
    expect(got.map((b) => b.id)).toEqual(expect.arrayContaining(["challenge:2026-12:choc", "challenge:2026-12:fresh", "challenge_accepted"]));
    expect(got.some((b) => b.id === "clean_sweep")).toBe(false);

    const later = NOW + 7 * DAY;
    await checkIn("jase", crisps[0], later);
    got = await newBadgesSafely(db, "jase", later);
    expect(got.map((b) => b.id).sort()).toEqual(["challenge:2026-12:weekly", "clean_sweep"]);

    // On the profile: newest first, with the right names.
    const wins = await challengeWins(db, "jase");
    expect(wins[0].name).toBe("Every Week · Dec 2026");
    expect(wins).toHaveLength(3);
    const { page } = await checkAchievements(db, "jase", later);
    expect(page.challengeWins).toHaveLength(3);
  });
});

describe("the new month push", () => {
  it("goes to people with reminders on and a phone, skipping anyone already pushed", async () => {
    await addUser("sam");
    await addUser("alex");
    for (const id of ["jase", "sam"]) {
      await db.prepare("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, 'k', 'a', 0)").bind(id, `https://push.invalid/${id}`).run();
    }
    const out = await sendNewMonthPushes({ DB: db } as Env, "https://x.invalid", DEC1 + 18 * 3600, new Set(["sam"]));
    expect([...out]).toEqual(["jase"]);
    expect(pushed).toEqual([{ userId: "jase", title: "New challenges for December", kind: "challenge" }]);
  });

  it("names the three challenges", () => {
    const dec = monthIndexOf(NOW);
    expect(newMonthMessage(null, dec).body).toBe("🍫 Choc Hunter, 🆕 Fresh Faces, 🔁 Every Week. Finish one to earn its badge.");
    expect(newMonthMessage("lad", dec).title).toBe("December's challenges are in");
  });
});
