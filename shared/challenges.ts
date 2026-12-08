// Monthly challenges: the parts the app and the server both need.
//
// Every calendar month (UTC, like the monthly boards) has three challenges,
// picked by a fixed rotation so nothing has to be stored or set up:
//
//   1. Snack of the month: try a few snacks of one type you've never had.
//   2. Explore: try new things (new snacks, different types, or reviews).
//   3. Habit: keep coming back (different weeks, different days, or check-ins).
//
// Finishing one earns a Chieve for that month, such as "Choc Hunter · Dec 2026",
// kept in user_badges as `challenge:2026-12:choc`. The server works out
// progress from check-ins (worker/lib/challenges.ts), so it can't drift.

import type { BadgeState } from "./achievements";

/** What a challenge counts, always within the month. */
export type ChallengeMetric =
  | "new_in_type" // snacks of `category` checked in for the first time ever this month
  | "new_snacks" // any snacks checked in for the first time ever this month
  | "types" // different snack types checked in this month
  | "reviews" // reviews long enough to earn the review bonus
  | "weeks" // different Monday-to-Sunday weeks with a check-in
  | "days" // different days (UK clock) with a check-in
  | "checkins"; // check-ins

export interface ChallengeDef {
  /** Short and stable: part of the Chieve's id, so never rename one. */
  id: string;
  name: string;
  emoji: string;
  /** Said plainly, without "this month" (the app adds the month). */
  description: string;
  metric: ChallengeMetric;
  goal: number;
  /** For new_in_type. */
  category?: string;
}

// Slot 1: one snack type a month. Goals are set from how many approved snacks
// each type has (crisps has 90+, popcorn 2), and people can add new ones.
// The order starts with December 2026 (chocolate for Christmas, healthy for
// January) and then repeats every 8 months.
export const TYPE_CHALLENGES: ChallengeDef[] = [
  { id: "choc", name: "Choc Hunter", emoji: "🍫", description: "Try 3 chocolates you've never had before.", metric: "new_in_type", category: "chocolate", goal: 3 },
  { id: "healthy", name: "Good Intentions", emoji: "🥕", description: "Try 2 healthy snacks you've never had before.", metric: "new_in_type", category: "healthy", goal: 2 },
  { id: "chews", name: "Pick 'n' Mix", emoji: "🍬", description: "Try 2 sweets you've never had before.", metric: "new_in_type", category: "chews", goal: 2 },
  { id: "crackers", name: "Cracking On", emoji: "🥨", description: "Try 3 crackers you've never had before.", metric: "new_in_type", category: "crackers", goal: 3 },
  { id: "popcorn", name: "Movie Night", emoji: "🍿", description: "Try 2 popcorns you've never had before.", metric: "new_in_type", category: "popcorn", goal: 2 },
  { id: "crisps", name: "Crisp Crawl", emoji: "🗺️", description: "Try 5 crisps you've never had before.", metric: "new_in_type", category: "crisps", goal: 5 },
  { id: "nuts", name: "Going Nuts", emoji: "🥜", description: "Try 2 nuts or seeds you've never had before.", metric: "new_in_type", category: "nuts", goal: 2 },
  { id: "biscuits", name: "Dunk Tank", emoji: "🍪", description: "Try 2 biscuits you've never had before.", metric: "new_in_type", category: "biscuits", goal: 2 },
];

// Slot 2: trying new things.
export const EXPLORE_CHALLENGES: ChallengeDef[] = [
  { id: "fresh", name: "Fresh Faces", emoji: "🆕", description: "Try 5 snacks you've never had before.", metric: "new_snacks", goal: 5 },
  { id: "mix", name: "Mix It Up", emoji: "🎲", description: "Check in snacks from 3 different snack types.", metric: "types", goal: 3 },
  { id: "critic", name: "Say Something", emoji: "✍️", description: "Write 2 proper reviews (50 characters or more).", metric: "reviews", goal: 2 },
];

