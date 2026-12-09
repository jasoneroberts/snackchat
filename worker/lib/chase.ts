// The Sunday evening "chase" push: "You're 2 check-ins behind Dave in Pub
// Lads this week". It goes out at the same time as the other evening pushes
// (the 18:00 UTC cron, lib/reminders.ts), on Sundays only, because that's
// the last evening before the weekly tables close at midnight.
//
// For each person we look for the closest race they're in this week:
//
//   1. Their squads first, since a squad mate is someone they know. Each
//      squad is scored its own way (points, check-ins or different snacks)
//      over this week, Monday to now, as for the squad crown.
//   2. If none of their squads has a race, the global people board ("This
//      week", by points), among people with public profiles.
//
// "A race" means someone directly above them (chase), level with them, or,
// if they're top, someone just below (defend). Behind beats level beats
// defend, and among the same kind the smallest gap wins, measured in rough
// check-ins so 20 points and 2 check-ins compare fairly.
//
// Nothing is stored: everything is worked out from the week's check-ins at
// send time, and nobody is named to someone they've blocked (or who has
// blocked them). It rides on the "Remind me to check in" switch.

import type { ScoringMode } from "../../shared/types";
import { POINTS } from "../../shared/catalogue";
import type { Env } from "../env";
import { periodStart } from "./groups";
import { invitePointsSql } from "./referrals";
import { squadScores, type ScoreRow } from "./squadScores";
import { pushToUser } from "./notify";

export type RaceKind = "behind" | "level" | "ahead";

export interface Race {
  kind: RaceKind;
  /** The other person's username. */
  rival: string;
  /** How far apart, in the board's own units (always 0 or more). */
  gap: number;
  mode: ScoringMode;
  /** The squad's name, or null for the global board. */
  squad: string | null;
}

interface Row {
  userId: string;
  username: string;
  value: number;
  lastAt: number | null;
}

/**
 * Sort a board top to bottom the way the tables do: highest first, and on a
 * tie whoever got there first (earliest last check-in), then by name.
 */
function order<T extends Row>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) => b.value - a.value || (a.lastAt ?? Infinity) - (b.lastAt ?? Infinity) || a.username.localeCompare(b.username),
  );
}

/**
 * The race one person is in on one board, or null if there's nothing worth
 * saying (nobody has scored, or they're alone on it). `skip` holds people
 * who mustn't be named to them (blocks).
 */
export function raceOn(rows: Row[], userId: string, mode: ScoringMode, squad: string | null, skip: Set<string> = new Set()): Race | null {
  const me = rows.find((r) => r.userId === userId);
  if (!me) return null;
  const others = rows.filter((r) => r.userId !== userId && !skip.has(r.userId));
  if (!others.length) return null;
  const board = order([me, ...others]);
  const at = board.indexOf(me);

  if (at > 0) {
    const above = board[at - 1];
    if (above.value <= 0) return null; // everyone's on 0: no race yet
    const gap = above.value - me.value;
    return { kind: gap === 0 ? "level" : "behind", rival: above.username, gap, mode, squad };
  }
  // Top of the board: only worth a push if they've actually scored.
  if (me.value <= 0) return null;
  const below = board[1];
  if (below.value === me.value) return { kind: "level", rival: below.username, gap: 0, mode, squad };
  if (below.value <= 0) return null; // nobody else is in it yet
  return { kind: "ahead", rival: below.username, gap: me.value - below.value, mode, squad };
}

/** Roughly how many check-ins a gap is: a new snack is worth POINTS.newSnack. */
const inCheckins = (r: Race) => (r.mode === "points" ? r.gap / POINTS.newSnack : r.gap);
const KIND_ORDER: Record<RaceKind, number> = { behind: 0, level: 1, ahead: 2 };

/** The race to tell someone about: behind first, then level, then ahead; closest first. Squads before the global board. */
export function pickRace(squadRaces: Race[], globalRace: Race | null): Race | null {
  const best = [...squadRaces].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || inCheckins(a) - inCheckins(b))[0];
  return best ?? globalRace;
}

const UNITS: Record<ScoringMode, [one: string, many: string]> = {
  points: ["point", "points"],
  checkins: ["check-in", "check-ins"],
  unique: ["different snack", "different snacks"],
};
const amount = (n: number, mode: ScoringMode) => `${n} ${UNITS[mode][n === 1 ? 0 : 1]}`;

