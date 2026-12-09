// Shapes the API sends back, shared so the front end and Worker agree.
import type { AchievementsPage } from "./achievements";

export interface FeedItem {
  id: string;
  username: string;
  avatarId: string | null;
  snack: { id: string; name: string; brand: string | null; category: string; status: string };
  overall: number;
  review: string | null;
  venue: string | null;
  pairedWith: string | null;
  attributes: Record<string, number>;
  photoId: string | null;
  photoPending: boolean; // only ever true on your own check-ins
  points: number;
  createdAt: number; // Unix seconds
  likes: number; // hearts from people the viewer can see
  liked: boolean; // whether the viewer has hearted it
  bagged: boolean; // the viewer has this snack in their bagged (saved to try) list
  tried: boolean; // the viewer has checked this snack in themselves
  bags: number; // own check-ins only: people who bagged the snack from it (else 0)
  tries: number; // own check-ins only: of those, people who then tried it (else 0)
  comments: number; // comments from people the viewer can see
}

/** A comment on a check-in (worker/lib/comments.ts). */
export interface CheckinComment {
  id: string;
  username: string;
  avatarId: string | null;
  body: string;
  createdAt: number; // Unix seconds
  mine: boolean; // the viewer wrote it
  canDelete: boolean; // the viewer wrote it, owns the check-in, or is an admin
}

/** Someone who hearted a check-in. */
export interface Liker {
  username: string;
  avatarId: string | null;
  likedAt: number; // Unix seconds
}

export interface SnackSummary {
  id: string;
  name: string;
  brand: string | null;
  category: string;
  status: string; // "approved" or "pending"
  checkins?: number;
  avg?: number | null;
  photoId?: string | null; // newest community photo, used as the thumbnail
}

/** A snack's confirmed diet labels: true, false, or null if not checked or not known. */
export interface DietLabels {
  vegan: boolean | null;
  glutenFree: boolean | null;
}

export interface SnackPage {
  snack: SnackSummary & DietLabels & { country: string };
  count: number;
  avg: number | null;
  attributes: Record<string, number>;
  rank: { position: number; of: number } | null;
  checkins: FeedItem[];
  /** Just for the viewer: have they had it, is it on their Want to try list, how well it fits their taste. */
  forYou: { tried: boolean; saved: boolean; match: number | null; learned: boolean };
}

/** A snack on your Want to try list. `from` is whose check-in you saved it from, if any. */
export interface SavedSnack extends SnackSummary {
  from: string | null;
}

/** A snack people in your squads rated highly that you haven't had. */
export interface SquadPick {
  snack: SnackSummary;
  raters: { username: string; overall: number }[]; // best first
}

export interface WantToTryPage {
  saved: SavedSnack[];
  squadPicks: SquadPick[];
}

export interface ProfilePage {
  profile: { id: string; username: string; avatarId: string | null; country: string; joinedAt: number };
  private: boolean;
  /** "you": you've blocked them. "hidden": they've blocked you. */
  blocked: "you" | "hidden" | null;
  stats?: { checkins: number; snacks: number; avg: number | null; points: number };
  checkins?: FeedItem[];
  /** Badges and weekly streak (shared/achievements.ts). */
  achievements?: AchievementsPage;
}

/** One snack someone has checked in, with their own ratings of it. */
export interface TriedSnack {
  snack: SnackSummary;
  times: number; // how many times they've checked it in
  latest: number; // their most recent overall rating
  best: number; // their highest overall rating
  lastAt: number; // Unix seconds of their latest check-in
}

export type ScoringMode = "points" | "unique" | "checkins";
export type ResetPeriod = "weekly" | "monthly" | "never";

export interface GroupCard {
  id: string;
  name: string;
  members: number;
  scoringMode: ScoringMode;
  resetPeriod: ResetPeriod;
  myRank: number | null;
  pictureId: string | null;
}

export interface BoardRow {
  username: string;
  avatarId: string | null;
  value: number;
  rank: number;
  role: "owner" | "admin" | "member";
}

export interface GroupPage {
  group: {
    id: string;
    name: string;
    inviteCode: string;
    scoringMode: ScoringMode;
    resetPeriod: ResetPeriod;
    categories: string[] | null;
    createdAt: number;
    pictureId: string | null;
  };
  myRole: "owner" | "admin" | "member";
  periodEnd: number | null; // Unix seconds, null when the board never resets
  board: BoardRow[];
  /** Last Monday-to-Sunday week's top scorer(s), who wear a crown; empty if nobody scored. */
  champions: { username: string; value: number }[];
  /** True when the champion tied on score and won by getting there first. */
  championTie: boolean;
  favourite: (SnackSummary & { avg: number; checkins: number }) | null;
}

