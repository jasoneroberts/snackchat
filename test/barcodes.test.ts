import { beforeEach, describe, expect, it } from "vitest";
import { checkDigitOk, normalizeBarcode } from "../shared/barcode";
import { findByBarcode, linkBarcode } from "../worker/lib/barcodes";
import { mergeSnacks } from "../worker/lib/mergeSnacks";
import { cleanName, guessCategory, guessFromProduct, likelyMatches, lookupOpenFoodFacts } from "../worker/lib/openFoodFacts";

// Node's own modules, loaded by name so the type check (which has no Node types) skips them.
const nodeModule = (name: string) => import(name);
const { readdirSync, readFileSync } = await nodeModule("node:fs");
const { DatabaseSync } = await nodeModule("node:sqlite");

// A tiny stand-in for Cloudflare D1 on top of Node's built-in SQLite, with
// every migration applied, so the invite SQL runs against the real schema.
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
    run: async () => {
      const r = sqlite.prepare(sql).run(...(args as never[]));
      return { meta: { changes: Number(r.changes) } };
    },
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

const T = 1_800_000_000;
let db: D1Database;

const addUser = (id: string) =>
  db.prepare("INSERT INTO users (id, username, email, created_at) VALUES (?, ?, ?, ?)").bind(id, id, `${id}@x.invalid`, T).run();
const addSnack = (id: string, name: string, status = "approved", by: string | null = null) =>
  db
    .prepare("INSERT INTO snacks (id, name, brand, category_id, status, created_by, created_at) VALUES (?, ?, 'Walkers', 'crisps', ?, ?, ?)")
    .bind(id, name, status, by, T)
    .run();

// Barcodes with valid check digits.
const EAN13 = "5000328657950";
const OTHER = "5000159461122";

describe("normalizeBarcode", () => {
  it("accepts EAN-13 and EAN-8 with a good check digit", () => {
    expect(normalizeBarcode(EAN13)).toBe(EAN13);
    expect(normalizeBarcode("96385074")).toBe("96385074");
  });
  it("drops spaces and dashes", () => {
    expect(normalizeBarcode("5 000328 657950")).toBe(EAN13);
    expect(normalizeBarcode("5000-3286-57950")).toBe(EAN13);
  });
  it("stores UPC-A and GTIN-14 the same way as EAN-13", () => {
    expect(normalizeBarcode("036000291452")).toBe("0036000291452");
    expect(normalizeBarcode("00036000291452")).toBe("0036000291452");
  });
  it("refuses a wrong check digit, wrong lengths, letters and all zeros", () => {
    expect(normalizeBarcode("5000328657951")).toBeNull();
    expect(normalizeBarcode("12345")).toBeNull();
    expect(normalizeBarcode("50003286579a0")).toBeNull();
    expect(normalizeBarcode("0000000000000")).toBeNull();
    expect(normalizeBarcode(42)).toBeNull();
  });
  it("checks digits the GTIN way", () => {
    expect(checkDigitOk("4006381333931")).toBe(true);
    expect(checkDigitOk("4006381333932")).toBe(false);
  });
});

describe("Open Food Facts guesses", () => {
  it("cleans a product name into Crunchd's naming rules", () => {
    expect(guessFromProduct({ product_name: "Walkers Cheese & Onion Crisps 6 x 25g", brands: "Walkers,PepsiCo", categories_tags: ["en:snacks", "en:salty-snacks", "en:crisps", "en:potato-crisps"] })).toEqual({
      name: "Cheese and Onion",
      brand: "Walkers",
      category: "crisps",
    });
  });
  it("prefers the English name and drops pack words and sizes", () => {
    expect(cleanName("PRAWN COCKTAIL Sharing Bag 150g", "Walkers")).toBe("Prawn Cocktail");
    expect(cleanName("McCoy's Flame Grilled Steak Multipack x6", "McCoy's")).toBe("Flame Grilled Steak");
  });
  it("keeps the maker when it's the whole name", () => {
    expect(cleanName("Twiglets", "Twiglets")).toBe("Twiglets");
  });
  it("picks a type from the categories, settling overlaps", () => {
    expect(guessCategory(["en:snacks", "en:sweet-snacks", "en:biscuits", "en:chocolate-biscuits"])).toBe("biscuits");
    expect(guessCategory(["en:salty-snacks", "en:popcorn"])).toBe("popcorn");
    expect(guessCategory(["en:salty-snacks", "en:crackers", "en:cheese-crackers"])).toBe("crackers");
    expect(guessCategory(["en:confectioneries", "en:candies", "en:gummies"])).toBe("chews");
    expect(guessCategory(["en:salty-snacks", "en:peanuts"])).toBe("nuts");
    expect(guessCategory(["en:dairies"])).toBeNull();
  });
  it("gives nothing for a product with no usable name", () => {
    expect(guessFromProduct({ brands: "Walkers" })).toBeNull();
  });
});

describe("likelyMatches", () => {
  const catalogue = [
    { id: "a", name: "Prawn Cocktail", brand: "Walkers" },
    { id: "b", name: "Prawn Cocktail", brand: "Skips" },
    { id: "c", name: "Cheese and Onion", brand: "Walkers" },
    { id: "d", name: "Ready Salted", brand: "Walkers" },
  ];
  it("puts the same maker and flavour first", () => {
    const m = likelyMatches({ name: "Prawn Cocktail Crisps", brand: "Walkers", category: "crisps" }, catalogue);
    expect(m.map((s) => s.id)).toEqual(["a", "b"]);
  });
  it("needs a flavour word in common, not just the maker", () => {
    expect(likelyMatches({ name: "Salt and Vinegar", brand: "Walkers", category: "crisps" }, catalogue)).toEqual([]);
  });
});

