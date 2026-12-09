import { Hono } from "hono";
import { attributesFor, getCategory } from "../../shared/catalogue";
import { filterTypes } from "../../shared/typeFilters";
import { dietSql, readDiets } from "../../shared/diet";
import type { ExplorePage, SavedSnack, SnackSummary, SquadPick, Suggestion, WantToTryPage } from "../../shared/types";
import type { AppContext } from "../env";
import { rankingAverage, weightedRating } from "../lib/boards";
import { currentUser } from "../lib/currentUser";
import { blockedEitherWay } from "../lib/blocks";
import { closestFavourite, rankMatches, readPreferences } from "../lib/explore";
import { allSnackAverages, getTastes, type Tastes, withAverages } from "../lib/tastes";
import { LATEST_PHOTO } from "../lib/photoSql";

export const explore = new Hono<AppContext>();

const now = () => Math.floor(Date.now() / 1000);
const SUGGESTIONS = 20;
/** The most "You'd probably like…" snacks the feed card asks for. */
const MAX_PICKS = 5;

/**
 * The best-matching snacks you haven't tried, saved or ignored, matched on
 * your taste for each snack's own type (set by hand, or learned from your
 * check-ins). Types with neither aren't suggested.
 */
async function suggest(
  db: D1Database,
  userId: string,
  tastes: Tastes,
  opts: { types: string[] | null; diets: ReturnType<typeof readDiets>; limit: number },
): Promise<Suggestion[]> {
  if (!Object.keys(tastes.effective).length) return [];
  const [snacks, bySnack] = await Promise.all([
    // Approved snacks with at least one check-in, leaving out ones you've
    // already checked in, saved or discarded.
    db
      .prepare(
        `SELECT s.id, s.name, s.brand, s.category_id AS category, s.status,
                AVG(c.overall) AS avg, COUNT(*) AS count, (${LATEST_PHOTO}) AS photoId
           FROM checkins c JOIN snacks s ON s.id = c.snack_id
          WHERE s.status = 'approved' AND c.scored = 1
            AND s.id NOT IN (SELECT snack_id FROM checkins WHERE user_id = ?1)
            AND s.id NOT IN (SELECT snack_id FROM explore_choices WHERE user_id = ?1)
            AND (?2 IS NULL OR s.category_id IN (SELECT value FROM json_each(?2)))${dietSql(opts.diets)}
          GROUP BY s.id`,
      )
      .bind(userId, opts.types && JSON.stringify(opts.types))
      .all<SnackSummary & { avg: number; count: number }>(),
    allSnackAverages(db),
  ]);

  const total = snacks.results.reduce((n, s) => n + s.count, 0);
  const mean = total ? snacks.results.reduce((sum, s) => sum + s.avg * s.count, 0) / total : 0;
  const favourites = withAverages(tastes.favourites, bySnack);
  const ranked = rankMatches(
    snacks.results
      .filter((s) => tastes.effective[s.category])
      .map((s) => ({ ...s, prefs: tastes.effective[s.category], averages: bySnack.get(s.id) ?? {}, rating: weightedRating(s.avg, s.count, mean) })),
  );
  return ranked.slice(0, opts.limit).map((s) => ({
    snack: { id: s.id, name: s.name, brand: s.brand, category: s.category, status: s.status, photoId: s.photoId },
    match: s.match,
    // Shown with the stand-in 2.5 for a lone rating, as on the Table.
    avg: rankingAverage(s.avg, s.count).avg,
    count: s.count,
    averages: s.averages,
    because: closestFavourite(s, favourites),
    learned: !tastes.set[s.category],
  }));
}

// Your taste for each type (set and learned), the best-matching snacks you
// haven't tried, and your saved and rejected lists.
// ?category=crisps narrows the suggestions to one snack type (or "rest").
explore.get("/", async (c) => {
  const user = currentUser(c);
  const db = c.env.DB;
  const types = filterTypes(c.req.query("category"));
  const diets = readDiets(c.req.query("diet"));
  const tastes = await getTastes(db, user.id);

  const [suggestions, saved, discarded] = await Promise.all([
    suggest(db, user.id, tastes, { types, diets, limit: SUGGESTIONS }),
    savedSnacks(db, user.id),
    // Snacks you said no to, so you can change your mind.
    db
      .prepare(
        `SELECT s.id, s.name, s.brand, s.category_id AS category, s.status, (${LATEST_PHOTO}) AS photoId
           FROM explore_choices e JOIN snacks s ON s.id = e.snack_id
          WHERE e.user_id = ? AND e.choice = 'discarded'
          ORDER BY e.created_at DESC`,
      )
      .bind(user.id)
      .all<SnackSummary>(),
  ]);

  return c.json({ tastes: tastes.set, learned: tastes.learned, suggestions, saved, discarded: discarded.results } satisfies ExplorePage);
});

// "You'd probably like…" for the feed card: the top few across every type.
explore.get("/picks", async (c) => {
  const user = currentUser(c);
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 3, 1), MAX_PICKS);
  const tastes = await getTastes(c.env.DB, user.id);
  const suggestions = await suggest(c.env.DB, user.id, tastes, { types: null, diets: [], limit });
  return c.json({ suggestions });
});

/**
 * Your Want to try list: saved snacks you haven't checked in yet (once you
 * have, they drop off), newest first, with whose check-in you saved each from.
 */