/** The push text, in the person's voice. */
export function chaseMessage(voice: string | null, race: Race): { title: string; body: string } {
  const lad = voice === "lad";
  const where = race.squad ?? (lad ? "the Table" : "this week's board");
  const gap = amount(race.gap, race.mode);
  const who = race.rival;

  if (lad) {
    if (race.kind === "behind") return { title: `${who}'s got you by ${gap}`, body: `In ${where} this week. Tables close at midnight. Get a snack logged and reel them in.` };
    if (race.kind === "level") return { title: `Neck and neck with ${who}`, body: `Level in ${where} this week. One more log before midnight and you're clear.` };
    return { title: `${who}'s ${gap} behind you`, body: `Top of ${where} this week, but it's close. Log one more before midnight and make it safe.` };
  }
  if (race.kind === "behind") return { title: `${gap} behind ${who}`, body: `That's in ${where} this week. It closes at midnight, so there's still time to catch up.` };
  if (race.kind === "level") return { title: `Level with ${who}`, body: `You're tied in ${where} this week. One more check-in before midnight puts you ahead.` };
  return { title: `You're top, ${who} is ${gap} behind`, body: `That's ${where} this week. One more check-in before midnight keeps you there.` };
}

interface Person {
  id: string;
  voice: string | null;
}

/**
 * Sunday evening: send each person with reminders on and a phone signed up
 * the closest race they're in this week. `skip` is anyone already sent a
 * push in this run (a streak nudge), who don't get a second. Returns who was
 * sent one, so the "you've gone quiet" reminder can skip them too.
 */
export async function sendChasePushes(
  env: Env,
  origin: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  skip: Set<string> = new Set(),
): Promise<Set<string>> {
  const db = env.DB;
  const since = periodStart("weekly", nowSeconds);

  const { results: people } = await db
    .prepare(
      `SELECT u.id, u.voice FROM users u
        WHERE u.reminders = 1 AND u.id NOT LIKE 'demo-%'
          AND EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = u.id)`,
    )
    .all<Person>();
  const sent = new Set<string>();
  const todo = people.filter((p) => !skip.has(p.id));
  if (!todo.length) return sent;

  // Everything below is loaded once and shared by everyone.
  const [{ results: blocks }, { results: memberships }, { results: global }] = await Promise.all([
    db.prepare("SELECT blocker_id AS a, blocked_id AS b FROM blocks").all<{ a: string; b: string }>(),
    db
      .prepare(
        `SELECT m.user_id AS userId, g.id, g.name, g.scoring_mode, g.categories
           FROM group_members m JOIN groups g ON g.id = m.group_id`,
      )
      .all<{ userId: string; id: string; name: string; scoring_mode: ScoringMode; categories: string | null }>(),
    // The global people board for this week, by points, as worker/routes/boards.ts
    // works it out: everyone who's checked in something this week.
    db
      .prepare(
        `SELECT userId, username, points AS value, lastAt, private FROM (
           SELECT u.id AS userId, u.username, u.is_private AS private,
                  (SELECT COALESCE(SUM(pl.points), 0) FROM points_ledger pl JOIN checkins c ON c.id = pl.checkin_id
                    WHERE pl.user_id = u.id AND pl.created_at >= ?1 AND c.scored = 1)${invitePointsSql("u.id", "?1")} AS points,
                  (SELECT MAX(c.created_at) FROM checkins c WHERE c.user_id = u.id AND c.created_at >= ?1 AND c.scored = 1) AS lastAt
             FROM users u WHERE u.id NOT LIKE 'demo-%')
          WHERE lastAt IS NOT NULL`,
      )
      .bind(since)
      .all<Row & { private: number }>(),
  ]);

  const blockedFor = (id: string) => new Set(blocks.flatMap((b) => (b.a === id ? [b.b] : b.b === id ? [b.a] : [])));

  // Each squad's table for this week, worked out once however many members it has.
  const squads = new Map<string, { name: string; mode: ScoringMode; rows: ScoreRow[] }>();
  const mySquads = new Map<string, string[]>();
  for (const m of memberships) {
    mySquads.set(m.userId, [...(mySquads.get(m.userId) ?? []), m.id]);
    if (!squads.has(m.id)) squads.set(m.id, { name: m.name, mode: m.scoring_mode, rows: [] });
  }
  const wanted = new Set(todo.flatMap((p) => mySquads.get(p.id) ?? []));
  await Promise.all(
    [...wanted].map(async (id) => {
      const g = memberships.find((m) => m.id === id)!;
      squads.get(id)!.rows = await squadScores(db, g, since, null);
    }),
  );

  for (const p of todo) {
    const blocked = blockedFor(p.id);
    const squadRaces = (mySquads.get(p.id) ?? []).flatMap((id) => {
      const s = squads.get(id)!;
      const race = raceOn(s.rows, p.id, s.mode, s.name, blocked);
      return race ? [race] : [];
    });
    // You see yourself on the global board even with a private profile, as
    // on the Table, but only public profiles are ever named to you.
    const mine: Row = global.find((r) => r.userId === p.id) ?? { userId: p.id, username: "", value: 0, lastAt: null };
    const rivals = global.filter((r) => r.userId !== p.id && r.private === 0);
    const globalRace = raceOn([mine, ...rivals], p.id, "points", null, blocked);
    const race = pickRace(squadRaces, globalRace);
    if (!race) continue;
    await pushToUser(env, origin, p.id, { kind: "chase", url: "/checkin", ...chaseMessage(p.voice, race) });
    sent.add(p.id);
  }
  return sent;
}
