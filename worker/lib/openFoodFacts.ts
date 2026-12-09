/**
 * Looking up a barcode in Open Food Facts, the free, crowd-sourced database
 * of food packets (https://world.openfoodfacts.org).
 *
 * When someone scans a packet Crunchd doesn't know yet, this turns the
 * barcode into a best guess at the snack's name, maker and type, so the
 * "Add a snack" form comes up filled in, and so we can ask "is it one of
 * these?" about snacks already in Crunchd before anyone adds a duplicate.
 *
 * Open Food Facts asks apps to send a User-Agent naming themselves, and
 * limits product reads to 15 a minute per IP address. Answers are kept in KV
 * for a month (a day for "not found", since someone may add it), so a packet
 * that lots of people scan is only asked about once.
 */

import { CATEGORIES } from "../../shared/catalogue";

export interface BarcodeGuess {
  name: string;
  brand: string | null;
  category: string | null; // a Crunchd type id, or null if we can't tell
}

/** The bits of an Open Food Facts product we read. */
export interface OffProduct {
  product_name?: string;
  product_name_en?: string;
  generic_name_en?: string;
  brands?: string;
  categories_tags?: string[];
}

const FIELDS = "product_name,product_name_en,generic_name_en,brands,categories_tags";
const FOUND_TTL = 30 * 86400;
const MISSING_TTL = 86400;

/**
 * Ask Open Food Facts about a barcode (already normalised). Returns null when
 * it doesn't know the product, or when it can't be reached: scanning still
 * works then, the form is just empty.
 */
export async function lookupOpenFoodFacts(
  env: { CACHE: KVNamespace; APP_NAME: string; CANONICAL_HOST?: string },
  code: string,
  fetcher: typeof fetch = fetch,
): Promise<BarcodeGuess | null> {
  const key = `off:v1:${code}`;
  const cached = await env.CACHE.get(key, "json").catch(() => null);
  if (cached) return (cached as { guess: BarcodeGuess | null }).guess;

  let product: OffProduct | null = null;
  try {
    const res = await fetcher(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=${FIELDS}`, {
      headers: { "User-Agent": `${env.APP_NAME}/1.0 (https://${env.CANONICAL_HOST ?? "getcrunchd.com"})` },
      signal: AbortSignal.timeout(4000),
    });
    // 404 means "no such product"; anything else that isn't OK (busy, rate
    // limited) isn't an answer, so it isn't cached and the next scan asks again.
    if (res.status === 404) product = null;
    else if (!res.ok) return null;
    else {
      const body = (await res.json()) as { status?: number; product?: OffProduct };
      product = body.status === 1 && body.product ? body.product : null;
    }
  } catch {
    return null;
  }

  const guess = product ? guessFromProduct(product) : null;
  await env.CACHE.put(key, JSON.stringify({ guess }), { expirationTtl: guess ? FOUND_TTL : MISSING_TTL }).catch(() => {});
  return guess;
}

// Product names --------------------------------------------------------------

/**
 * Turn an Open Food Facts product into a name, maker and type that follow
 * Crunchd's naming rules: the maker on its own, the name without the maker
 * repeated, no pack sizes, Title Case, and "and" rather than "&".
 */
export function guessFromProduct(p: OffProduct): BarcodeGuess | null {
  const brand = cleanBrand(p.brands);
  const rawName = (p.product_name_en || p.product_name || p.generic_name_en || "").trim();
  const name = cleanName(rawName, brand);
  if (name.length < 2) return null;
  return { name: name.slice(0, 80), brand: brand?.slice(0, 60) ?? null, category: guessCategory(p.categories_tags ?? []) };
}

/** "Walkers,PepsiCo" → "Walkers": the first brand listed is the one on the pack. */
export function cleanBrand(brands: string | undefined): string | null {
  const first = brands?.split(",")[0]?.trim();
  if (!first) return null;
  return titleCase(first.replace(/&/g, " and "));
}

// Words that describe the pack rather than the snack.
const PACK_WORDS = /\b(multipack|multi pack|sharing bag|sharing pack|grab bag|share bag|snack pack|value pack|family pack|pack|bag)\b/gi;
// Sizes: "6 x 25g", "6x25 g", "150g", "1.5kg", "330ml", "x6".
const SIZES = /\b\d+\s*x\s*\d+(?:[.,]\d+)?\s*(?:g|kg|ml|l)\b|\b\d+(?:[.,]\d+)?\s*(?:g|kg|ml|l)\b|\bx\s*\d+\b|\b\d+\s*x\b/gi;