// Slot 3: coming back.
export const HABIT_CHALLENGES: ChallengeDef[] = [
  { id: "weekly", name: "Every Week", emoji: "🔁", description: "Check in during 3 different weeks.", metric: "weeks", goal: 3 },
  { id: "days", name: "Five Day Feast", emoji: "🗓️", description: "Check in on 5 different days.", metric: "days", goal: 5 },
  { id: "stack", name: "Snack Stack", emoji: "🥞", description: "Log 8 check-ins.", metric: "checkins", goal: 8 },
];

/** Every month has one challenge from each list. */
export const CHALLENGES_PER_MONTH = 3;

const ALL = [...TYPE_CHALLENGES, ...EXPLORE_CHALLENGES, ...HABIT_CHALLENGES];

// Months ----------------------------------------------------------------------

/** Months counted from January of year 0, so December 2026 is 2026 * 12 + 11. */
export const monthIndexOf = (seconds: number) => {
  const d = new Date(seconds * 1000);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};

/** The rotation starts here: December 2026 has slot 0 of every list. */
const FIRST_MONTH = 2026 * 12 + 11;
const at = <T,>(list: T[], i: number) => list[((i % list.length) + list.length) % list.length];

/** The month's three challenges, in slot order. */
export function challengesFor(month: number): ChallengeDef[] {
  const i = month - FIRST_MONTH;
  // Explore turns over every month and habit every 3 months, so the two
  // don't always come round as the same pair.
  return [at(TYPE_CHALLENGES, i), at(EXPLORE_CHALLENGES, i), at(HABIT_CHALLENGES, Math.floor(i / 3) + i)];
}

/** "2026-12": the month part of a Chieve's id. */
export function monthKey(month: number): string {
  return `${Math.floor(month / 12)}-${String((month % 12) + 1).padStart(2, "0")}`;
}

/** 00:00 UTC on the 1st, and on the 1st of the month after, in seconds. */
export function monthBounds(month: number): { start: number; end: number } {
  const y = Math.floor(month / 12);
  const m = month % 12;
  return { start: Date.UTC(y, m, 1) / 1000, end: Date.UTC(y, m + 1, 1) / 1000 };
}

/** "Dec 2026" and "December". */
export function monthLabel(month: number, style: "short" | "long" = "short"): string {
  const d = new Date(monthBounds(month).start * 1000);
  return style === "short"
    ? d.toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" })
    : d.toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
}

// Chieves ---------------------------------------------------------------------

export const CHALLENGE_PREFIX = "challenge:";
export const challengeBadgeId = (month: number, def: ChallengeDef) => `${CHALLENGE_PREFIX}${monthKey(month)}:${def.id}`;

/** A challenge Chieve as a badge, for the profile grid, the share picture and "New chieve!". */
export function challengeBadge(month: number, def: ChallengeDef, earnedAt: number | null): BadgeState {
  return {
    id: challengeBadgeId(month, def),
    name: `${def.name} · ${monthLabel(month)}`,
    emoji: def.emoji,
    description: `${def.description.replace(/\.$/, "")} in ${monthLabel(month, "long")} ${Math.floor(month / 12)}.`,
    goal: def.goal,
    progress: earnedAt ? def.goal : null,
    earnedAt,
  };
}

/** Back from `challenge:2026-12:choc` to the month and challenge, or null if it isn't one. */
export function parseChallengeBadgeId(id: string): { month: number; def: ChallengeDef } | null {
  const m = /^challenge:(\d{4})-(\d{2}):([a-z_]+)$/.exec(id);
  if (!m) return null;
  const def = ALL.find((d) => d.id === m[3]);
  return def ? { month: Number(m[1]) * 12 + Number(m[2]) - 1, def } : null;
}

// What the app gets ---------------------------------------------------------------

export interface ChallengeState {
  id: string;
  name: string;
  emoji: string;
  description: string;
  goal: number;
  /** Capped at the goal. */
  progress: number;
  doneAt: number | null;
}

export interface ChallengesPage {
  /** "2026-12" */
  month: string;
  /** "December" */
  label: string;
  /** When this month's challenges end (00:00 UTC on the 1st), in seconds. */
  endsAt: number;
  challenges: ChallengeState[];
}
