import { beforeEach, describe, expect, it } from "vitest";
import { commentCount, commentMessage, deleteComment, listComments, snippet, validateComment } from "../worker/lib/comments";
import { listCheckins } from "../worker/lib/feed";

// Node's own modules, loaded by name so the type check (which has no Node types) skips them.
const nodeModule = (name: string) => import(name);
const { readdirSync, readFileSync } = await nodeModule("node:fs");
const { DatabaseSync } = await nodeModule("node:sqlite");

// A tiny stand-in for Cloudflare D1 on Node's SQLite, with every migration applied.
function fakeD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of (readdirSync("migrations") as string[]).sort()) sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async (col?: string) => {
      const row = sqlite.prepare(sql).get(...(args as never[])) as Record<string, unknown> | undefined;
      return row ? (col ? row[col] : row) : null;
    },
    all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...(args as never[])).changes) } }),
  });
  return { prepare: (sql: string) => statement(sql) } as unknown as D1Database;
}

describe("checking what was typed", () => {
  it("tidies spaces and blank lines", () => {
    expect(validateComment({ body: "  great   crisp \r\n\r\n\r\n\r\n  would  eat again " })).toEqual({ ok: true, value: "great crisp\n\nwould eat again" });
  });
  it("refuses empty, too long and rude comments", () => {
    expect(validateComment({ body: "   " }).ok).toBe(false);
    expect(validateComment(null).ok).toBe(false);
    expect(validateComment({ body: "x".repeat(301) }).ok).toBe(false);
    expect(validateComment({ body: "x".repeat(300) }).ok).toBe(true);
    expect(validateComment({ body: "absolute cunt of a crisp" }).ok).toBe(false);
  });
});

describe("comment pushes", () => {
  it("quotes the comment in the owner's voice", () => {
    expect(commentMessage(null, "sam", "Wotsits", "Top pick")).toEqual({ title: "sam commented on your Wotsits check-in", body: '"Top pick"' });
    expect(commentMessage("lad", "dave", "Scampi Fries", "Proper")).toEqual({ title: "dave has words on your Scampi Fries", body: '"Proper"' });
  });
  it("cuts long comments to one short line", () => {
    expect(snippet("one\ntwo")).toBe("one two");
    const s = snippet("a".repeat(200));
    expect(s.length).toBe(80);
    expect(s.endsWith("…")).toBe(true);
  });
});