export function cleanName(raw: string, brand: string | null): string {
  let name = raw.replace(/&/g, " and ").replace(/[()[\]]/g, " ");
  name = name.replace(SIZES, " ").replace(PACK_WORDS, " ");
  // Drop the maker from the name, wherever it is ("Walkers Cheese and Onion"
  // becomes "Cheese and Onion"), but keep it if it's the whole name (Twiglets).
  if (brand) {
    const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\?'/g, "['’]?");
    const without = name.replace(new RegExp(`\\b${escaped}(?:['’]s)?\\b`, "gi"), " ");
    if (without.replace(/[^a-z]/gi, "").length >= 2) name = without;
  }
  name = name.replace(/\s*[-–—,:;/|]+\s*/g, " ").replace(/\s+/g, " ").trim();
  // "Cheese and Onion Crisps" is "Cheese and Onion" in Crunchd: the type is
  // shown next to the name anyway. Only when there's a name left over.
  const trimmed = name.replace(/\s+(crisps|chips|flavour crisps|flavoured crisps)$/i, "");
  if (trimmed.length >= 2) name = trimmed;
  return titleCase(name);
}

const SMALL = new Set(["and", "of", "with", "in", "on", "the", "a"]);

/** "CHEESE and onion" → "Cheese and Onion". Words after the first keep "and", "of" etc. small. */
export function titleCase(text: string): string {
  return text
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((word, i) => (i > 0 && SMALL.has(word) ? word : word.replace(/^(\p{L})/u, (ch) => ch.toUpperCase())))
    .join(" ");
}

// Snack types -----------------------------------------------------------------

/**
 * Which Crunchd type a product's Open Food Facts categories point to. The
 * categories are tags like "en:potato-crisps" or "en:milk-chocolate-bars";
 * each Crunchd type is matched by words in them. The order settles overlaps:
 * chocolate biscuits are biscuits, cheese crackers are crackers, and so on.
 */
const TYPE_WORDS: [string, string[]][] = [
  ["popcorn", ["popcorn", "popcorns"]],
  ["crackers", ["crackers", "cracker", "crispbreads", "oatcakes"]],
  ["crisps", ["crisps", "chips", "tortilla", "pretzels", "puffs", "extruded"]],
  ["biscuits", ["biscuits", "biscuit", "cookies", "shortbread", "wafers"]],
  ["chocolate", ["chocolate", "chocolates"]],
  ["nuts", ["nuts", "peanuts", "cashews", "almonds", "pistachios", "seeds"]],
  ["chews", ["candies", "confectioneries", "gummies", "sweets", "jellies", "chewing", "liquorice", "marshmallows"]],
  ["healthy", ["cereal-bars", "bars", "dried", "fruits", "rice-cakes", "protein", "seaweed"]],
  // Last resort for the salty-snack family that matched nothing above.
  ["crisps", ["salty"]],
];

export function guessCategory(tags: string[]): string | null {
  const words = new Set<string>();
  for (const tag of tags) {
    const bare = tag.replace(/^[a-z]{2}:/, "");
    words.add(bare);
    for (const w of bare.split("-")) words.add(w);
  }
  for (const [type, list] of TYPE_WORDS) {
    if (list.some((w) => words.has(w)) && CATEGORIES.some((c) => c.id === type)) return type;
  }
  return null;
}

// Matching our own snacks -------------------------------------------------------

export interface CatalogueSnack {
  id: string;
  name: string;
  brand: string | null;
}

// Words too common to say two snacks are the same.
const COMMON = new Set([
  "and", "the", "of", "with", "flavour", "flavoured", "flavor", "crisps", "chips", "snacks", "snack",
  "potato", "original", "classic", "bar", "bars", "bites", "mini", "minis",
]);

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !COMMON.has(w));

/**
 * Snacks already in Crunchd that might be the scanned packet, best first, so
 * the scanner can ask "is it one of these?" before anyone adds a duplicate.
 * A snack needs at least one name word in common (flavours like "prawn" or
 * "cocktail"); having the same maker counts too, but isn't enough on its own.
 */
export function likelyMatches(guess: BarcodeGuess, snacks: CatalogueSnack[], limit = 5): CatalogueSnack[] {
  const nameWords = new Set(words(guess.name));
  const brandWords = new Set(words(guess.brand ?? ""));
  if (nameWords.size === 0) return [];
  return snacks
    .map((s) => {
      const sName = words(s.name);
      const sBrand = new Set(words(s.brand ?? ""));
      // A word of ours that is the maker counts towards the maker, not the name.
      const nameHits = sName.filter((w) => nameWords.has(w) && !brandWords.has(w)).length;
      const sameMaker = brandWords.size > 0 && [...brandWords].some((w) => sBrand.has(w) || sName.includes(w));
      // Share of the snack's own name that matched, so "Cheese and Onion" beats
      // "Cheese and Onion Rings" for a packet of Cheese and Onion.
      const coverage = sName.length ? nameHits / sName.length : 0;
      return { s, nameHits, score: nameHits * 2 + (sameMaker ? 3 : 0) + coverage };
    })
    .filter((m) => m.nameHits > 0)
    .sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name))
    .slice(0, limit)
    .map((m) => m.s);
}
