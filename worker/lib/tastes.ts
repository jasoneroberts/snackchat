import type { Preferences } from "../../shared/types";
import { effectiveTastes, FAVOURITE_STARS, type Favourite, learnTastes, type RatedCheckin } from "./explore";

// Reading someone's taste from the database. The maths is in lib/explore.ts
// (plain functions, so the tests can run it without a database).

export interface Tastes {
  set: Record<string, Preferences>; // set by hand on Explore
  learned: Record<string, Preferences>; // worked out from their check-ins
  effective: Record<string, Preferences>; // what matching uses: set wins, learned fills the gaps
  /** Snacks they rated FAVOURITE_STARS or more, best rating per snack (bars filled in by the caller). */
  favourites: { id: string; name: string; category: string }[];
}

/** Someone's taste for each snack type they've set one for by hand: { crisps: { salt: 4, ... } }. */
async function getSetTastes(db: D1Database, userId: string): Promise<Record<string, Preferences>> {
  const { results } = await db
    .prepare("SELECT category_id AS category, attribute, value FROM taste_by_type WHERE user_id = ?")
    .bind(userId)
    .all<{ category: string; attribute: string; value: number }>();
  const tastes: Record<string, Preferences> = {};
  for (const r of results) (tastes[r.category] ??= {})[r.attribute] = r.value;
  return tastes;
}

/**
 * Every check-in they've made, with their sliders, one row each. All of them
 * count, scored or not: an admin's early test check-ins were still real
 * opinions about real snacks.
 */
async function getRatedCheckins(db: D1Database, userId: string): Promise<(RatedCheckin & { name: string })[]> {
  const { results } = await db
    .prepare(
      `SELECT c.snack_id AS snackId, s.name, s.category_id AS category, c.overall,
              (SELECT json_group_object(attribute, value) FROM checkin_attributes WHERE checkin_id = c.id) AS attrs
         FROM checkins c JOIN snacks s ON s.id = c.snack_id
        WHERE c.user_id = ?`,
    )
    .bind(userId)
    .all<{ snackId: string; name: string; category: string; overall: number; attrs: string | null }>();
  return results.map((r) => ({ ...r, attributes: JSON.parse(r.attrs || "{}") as Record<string, number> }));
}

export async function getTastes(db: D1Database, userId: string): Promise<Tastes> {
  const [set, checkins] = await Promise.all([getSetTastes(db, userId), getRatedCheckins(db, userId)]);
  const learned = learnTastes(checkins);
  // Best rating per snack, so a snack checked in twice counts once.
  const best = new Map<string, RatedCheckin & { name: string }>();
  for (const c of checkins) if (c.overall > (best.get(c.snackId)?.overall ?? 0)) best.set(c.snackId, c);
  const favourites = [...best.values()]
    .filter((c) => c.overall >= FAVOURITE_STARS)
    .map((c) => ({ id: c.snackId, name: c.name, category: c.category }));
  return { set, learned, effective: effectiveTastes(set, learned), favourites };
}

/** Everyone's average for each slider, per snack: Map(snackId → { salt: 3.4, ... }). */
export async function allSnackAverages(db: D1Database): Promise<Map<string, Record<string, number>>> {
  const { results } = await db
    .prepare(
      `SELECT c.snack_id AS snackId, a.attribute, AVG(a.value) AS avg
         FROM checkin_attributes a JOIN checkins c ON c.id = a.checkin_id
        WHERE c.scored = 1
        GROUP BY c.snack_id, a.attribute`,
    )
    .all<{ snackId: string; attribute: string; avg: number }>();
  const bySnack = new Map<string, Record<string, number>>();
  for (const a of results) {
    const m = bySnack.get(a.snackId) ?? {};
    m[a.attribute] = a.avg;
    bySnack.set(a.snackId, m);
  }
  return bySnack;
}

/** Favourites with their community bars, ready for closestFavourite(). */
export function withAverages(favourites: Tastes["favourites"], bySnack: Map<string, Record<string, number>>): Favourite[] {
  return favourites.map((f) => ({ ...f, averages: bySnack.get(f.id) ?? {} }));
}