export interface GroupPreview {
  id: string;
  name: string;
  members: number;
  pictureId: string | null;
  isMember: boolean;
  full: boolean;
}

/** One face on a squad's invite picture. Private people show as letters only, and aren't named. */
export interface SquadPreviewFace {
  username: string;
  avatarId: string | null;
  named: boolean;
}

/**
 * What a squad's invite picture should show (GET /api/groups/:id/preview).
 * The phone draws it (src/lib/squadCard.ts) and uploads it when `ready` is
 * false; `version` changes whenever anything on it would.
 */
export interface SquadPreviewInfo {
  version: string;
  ready: boolean;
  /** Where the picture is once uploaded, e.g. "/og/squads/<id>/<version>.jpg". */
  image: string;
  name: string;
  pictureId: string | null;
  members: number;
  faces: SquadPreviewFace[];
}

export type BoardPeriod = "week" | "month" | "all";
export type PeopleMetric = "points" | "checkins" | "snacks";

export interface PeopleRow {
  username: string;
  avatarId: string | null;
  points: number;
  checkins: number;
  snacks: number;
  value: number; // the chosen metric
  rank: number;
}

export interface SnackRow {
  snack: SnackSummary;
  avg: number;
  /** True when a lone rating is averaged with the stand-in 2.5 (month and all time). */
  provisional: boolean;
  count: number;
  rank: number;
}

export interface ReviewQueue {
  photos: { id: string; username: string; snackName: string; review: string | null; createdAt: number }[];
  avatars: { userId: string; username: string; avatarId: string; currentId: string | null }[];
}

export interface DemoStatus {
  users: number;
  checkins: number;
  photos: number;
}

// Your taste for one snack type: 1-5 per slider that type is rated on; a missing key means "don't mind".
export type Preferences = Partial<Record<string, number>>;

export interface Suggestion {
  snack: SnackSummary;
  match: number; // 0 to 1
  avg: number; // overall rating
  count: number; // check-ins
  averages: Record<string, number>; // everyone's average for each slider
  /** "Because you loved X": your favourite of the same type with the most alike bars, if any. */
  because: { id: string; name: string } | null;
  /** True when it was matched on taste learned from your check-ins, not sliders you set. */
  learned: boolean;
}

export interface ExplorePage {
  tastes: Record<string, Preferences>; // by snack type id; types you haven't set are missing
  /** Taste worked out from your check-ins, per type (worker/lib/explore.ts learnTastes). */
  learned: Record<string, Preferences>;
  suggestions: Suggestion[];
  saved: SavedSnack[]; // your Want to try list
  discarded: SnackSummary[]; // "Ignore"d suggestions, newest first
}

export interface BrandRow {
  brand: string;
  snacks: number;
  logoId: string | null;
}

export interface LogoSuggestion {
  suggestion: { url: string; source: "wikidata" | "website"; label: string } | null;
  more: number; // how many other suggestions are left after this one
}

// Admin: Users page.
export interface AdminUserRow {
  id: string;
  username: string;
  avatarId: string | null;
  isAdmin: boolean;
  isDemo: boolean;
  joinedAt: number;
  signupRef: string | null; // the ?ref= they arrived with (shared/ref.ts)
  invitedBy: string | null; // whose invite link they joined from (worker/lib/referrals.ts)
  lastActive: number | null; // newest sign-in or check-in
  checkins: number;
  points: number;
  groups: number;
}

// Admin: Snacks page.
export interface AdminSnackRow {
  id: string;
  name: string;
  brand: string | null;
  category: string;
  status: "pending" | "approved" | "rejected";
  checkins: number;
  photoId: string | null;
  addedBy: string | null; // username of whoever added it; null for the built-in catalogue
  createdAt: number;
}

export interface AdminSnackPhoto {
  id: string;
  username: string;
  createdAt: number;
  isCover: boolean; // picked as the snack's main picture
}

// Admin: Diet check page.
export interface DietRow extends DietLabels {
  id: string;
  name: string;
  brand: string | null;
  category: string;
  checkedAt: number | null;
  photoId: string | null;
}

// Admin Health page --------------------------------------------------------

export interface ErrorRow {
  id: number;
  source: "client" | "server";
  message: string;
  detail: string | null;
  path: string | null;
  username: string | null;
  userAgent: string | null;
  createdAt: number;
}

