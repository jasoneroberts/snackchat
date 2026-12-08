import type { Preferences } from "../../shared/types";

// A snack needs at least this many of your set preferences to compare against,
// otherwise one lucky slider could make it a "100% match".
export const MIN_OVERLAP = 2;

/**
 * Checks a taste body from the client for one snack type. `keys` are the
 * sliders that type is rated on; each is 1-5, or null for "don't mind".
 * Other keys are ignored. Returns null if anything is invalid.
 */
export function readPreferences(body: unknown, keys: string[]): Preferences | null {
  if (!body || typeof body !== "object") return null;
  const prefs: Preferences = {};
  for (const key of keys) {
    const v = (body as Record<string, unknown>)[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 5) return null;
    prefs[key] = v;
  }
  return prefs;
}

/**
 * How close a snack's average sliders are to your taste for its type, from 0 to 1.
 *
 * For each slider you've set and the snack has ratings for, the gap is
 * |yours - average|, which can be 0 to 4 on a 1-5 scale. The score is
 * 1 - (mean gap / 4): identical bars give 1, opposite ends give 0. Returns
 * null when there aren't enough sliders in common to say.
 */
export function matchScore(prefs: Preferences, averages: Record<string, number>): number | null {
  const set = Object.keys(prefs).filter((k) => prefs[k] != null);
  const shared = set.filter((k) => averages[k] != null);
  if (shared.length === 0 || shared.length < Math.min(MIN_OVERLAP, set.length)) return null;
  const gap = shared.reduce((sum, k) => sum + Math.abs(prefs[k]! - averages[k]), 0) / shared.length;
  return 1 - gap / 4;
}

export interface Candidate {
  id: string;
  prefs: Preferences; // your taste for this snack's type
  averages: Record<string, number>;
  rating: number; // weighted overall rating, used to break ties
}

/** Candidates that can be scored, best match first; equal matches go to the better-rated snack. */
export function rankMatches<T extends Candidate>(candidates: T[]): (T & { match: number })[] {
  return candidates
    .flatMap((c) => {
      const match = matchScore(c.prefs, c.averages);
      return match === null ? [] : [{ ...c, match }];
    })
    .sort((a, b) => b.match - a.match || b.rating - a.rating || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Taste learned from your own check-ins.
//
// Most people never set the taste sliders by hand, so Explore also works one
// out from what they've already rated. The idea: your taste for a snack type
// is "what the snacks you enjoyed were like". Each of your check-ins has the
// sliders you gave that snack (how salty, how crunchy...) and your overall
// stars. We average those sliders, counting each check-in by how much you
// liked it, so a 5-star favourite pulls your taste towards it much harder
// than a 3-star "it's fine", and anything 2.5 stars or under doesn't count.

/** One of your check-ins, as Explore needs it. */
export interface RatedCheckin {
  snackId: string;
  category: string;
  overall: number; // 0.25 to 5 stars
  attributes: Record<string, number>; // your sliders for it, 1-5
}

/** Stars at or under this don't shape your taste at all. */
export const LIKED_ABOVE = 2.5;
/** How many liked check-ins of a type (with sliders) before we'll guess your taste for it. */
export const MIN_LIKED = 2;

/** How much one check-in counts: 0 for 2.5 stars or under, then 0.5 at 3 stars up to 2.5 at 5 stars. */
export const likeWeight = (overall: number) => Math.max(0, overall - LIKED_ABOVE);

/**
 * Your taste per snack type, learned from your check-ins: { crisps: { salt: 4.2, ... } }.
 * Types with fewer than MIN_LIKED liked, slider-rated check-ins are left out,
 * because two data points are the least that says anything. Values keep one
 * decimal place; matchScore is happy with in-between values.
 */
export function learnTastes(checkins: RatedCheckin[]): Record<string, Preferences> {
  const byType = new Map<string, RatedCheckin[]>();
  for (const c of checkins) {
    if (likeWeight(c.overall) <= 0 || Object.keys(c.attributes).length === 0) continue;
    byType.set(c.category, [...(byType.get(c.category) ?? []), c]);
  }
  const tastes: Record<string, Preferences> = {};
  for (const [category, liked] of byType) {
    if (liked.length < MIN_LIKED) continue;
    const sum: Record<string, number> = {};
    const weight: Record<string, number> = {};
    for (const c of liked) {
      const w = likeWeight(c.overall);
      for (const [key, value] of Object.entries(c.attributes)) {
        sum[key] = (sum[key] ?? 0) + w * value;
        weight[key] = (weight[key] ?? 0) + w;
      }
    }
    tastes[category] = Object.fromEntries(Object.keys(sum).map((k) => [k, Math.round((sum[k] / weight[k]) * 10) / 10]));
  }
  return tastes;
}

/**
 * The taste Explore matches on for each type: the one you set by hand where
 * there is one (you told us, so that wins), otherwise the learned one.
 */
export function effectiveTastes(set: Record<string, Preferences>, learned: Record<string, Preferences>): Record<string, Preferences> {
  return { ...learned, ...set };
}

/** A snack you rated highly, with everyone's average sliders for it. */
export interface Favourite {
  id: string;
  name: string;
  category: string;
  averages: Record<string, number>;
}

/** Your favourites are snacks you gave at least this many stars. */
export const FAVOURITE_STARS = 4;
/** How alike two snacks' bars must be (0-1) for "Because you loved X". */
export const ALIKE = 0.8;

/**
 * "Because you loved X": of your favourites of the same type, the one whose
 * community bars look most like this snack's. Uses the same 0-1 score as
 * matching, with the favourite's bars standing in for your taste. Null when
 * nothing is alike enough, so we never give a made-up reason.
 */
export function closestFavourite(
  snack: { category: string; averages: Record<string, number> },
  favourites: Favourite[],
): { id: string; name: string } | null {
  let best: { id: string; name: string; score: number } | null = null;
  for (const f of favourites) {
    if (f.category !== snack.category) continue;
    const score = matchScore(f.averages, snack.averages);
    if (score !== null && score >= ALIKE && (!best || score > best.score)) best = { id: f.id, name: f.name, score };
  }
  return best && { id: best.id, name: best.name };
}