describe("lookupOpenFoodFacts", () => {
  const kv = () => {
    const store = new Map<string, string>();
    return {
      store,
      get: async (k: string) => (store.has(k) ? JSON.parse(store.get(k)!) : null),
      put: async (k: string, v: string) => void store.set(k, v),
    } as unknown as KVNamespace & { store: Map<string, string> };
  };
  const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("names itself, guesses, and remembers the answer", async () => {
    const cache = kv();
    let calls = 0;
    let agent = "";
    const fetcher = (async (_url: string, init: RequestInit) => {
      calls++;
      agent = new Headers(init.headers).get("User-Agent") ?? "";
      return new Response(JSON.stringify({ status: 1, product: { product_name: "Ready Salted", brands: "Walkers" } }));
    }) as unknown as typeof fetch;
    const env = { CACHE: cache, APP_NAME: "Crunchd" };
    expect(await lookupOpenFoodFacts(env, EAN13, fetcher)).toEqual({ name: "Ready Salted", brand: "Walkers", category: null });
    expect(agent).toMatch(/^Crunchd\/1\.0 \(https:\/\//);
    await lookupOpenFoodFacts(env, EAN13, fetcher);
    expect(calls).toBe(1);
  });
  it("caches 'not found' but not a busy server", async () => {
    const cache = kv();
    expect(await lookupOpenFoodFacts({ CACHE: cache, APP_NAME: "Crunchd" }, EAN13, reply(404, { status: 0 }))).toBeNull();
    expect(cache.store.size).toBe(1);
    expect(await lookupOpenFoodFacts({ CACHE: cache, APP_NAME: "Crunchd" }, OTHER, reply(429, {}))).toBeNull();
    expect(cache.store.size).toBe(1);
  });
});

describe("snack barcodes", () => {
  beforeEach(async () => {
    db = fakeD1();
    await addUser("u1");
    await addUser("u2");
    await addSnack("s1", "Ready Salted");
    await addSnack("s2", "Salt and Vinegar");
  });

  it("finds nothing for an unknown barcode, then the snack once linked", async () => {
    expect(await findByBarcode(db, EAN13, "u1")).toEqual({ kind: "none" });
    expect(await linkBarcode(db, EAN13, "s1", "u1", T)).toEqual({ ok: true });
    const found = await findByBarcode(db, EAN13, "u2");
    expect(found.kind === "snack" && found.snack.id).toBe("s1");
  });

  it("lets a snack have several barcodes (single bag and multipack)", async () => {
    await linkBarcode(db, EAN13, "s1", "u1", T);
    expect(await linkBarcode(db, OTHER, "s1", "u2", T)).toEqual({ ok: true });
    const found = await findByBarcode(db, OTHER, "u1");
    expect(found.kind === "snack" && found.snack.id).toBe("s1");
  });

  it("won't move a barcode that's already on another snack", async () => {
    await linkBarcode(db, EAN13, "s1", "u1", T);
    const res = await linkBarcode(db, EAN13, "s2", "u2", T);
    expect(res).toMatchObject({ ok: false, status: 409 });
    expect(await linkBarcode(db, EAN13, "s1", "u2", T)).toEqual({ ok: true }); // same snack again is fine
  });

  it("shows someone else's pending snack as waiting, and your own as yours", async () => {
    await addSnack("p1", "Pickled Onion", "pending", "u1");
    await linkBarcode(db, EAN13, "p1", "u1", T);
    expect((await findByBarcode(db, EAN13, "u1")).kind).toBe("snack");
    expect(await findByBarcode(db, EAN13, "u2")).toEqual({ kind: "waiting", name: "Pickled Onion", brand: "Walkers" });
  });

  it("won't link to someone else's pending snack", async () => {
    await addSnack("p1", "Pickled Onion", "pending", "u1");
    expect(await linkBarcode(db, EAN13, "p1", "u2", T)).toMatchObject({ ok: false, status: 404 });
  });

  it("frees a rejected snack's barcode for the right snack", async () => {
    await addSnack("p1", "Wrong One", "pending", "u1");
    await linkBarcode(db, EAN13, "p1", "u1", T);
    await db.prepare("UPDATE snacks SET status = 'rejected' WHERE id = 'p1'").run();
    expect(await findByBarcode(db, EAN13, "u2")).toEqual({ kind: "none" });
    expect(await linkBarcode(db, EAN13, "s1", "u2", T)).toEqual({ ok: true });
    const found = await findByBarcode(db, EAN13, "u1");
    expect(found.kind === "snack" && found.snack.id).toBe("s1");
  });

  it("moves barcodes when a duplicate is merged", async () => {
    await linkBarcode(db, EAN13, "s2", "u1", T);
    const merged = await mergeSnacks(db, "s2", "s1");
    expect(merged.ok).toBe(true);
    const found = await findByBarcode(db, EAN13, "u1");
    expect(found.kind === "snack" && found.snack.id).toBe("s1");
  });
});
