import { beforeEach, describe, expect, it } from "vitest";
import { invitePreview, previewTags } from "../worker/lib/linkPreview";
import {
  PREVIEW_FACES,
  jpegSize,
  previewFaces,
  previewInfo,
  previewKey,
  previewKeyFromPath,
  previewVersion,
  savePreview,
} from "../worker/lib/squadPreview";
import { whoLine } from "../src/lib/squadCardText";

// Node's own modules, loaded by name so the type check (which has no Node types) skips them.
const nodeModule = (name: string) => import(name);
const { readdirSync, readFileSync } = await nodeModule("node:fs");
const { DatabaseSync } = await nodeModule("node:sqlite");

// Cloudflare D1 on Node's built-in SQLite, every migration applied.
function fakeD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of (readdirSync("migrations") as string[]).sort()) sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async (col?: string) => {
      const row = sqlite.prepare(sql).get(...(args as never[])) as Record<string, unknown> | undefined;
      return row ? (col ? row[col] : row) : null;
    },
    all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
    run: async () => sqlite.prepare(sql).run(...(args as never[])),
  });
  return { prepare: (sql: string) => statement(sql) } as unknown as D1Database;
}

// Just enough of an R2 bucket: a map of keys to bytes.
function fakeR2() {
  const store = new Map<string, Uint8Array>();
  const bucket = {
    head: async (key: string) => (store.has(key) ? { key } : null),
    put: async (key: string, bytes: Uint8Array) => void store.set(key, bytes),
    list: async ({ prefix }: { prefix: string }) => ({ objects: [...store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }),
    delete: async (keys: string | string[]) => [keys].flat().forEach((k) => store.delete(k)),
  };
  return { store, bucket: bucket as unknown as R2Bucket };
}

/** The start of a JPEG: the SOI marker, an APP0 segment, then a SOF0 frame header with the size. */
function fakeJpeg(width: number, height: number): Uint8Array {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, 0xff, 0xd9]);
}