describe("comments on a check-in", () => {
  let db: D1Database;
  const T = 1_800_000_000;
  const owner = { id: "u-owner", is_admin: 0 };
  const sam = { id: "u-sam", is_admin: 0 };
  const dave = { id: "u-dave", is_admin: 0 };
  const admin = { id: "u-admin", is_admin: 1 };
  const comment = (id: string, userId: string, body: string, at: number) =>
    db.prepare("INSERT INTO comments (id, checkin_id, user_id, body, created_at) VALUES (?, 'c1', ?, ?, ?)").bind(id, userId, body, at).run();

  beforeEach(async () => {
    db = fakeD1();
    for (const [id, name] of [["u-owner", "owner"], ["u-sam", "sam"], ["u-dave", "dave"], ["u-admin", "boss"]]) {
      await db.prepare("INSERT INTO users (id, username, email, created_at) VALUES (?, ?, ?, ?)").bind(id, name, `${id}@x.invalid`, T).run();
    }
    const snack = await db.prepare("SELECT id FROM snacks LIMIT 1").first<string>("id");
    await db.prepare("INSERT INTO checkins (id, user_id, snack_id, overall, created_at) VALUES ('c1', 'u-owner', ?, 4, ?)").bind(snack, T).run();
    await comment("m1", "u-sam", "Lush", T + 10);
    await comment("m2", "u-dave", "Overrated", T + 20);
  });

  it("lists oldest first and says who can delete what", async () => {
    const forSam = await listComments(db, sam, "c1");
    expect(forSam.map((c) => [c.username, c.body, c.mine, c.canDelete])).toEqual([
      ["sam", "Lush", true, true],
      ["dave", "Overrated", false, false],
    ]);
    // The check-in's owner and admins can delete every comment.
    expect((await listComments(db, owner, "c1")).every((c) => c.canDelete && !c.mine)).toBe(true);
    expect((await listComments(db, admin, "c1")).every((c) => c.canDelete)).toBe(true);
  });

  it("only lets the writer, the owner or an admin delete", async () => {
    expect(await deleteComment(db, sam, "c1", "m2")).toBe(false); // dave's
    expect(await deleteComment(db, sam, "c1", "m1")).toBe(true); // her own
    expect(await deleteComment(db, owner, "c1", "m2")).toBe(true); // on their check-in
    await comment("m3", "u-sam", "Again", T + 30);
    expect(await deleteComment(db, admin, "c1", "m3")).toBe(true);
    expect(await commentCount(db, owner.id, "c1")).toBe(0);
  });

  it("can't delete through the wrong check-in", async () => {
    expect(await deleteComment(db, admin, "other", "m1")).toBe(false);
  });

  it("hides comments from blocked people, in the list and the feed count", async () => {
    await db.prepare("INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ('u-dave', 'u-sam', ?)").bind(T).run();
    expect((await listComments(db, sam, "c1")).map((c) => c.username)).toEqual(["sam"]);
    expect(await commentCount(db, sam.id, "c1")).toBe(1);
    const [item] = await listCheckins(db, { viewerId: sam.id });
    expect(item.comments).toBe(1);
    const [forOwner] = await listCheckins(db, { viewerId: owner.id });
    expect(forOwner.comments).toBe(2);
  });

  it("goes when the check-in goes", async () => {
    await db.prepare("DELETE FROM checkins WHERE id = 'c1'").run();
    expect(await db.prepare("SELECT COUNT(*) AS n FROM comments").first<number>("n")).toBe(0);
  });
});

describe("reporting a comment", () => {
  it("keeps every old report when the table is rebuilt", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON");
    const files = (readdirSync("migrations") as string[]).sort();
    for (const file of files.filter((f) => f < "0037")) sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
    sqlite.exec("INSERT INTO users (id, username, email, created_at) VALUES ('u1', 'sam', 'x@x.invalid', 1)");
    sqlite.exec(
      "INSERT INTO reports (id, reporter_id, target_type, target_id, reason, resolved, created_at, note, resolved_at, outcome) VALUES ('r1', 'u1', 'checkin', 'c1', 'rude', 1, 5, 'mean', 6, 'dismiss')",
    );
    for (const file of files.filter((f) => f >= "0037")) sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
    expect(sqlite.prepare("SELECT * FROM reports").all()).toEqual([
      { id: "r1", reporter_id: "u1", target_type: "checkin", target_id: "c1", reason: "rude", resolved: 1, created_at: 5, note: "mean", resolved_at: 6, outcome: "dismiss" },
    ]);
    // The indexes came back too.
    const indexes = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'reports' AND name NOT LIKE 'sqlite_%'").all();
    expect(indexes.map((i: { name: string }) => i.name).sort()).toEqual(["reports_open", "reports_target"]);
  });

  it("is allowed by the rebuilt reports table", async () => {
    const db = fakeD1();
    await db.prepare("INSERT INTO users (id, username, email, created_at) VALUES ('u1', 'sam', 'x@x.invalid', 1)").run();
    await db
      .prepare("INSERT INTO reports (id, reporter_id, target_type, target_id, reason, created_at, note) VALUES ('r1', 'u1', 'comment', 'm1', 'rude', 1, 'mean')")
      .run();
    expect(await db.prepare("SELECT note FROM reports WHERE id = 'r1'").first<string>("note")).toBe("mean");
    await expect(
      db.prepare("INSERT INTO reports (id, reporter_id, target_type, target_id, reason, created_at) VALUES ('r2', 'u1', 'nonsense', 'x', 'rude', 1)").run(),
    ).rejects.toThrow();
  });
});