async function savedSnacks(db: D1Database, userId: string): Promise<SavedSnack[]> {
  const { results } = await db
    .prepare(
      `SELECT s.id, s.name, s.brand, s.category_id AS category, s.status, (${LATEST_PHOTO}) AS photoId,
              (SELECT fu.username FROM checkins fc JOIN users fu ON fu.id = fc.user_id WHERE fc.id = e.from_checkin_id) AS "from"
         FROM explore_choices e JOIN snacks s ON s.id = e.snack_id
        WHERE e.user_id = ?1 AND e.choice = 'saved'
          AND s.id NOT IN (SELECT snack_id FROM checkins WHERE user_id = ?1)
        ORDER BY e.created_at DESC`,
    )
    .bind(userId)
    .all<SavedSnack>();
  return results;
}

/** Squad mates have to rate a snack at least this well for "Your squads loved these". */
const SQUAD_PICK_STARS = 4;
const SQUAD_PICKS = 12;

/**
 * Snacks people in your squads rated SQUAD_PICK_STARS or more that you
 * haven't had, saved or ignored. Each person counts once per snack, with their
 * best rating. Private profiles and anyone either side of a block are left
 * out, as in the feed. Snacks more of your mates loved come first.
 */
async function squadPicks(db: D1Database, userId: string): Promise<SquadPick[]> {
  const { results } = await db
    .prepare(
      `SELECT s.id, s.name, s.brand, s.category_id AS category, s.status, (${LATEST_PHOTO}) AS photoId,
              json_group_array(json_object('username', u.username, 'overall', r.overall)) AS raters,
              COUNT(*) AS people, AVG(r.overall) AS avg
         FROM (SELECT user_id, snack_id, MAX(overall) AS overall FROM checkins GROUP BY user_id, snack_id) r
         JOIN users u ON u.id = r.user_id
         JOIN snacks s ON s.id = r.snack_id
        WHERE r.overall >= ?2
          AND r.user_id IN (SELECT mate.user_id FROM group_members me JOIN group_members mate ON mate.group_id = me.group_id
                             WHERE me.user_id = ?1 AND mate.user_id != ?1)
          AND u.is_private = 0
          AND NOT ${blockedEitherWay("?1", "r.user_id")}
          AND s.status = 'approved'
          AND s.id NOT IN (SELECT snack_id FROM checkins WHERE user_id = ?1)
          AND s.id NOT IN (SELECT snack_id FROM explore_choices WHERE user_id = ?1)
        GROUP BY s.id
        ORDER BY people DESC, avg DESC, s.name
        LIMIT ?3`,
    )
    .bind(userId, SQUAD_PICK_STARS, SQUAD_PICKS)
    .all<SnackSummary & { raters: string }>();
  return results.map(({ raters, ...s }) => ({
    snack: { id: s.id, name: s.name, brand: s.brand, category: s.category, status: s.status, photoId: s.photoId },
    raters: (JSON.parse(raters) as SquadPick["raters"]).sort((a, b) => b.overall - a.overall || a.username.localeCompare(b.username)),
  }));
}

// The Want to try page: your list, and what your squads loved that you haven't had.
explore.get("/want-to-try", async (c) => {
  const user = currentUser(c);
  const [saved, picks] = await Promise.all([savedSnacks(c.env.DB, user.id), squadPicks(c.env.DB, user.id)]);
  return c.json({ saved, squadPicks: picks } satisfies WantToTryPage);
});

// Set your taste for one snack type (replaces what was there): PUT /taste/crisps
// with { salt: 4, crunch: 5, spice: null, ... }. Only that type's sliders count.
explore.put("/taste/:category", async (c) => {
  const user = currentUser(c);
  const category = getCategory(c.req.param("category"));
  if (!category) return c.json({ error: "Pick a snack type." }, 400);
  const prefs = readPreferences(await c.req.json().catch(() => null), attributesFor(category.id).map((a) => a.key));
  if (!prefs) return c.json({ error: "Each preference must be 1 to 5, or left blank." }, 400);
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM taste_by_type WHERE user_id = ? AND category_id = ?").bind(user.id, category.id),
    ...Object.entries(prefs).map(([attribute, value]) =>
      db
        .prepare("INSERT INTO taste_by_type (user_id, category_id, attribute, value) VALUES (?, ?, ?, ?)")
        .bind(user.id, category.id, attribute, value!),
    ),
  ]);
  return c.json({ taste: prefs });
});

// Save a suggestion to try later, or discard it so it isn't suggested again.
explore.post("/:snackId", async (c) => {
  const user = currentUser(c);
  const body = await c.req.json<{ choice?: string }>().catch(() => ({ choice: undefined }));
  if (body.choice !== "saved" && body.choice !== "discarded") return c.json({ error: "Choose saved or discarded." }, 400);
  const snack = await c.env.DB.prepare("SELECT id FROM snacks WHERE id = ? AND status = 'approved'")
    .bind(c.req.param("snackId"))
    .first();
  if (!snack) return c.json({ error: "Snack not found." }, 404);
  await c.env.DB.prepare(
    `INSERT INTO explore_choices (user_id, snack_id, choice, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, snack_id) DO UPDATE SET choice = excluded.choice, created_at = excluded.created_at`,
  )
    .bind(user.id, c.req.param("snackId"), body.choice, now())
    .run();
  return c.json({ ok: true });
});

// Undo a save or discard: the snack can be suggested again.
explore.delete("/:snackId", async (c) => {
  const user = currentUser(c);
  await c.env.DB.prepare("DELETE FROM explore_choices WHERE user_id = ? AND snack_id = ?")
    .bind(user.id, c.req.param("snackId"))
    .run();
  return c.json({ ok: true });
});