let db: D1Database;
const T = 1_800_000_000;
const addUser = (id: string, opts: { avatar?: string; private?: boolean } = {}) =>
  db
    .prepare("INSERT INTO users (id, username, email, created_at, avatar_id, is_private) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, id, `${id}@x.invalid`, T, opts.avatar ?? null, opts.private ? 1 : 0)
    .run();
const join = (userId: string, role: string, at: number) =>
  db.prepare("INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES ('g1', ?, ?, ?)").bind(userId, role, at).run();

beforeEach(async () => {
  db = fakeD1();
  await addUser("owner");
  await addUser("amy");
  await addUser("bob", { avatar: "bob-pic" });
  await addUser("shy", { avatar: "shy-pic", private: true });
  await db.prepare("INSERT INTO groups (id, name, invite_code, created_by, created_at) VALUES ('g1', 'Roberts snacks', 'AB12CD', 'owner', ?)").bind(T).run();
  await join("amy", "member", T + 1);
  await join("shy", "member", T + 2);
  await join("bob", "member", T + 3);
  await join("owner", "owner", T + 4);
});

describe("who's on a squad's invite picture", () => {
  it("puts the owner first, then people with photos, then the longest-standing", async () => {
    const faces = await previewFaces(db, "g1");
    expect(faces.map((f) => f.username)).toEqual(["owner", "bob", "amy", "shy"]);
  });

  it("never shows a private person's photo or names them", async () => {
    const shy = (await previewFaces(db, "g1")).find((f) => f.username === "shy")!;
    expect(shy).toEqual({ username: "shy", avatarId: null, named: false });
  });

  it("stops at six faces but counts everyone", async () => {
    for (let i = 0; i < 8; i++) {
      await addUser(`m${i}`);
      await join(`m${i}`, "member", T + 10 + i);
    }
    const info = await previewInfo(db, fakeR2().bucket, { id: "g1", name: "Roberts snacks", picture_id: null });
    expect(info.faces).toHaveLength(PREVIEW_FACES);
    expect(info.members).toBe(12);
  });
});

describe("the picture's version", () => {
  const base = { name: "Roberts snacks", pictureId: null, members: 3, faces: [{ username: "amy", avatarId: null, named: true }] };

  it("stays the same while nothing on the picture changes", async () => {
    expect(await previewVersion(base)).toBe(await previewVersion({ ...base }));
    expect(await previewVersion(base)).toMatch(/^[A-Za-z0-9_-]{16}$/);
  });

  it("changes with the name, picture, member count or a face's photo", async () => {
    const v = await previewVersion(base);
    expect(await previewVersion({ ...base, name: "Roberts crisps" })).not.toBe(v);
    expect(await previewVersion({ ...base, pictureId: "p1" })).not.toBe(v);
    expect(await previewVersion({ ...base, members: 4 })).not.toBe(v);
    expect(await previewVersion({ ...base, faces: [{ username: "amy", avatarId: "new", named: true }] })).not.toBe(v);
  });
});

describe("storing a drawn picture", () => {
  const group = { id: "g1", name: "Roberts snacks", picture_id: null };

  it("reads a JPEG's size, and rejects anything that isn't one", () => {
    expect(jpegSize(fakeJpeg(1200, 630))).toEqual({ width: 1200, height: 630 });
    expect(jpegSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(jpegSize(new Uint8Array([]))).toBeNull();
  });

  it("saves a 1200 × 630 JPEG for the current version and drops older ones", async () => {
    const { store, bucket } = fakeR2();
    store.set("og/squads/g1/oldversion1234.jpg", new Uint8Array([1]));
    store.set("og/squads/g2/otherSquad12345.jpg", new Uint8Array([1]));
    const info = await previewInfo(db, bucket, group);
    expect(info.ready).toBe(false);

    const result = await savePreview(bucket, info, "g1", info.version, fakeJpeg(1200, 630));
    expect(result).toEqual({ ok: true, image: `/og/squads/g1/${info.version}.jpg` });
    expect([...store.keys()].sort()).toEqual([previewKey("g1", info.version), "og/squads/g2/otherSquad12345.jpg"]);
    expect((await previewInfo(db, bucket, group)).ready).toBe(true);
  });

  it("refuses a picture drawn for an out-of-date version, the wrong size or not a JPEG", async () => {
    const { store, bucket } = fakeR2();
    const info = await previewInfo(db, bucket, group);
    expect(await savePreview(bucket, info, "g1", "stale-version-1", fakeJpeg(1200, 630))).toMatchObject({ ok: false, status: 409 });
    expect(await savePreview(bucket, info, "g1", info.version, fakeJpeg(1080, 1920))).toMatchObject({ ok: false, status: 400 });
    expect(await savePreview(bucket, info, "g1", info.version, new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toMatchObject({ ok: false, status: 400 });
    expect(store.size).toBe(0);
  });

  it("is a new version once someone joins, so chat apps fetch a fresh picture", async () => {
    const { bucket } = fakeR2();
    const before = await previewInfo(db, bucket, group);
    await addUser("newbie");
    await join("newbie", "member", T + 20);
    expect((await previewInfo(db, bucket, group)).version).not.toBe(before.version);
  });
});

describe("the public picture address", () => {
  it("maps only well-formed picture paths to R2 keys", () => {
    expect(previewKeyFromPath("/og/squads/g1/abcDEF123_-xyz00.jpg")).toBe("og/squads/g1/abcDEF123_-xyz00.jpg");
    expect(previewKeyFromPath("/og/squads/g1/../../avatars/x.jpg")).toBeNull();
    expect(previewKeyFromPath("/og/squads/g1/short.jpg")).toBeNull();
    expect(previewKeyFromPath("/og/squads/g1/abcdefgh12345678.png")).toBeNull();
    expect(previewKeyFromPath("/avatars/u1/abc")).toBeNull();
  });

  it("points the link preview at the squad's own picture once there is one", () => {
    const own = invitePreview({ name: "Roberts snacks", members: 6 }, "https://getcrunchd.com", "u", "/og/squads/g1/v1.jpg");
    expect(own.image).toBe("https://getcrunchd.com/og/squads/g1/v1.jpg");
    expect(previewTags(own)).toContain('content="Roberts snacks on Crunchd, with 6 members"');
    const general = invitePreview({ name: "Roberts snacks", members: 6 }, "https://getcrunchd.com", "u");
    expect(general.image).toBe("https://getcrunchd.com/og-image.png");
  });
});

describe("the line under the faces", () => {
  const f = (username: string, named = true) => ({ username, avatarId: null, named });

  it("names up to three public members and counts the rest", () => {
    expect(whoLine([f("jase")], 1)).toBe("jase is rating snacks");
    expect(whoLine([f("jase"), f("sam")], 2)).toBe("jase and sam are rating snacks");
    expect(whoLine([f("jase"), f("sam"), f("dave")], 3)).toBe("jase, sam and dave are rating snacks");
    expect(whoLine([f("jase"), f("sam"), f("dave"), f("kim")], 9)).toBe("jase, sam, dave and 6 more are rating snacks");
    expect(whoLine([f("jase")], 4)).toBe("jase and 3 more are rating snacks");
  });

  it("leaves private people out of the names", () => {
    expect(whoLine([f("shy", false), f("sam")], 2)).toBe("sam and 1 more are rating snacks");
    expect(whoLine([f("shy", false)], 1)).toBe("1 person is rating snacks");
    expect(whoLine([f("shy", false), f("ghost", false)], 2)).toBe("2 people are rating snacks");
  });
});
