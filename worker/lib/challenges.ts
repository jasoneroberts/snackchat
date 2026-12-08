// Monthly challenges (the list and rotation are in shared/challenges.ts).
//
// Like badges, nothing is counted as it happens. Whenever it matters (after a
// check-in, or when the feed card or a profile is opened) we work out this
// month's numbers from the check-ins already in the database, and write a
// Chieve to user_badges for every challenge that has reached its goal.

import { weekNumber, type BadgeState } from "../../shared/achievements";
import { REVIEW_BONUS_CHARS } from "../../shared/catalogue";
import {
  CHALLENGE_PREFIX,
  challengeBadge,
  challengeBadgeId,
  challengesFor,
  monthBounds,
  monthIndexOf,
  monthKey,
  monthLabel,
  parseChallengeBadgeId,
  type ChallengeDef,
  type ChallengesPage,
} from "../../shared/challenges";
import type { Env } from "../env";
import { awardStatements } from "./achievements";
import { pushToUser } from "./notify";

/** The date on a UK clock, such as "2026-12-08", so "different days" means UK days. */
const ukDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });

/** How far someone has got with each of a month's challenges. */
export async function monthProgress(db: D1Database, userId: string, month: number, defs: ChallengeDef[]): Promise<number[]> {
  const { start, end } = monthBounds(month);
  // Only check-ins that count (scored = 1), as for badges and the boards.
  const [firsts, inMonth] = await Promise.all([
    // Snacks whose first ever check-in falls in this month: the "never had before" ones.
    db
      .prepare(
        `SELECT s.category_id AS category, MIN(c.created_at) AS first
           FROM checkins c JOIN snacks s ON s.id = c.snack_id
          WHERE c.user_id = ?1 AND c.scored = 1
          GROUP BY c.snack_id
         HAVING first >= ?2 AND first < ?3`,
      )
      .bind(userId, start, end)
      .all<{ category: string; first: number }>(),
    db
      .prepare(
        `SELECT s.category_id AS category, c.created_at AS at, LENGTH(TRIM(COALESCE(c.review, ''))) AS reviewLength
           FROM checkins c JOIN snacks s ON s.id = c.snack_id
          WHERE c.user_id = ?1 AND c.scored = 1 AND c.created_at >= ?2 AND c.created_at < ?3`,
      )
      .bind(userId, start, end)
      .all<{ category: string; at: number; reviewLength: number }>(),
  ]);
  const rows = inMonth.results;

  const count = (def: ChallengeDef): number => {
    switch (def.metric) {
      case "new_in_type":
        return firsts.results.filter((r) => r.category === def.category).length;
      case "new_snacks":
        return firsts.results.length;
      case "types":
        return new Set(rows.map((r) => r.category)).size;
      case "reviews":
        return rows.filter((r) => r.reviewLength >= REVIEW_BONUS_CHARS).length;
      case "weeks":
        return new Set(rows.map((r) => weekNumber(r.at))).size;
      case "days":
        return new Set(rows.map((r) => ukDay.format(new Date(r.at * 1000)))).size;
      case "checkins":
        return rows.length;
    }
  };
  return defs.map((d) => Math.min(count(d), d.goal));
}

/**
 * This month's challenges for someone, handing out any Chieves they've just
 * reached. `newly` lists those, so the check-in screen can say "New chieve!".
 */
export async function checkChallenges(
  db: D1Database,
  userId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ page: ChallengesPage; newly: BadgeState[] }> {
  const month = monthIndexOf(nowSeconds);
  const defs = challengesFor(month);
  const [progress, held] = await Promise.all([
    monthProgress(db, userId, month, defs),
    db
      .prepare("SELECT badge_id, earned_at FROM user_badges WHERE user_id = ? AND badge_id LIKE ?")
      .bind(userId, `${CHALLENGE_PREFIX}${monthKey(month)}:%`)
      .all<{ badge_id: string; earned_at: number }>(),
  ]);
  const earned = new Map(held.results.map((r) => [r.badge_id, r.earned_at]));

  const reached = defs.filter((d, i) => progress[i] >= d.goal && !earned.has(challengeBadgeId(month, d)));
  const newly = reached.map((d) => challengeBadge(month, d, nowSeconds));
  if (newly.length) {
    await db.batch(awardStatements(db, userId, newly, nowSeconds));
    for (const b of newly) earned.set(b.id, nowSeconds);
  }

  return {
    page: {
      month: monthKey(month),
      label: monthLabel(month, "long"),
      endsAt: monthBounds(month).end,
      challenges: defs.map((d, i) => ({
        id: d.id,
        name: d.name,
        emoji: d.emoji,
        description: d.description,
        goal: d.goal,
        progress: progress[i],
        doneAt: earned.get(challengeBadgeId(month, d)) ?? null,
      })),
    },
    newly,
  };
}

/** Every challenge Chieve someone has won, newest first, for their profile. */
export async function challengeWins(db: D1Database, userId: string): Promise<BadgeState[]> {
  const { results } = await db
    .prepare("SELECT badge_id, earned_at FROM user_badges WHERE user_id = ? AND badge_id LIKE ? ORDER BY earned_at DESC")
    .bind(userId, `${CHALLENGE_PREFIX}%`)
    .all<{ badge_id: string; earned_at: number }>();
  return results.flatMap((r) => {
    const parsed = parseChallengeBadgeId(r.badge_id);
    return parsed ? [challengeBadge(parsed.month, parsed.def, r.earned_at)] : [];
  });
}

// New month push -------------------------------------------------------------------

/** The push on the 1st, in the person's voice. */
export function newMonthMessage(voice: string | null, month: number): { title: string; body: string } {
  const names = challengesFor(month).map((d) => `${d.emoji} ${d.name}`).join(", ");
  if (voice === "lad") return { title: `${monthLabel(month, "long")}'s challenges are in`, body: `${names}. Three chieves up for grabs. Get on it.` };
  return { title: `New challenges for ${monthLabel(month, "long")}`, body: `${names}. Finish one to earn its badge.` };
}

/**
 * The 1st of the month (the 18:00 UTC cron): one push about the new
 * challenges to everyone with check-in reminders on and a phone signed up,
 * as for reminders. Skips anyone in `skip` (already pushed this run).
 * Returns who was pushed, so the ordinary reminder can skip them too.
 */
export async function sendNewMonthPushes(env: Env, origin: string, nowSeconds: number, skip: Set<string>): Promise<Set<string>> {
  const month = monthIndexOf(nowSeconds);
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.voice FROM users u
      WHERE u.reminders = 1 AND u.id NOT LIKE 'demo-%'
        AND EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = u.id)`,
  ).all<{ id: string; voice: string | null }>();
  const pushed = new Set<string>();
  for (const u of results) {
    if (skip.has(u.id)) continue;
    await pushToUser(env, origin, u.id, { kind: "challenge", url: "/", ...newMonthMessage(u.voice, month) });
    pushed.add(u.id);
  }
  return pushed;
}