export interface AuditRow {
  id: number;
  adminName: string;
  method: string;
  path: string;
  status: number;
  detail: string | null;
  createdAt: number;
}

export interface BackupRow {
  name: string; // 2026-10-25.json
  bytes: number;
  createdAt: number;
}

export interface HealthSummary {
  errorsLastHour: number;
  errorsLastDay: number;
  alertThreshold: number;
  alertsTo: string[];
  emailMode: "log" | "resend";
  errors: ErrorRow[];
  audit: AuditRow[];
  backups: BackupRow[];
}

// Admin Reports page: one entry per reported thing, with every report about it.
export interface AdminReport {
  targetType: "checkin" | "user" | "snack" | "comment";
  targetId: string;
  reports: { reason: string; note: string | null; reporter: string; createdAt: number }[];
  checkin?: {
    username: string;
    snackName: string;
    review: string | null;
    venue: string | null;
    pairedWith: string | null;
    photoId: string | null;
    createdAt: number;
  };
  user?: { username: string; avatarId: string | null; checkins: number; joinedAt: number; isAdmin: boolean };
  snack?: { id: string; name: string; brand: string | null; status: string };
  comment?: { username: string; body: string; snackName: string; checkinBy: string; createdAt: number };
}

/** One of your own check-ins, loaded to edit it. */
export interface CheckinForEdit {
  id: string;
  snack: SnackSummary;
  overall: number;
  attributes: Record<string, number>;
  review: string | null;
  venue: string | null;
  pairedWith: string | null;
  photo: { id: string; status: "visible" | "pending" } | null;
}

// Your profile's "Invite friends" card (GET /api/account/invites).
export interface InviteStats {
  friends: { username: string; avatarId: string | null; checkedIn: boolean; points: number }[];
  joined: number;
  checkedIn: number;
  points: number; // invite points earned so far
}

// Admin Stats page (GET /api/admin/stats). Weeks run Monday to Sunday, UTC.
export interface StatsSummary {
  /** Whether app opens, The Last Crisp and shares are being recorded yet (migration 0031). */
  hasUsage: boolean;
  people: number;
  /** Did anything this week (checked in, liked, voted, opened the app...). */
  activeThisWeek: number;
  /** Active this week and joined before it: the people who came back. */
  returningThisWeek: number;
  /** Active last week and again this week. */
  keptFromLastWeek: number;
  /** People with notifications turned on, on at least one phone. */
  pushOn: number;
  /** Newest week first. */
  weeks: StatsWeek[];
  features: StatsFeature[];
  sources: StatsSource[];
  inviters: StatsInviter[];
  /** Everyone, most recently active first. */
  everyone: StatsPerson[];
}

export interface StatsWeek {
  weekStart: number;
  joined: number;
  active: number;
  returning: number;
  checkins: number;
}

export interface StatsFeature {
  key: string;
  label: string;
  /** Last 7 days: how many times, and by how many people. */
  week: number;
  weekPeople: number;
  /** Last 30 days. */
  month: number;
  monthPeople: number;
}

export interface StatsSource {
  /** The ?ref= on their first link; null for people who came straight in. */
  ref: string | null;
  joined: number;
  /** ...of whom this many have checked in at least once. */
  checkedIn: number;
  activeThisWeek: number;
}

export interface StatsInviter {
  username: string;
  joined: number;
  checkedIn: number;
}

export interface StatsPerson {
  username: string;
  joinedAt: number;
  ref: string | null;
  checkins: number;
  /** Last time they did anything, within the weeks shown; null if not in that time. */
  lastActive: number | null;
  /** How many of the weeks shown they were active in. */
  weeksActive: number;
  activeThisWeek: boolean;
}

/** GET /api/week: what happened for you last week (Monday to Sunday, UTC). See worker/lib/yourWeek.ts. */
export interface YourWeek {
  /** Hearts on your check-ins from other people. */
  likes: number;
  /** Up to two of the people who liked them, most hearts first. */
  likers: string[];
  /** How many different people liked them, for "and 3 others". */
  likerCount: number;
  /** Your own check-ins. */
  checkins: number;
  /** Check-ins by people in your squads. */
  squadCheckins: number;
  /** The best-rated of those. */
  best: { poster: string; snack: string; snackId: string; overall: number } | null;
}

/** A "joined Crunchd" line in the feed, slotted in among the check-ins by time. */
export interface JoinedItem {
  username: string;
  avatarId: string | null;
  joinedAt: number; // Unix seconds
  likes: number; // from people the viewer can see
  liked: boolean; // whether the viewer has liked it
}
