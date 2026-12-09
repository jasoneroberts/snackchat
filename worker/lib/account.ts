// Deleting an account, and downloading everything Crunchd holds about
// someone. Both are rights under UK GDPR; the Privacy page explains them.

import type { Env } from "../env";
import { DEMO_PHOTO_PREFIX } from "./demo";

/**
 * Delete someone and everything that's theirs: check-ins, ratings, reviews,
 * photos, points, group memberships, follows, blocks, reports they made. Most
 * of that goes by itself (ON DELETE CASCADE); the rest is handled here:
 * - snacks they added stay, without their name on them,
 * - groups they started pass to the longest-standing member, or go if empty,
 * - their photo and profile picture files are removed from R2, and so is
 *   the picture of any group that went with them.
 */
export async function deleteAccount(env: Env, userId: string): Promise<void> {
  const db = env.DB;

  // Photo files to remove afterwards. (Demo people share demo files, so skip those.)
  const photos = await db
    .prepare(
      `SELECT p.id, p.r2_key FROM photos p JOIN checkins c ON c.id = p.checkin_id
        WHERE c.user_id = ?`,
    )
    .bind(userId)
    .all<{ id: string; r2_key: string }>();

  const owned = await db
    .prepare("SELECT id, picture_id FROM groups WHERE created_by = ?")
    .bind(userId)
    .all<{ id: string; picture_id: string | null }>();
  const groupPictures: string[] = [];
  const handover: D1PreparedStatement[] = [];
  for (const { id, picture_id } of owned.results) {
    const heir = await db
      .prepare(
        `SELECT user_id FROM group_members WHERE group_id = ? AND user_id != ?
          ORDER BY role = 'admin' DESC, joined_at LIMIT 1`,
      )
      .bind(id, userId)
      .first<{ user_id: string }>();
    if (heir) {
      handover.push(
        db.prepare("UPDATE groups SET created_by = ? WHERE id = ?").bind(heir.user_id, id),
        db.prepare("UPDATE group_members SET role = 'owner' WHERE group_id = ? AND user_id = ?").bind(id, heir.user_id),
      );
    } else {
      handover.push(db.prepare("DELETE FROM groups WHERE id = ?").bind(id));
      if (picture_id) groupPictures.push(`groups/${id}/${picture_id}`);
    }
  }

  // One batch, so it all happens or none of it does.
  await db.batch([
    ...handover,
    db.prepare("UPDATE snacks SET created_by = NULL WHERE created_by = ?").bind(userId),
    db.prepare("UPDATE invite_codes SET created_by = NULL WHERE created_by = ?").bind(userId),
    db
      .prepare(
        `UPDATE snacks SET cover_photo_id = NULL WHERE cover_photo_id IN
           (SELECT p.id FROM photos p JOIN checkins c ON c.id = p.checkin_id WHERE c.user_id = ?)`,
      )
      .bind(userId),
    // Reports about them or their check-ins are settled: there's nothing left to look at.
    db
      .prepare(
        `UPDATE reports SET resolved = 1, resolved_at = unixepoch(), outcome = 'account deleted'
          WHERE resolved = 0 AND ((target_type = 'user' AND target_id = ?1)
             OR (target_type = 'checkin' AND target_id IN (SELECT id FROM checkins WHERE user_id = ?1)))`,
      )
      .bind(userId),
    db.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);

  // Files last: if this fails the account is still gone, and the files can't be reached.
  const keys = [...photos.results.map((p) => p.r2_key).filter((k) => !k.startsWith(DEMO_PHOTO_PREFIX)), ...groupPictures];
  let cursor: string | undefined;
  do {
    const list = await env.PHOTOS.list({ prefix: `avatars/${userId}/`, cursor });
    keys.push(...list.objects.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  for (let i = 0; i < keys.length; i += 1000) await env.PHOTOS.delete(keys.slice(i, i + 1000));
}

/**
 * Everything about one person, as one JSON-ready object. Their PIN or
 * password is left out (it's only stored scrambled anyway).
 */
export async function exportAccount(db: D1Database, userId: string, origin: string) {
  const all = <T = Record<string, unknown>>(sql: string) =>
    db
      .prepare(sql)
      .bind(userId)
      .all<T>()
      .then((r) => r.results);

  const [account] = await all(
    `SELECT id, username, CASE WHEN email LIKE '%.invalid' THEN NULL ELSE email END AS email, email_verified, recovery_email, country,
            is_private, voice, created_at FROM users WHERE id = ?`,
  );
  const [checkins, attributes, photos, points, groups, follows, tastes, explore, badges, snacks, reports, blocks, likes, comments, welcomes, invites, tips, votes, usage, devices] = await Promise.all([
    all(
      `SELECT c.id, s.name AS snack, s.brand, c.overall, c.review, c.venue_text AS venue, c.paired_with, c.created_at
         FROM checkins c JOIN snacks s ON s.id = c.snack_id WHERE c.user_id = ? ORDER BY c.created_at`,
    ),
    all<{ checkin_id: string; attribute: string; value: number }>(
      "SELECT a.checkin_id, a.attribute, a.value FROM checkin_attributes a JOIN checkins c ON c.id = a.checkin_id WHERE c.user_id = ?",
    ),
    all<{ id: string; checkin_id: string; status: string; created_at: number }>(
      "SELECT p.id, p.checkin_id, p.status, p.created_at FROM photos p JOIN checkins c ON c.id = p.checkin_id WHERE c.user_id = ?",
    ),
    all("SELECT checkin_id, reason, points, created_at FROM points_ledger WHERE user_id = ? ORDER BY created_at"),
    all("SELECT g.name, m.role, m.joined_at FROM group_members m JOIN groups g ON g.id = m.group_id WHERE m.user_id = ?"),
    all(
      `SELECT u.username, f.created_at FROM follows f JOIN users u ON u.id = f.followee_id WHERE f.follower_id = ?`,
    ),
    all("SELECT category_id AS snack_type, attribute, value FROM taste_by_type WHERE user_id = ?"),
    all(`SELECT s.name AS snack, e.choice, e.created_at, bu.username AS bagged_from
       FROM explore_choices e JOIN snacks s ON s.id = e.snack_id
       LEFT JOIN checkins bc ON bc.id = e.from_checkin_id LEFT JOIN users bu ON bu.id = bc.user_id
      WHERE e.user_id = ?`),
    all("SELECT badge_id, earned_at FROM user_badges WHERE user_id = ?"),
    all("SELECT name, brand, category_id AS snack_type, status, created_at FROM snacks WHERE created_by = ?"),
    all("SELECT target_type, reason, note, resolved, created_at FROM reports WHERE reporter_id = ?"),
    all("SELECT u.username, b.created_at FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ?"),
    all(
      `SELECT u.username AS checked_in_by, s.name AS snack, l.created_at FROM likes l
         JOIN checkins c ON c.id = l.checkin_id JOIN users u ON u.id = c.user_id JOIN snacks s ON s.id = c.snack_id
        WHERE l.user_id = ? ORDER BY l.created_at`,
    ),
    // Comments you wrote on check-ins (yours or anyone's).
    all(
      `SELECT u.username AS checked_in_by, s.name AS snack, m.body AS comment, m.created_at FROM comments m
         JOIN checkins c ON c.id = m.checkin_id JOIN users u ON u.id = c.user_id JOIN snacks s ON s.id = c.snack_id
        WHERE m.user_id = ? ORDER BY m.created_at`,
    ),
    // Likes you gave to people's "joined Crunchd" lines.
    all(
      `SELECT u.username AS joined, w.created_at FROM welcome_likes w JOIN users u ON u.id = w.member_id
        WHERE w.user_id = ? ORDER BY w.created_at`,
    ),
    // Invites both ways: who brought you, and who you brought.
    all(
      `SELECT fu.username AS friend, iu.username AS invited_by, r.joined_at, r.checked_in_at
         FROM referrals r JOIN users fu ON fu.id = r.friend_id JOIN users iu ON iu.id = r.inviter_id
        WHERE r.friend_id = ?1 OR r.inviter_id = ?1`,
    ),
    // Bag tips both ways: snacks you tried after bagging them from someone's
    // check-in, and people who tried one after bagging it from yours.
    all(
      `SELECT bu.username AS tried_by, tu.username AS bagged_from, s.name AS snack, t.points, t.created_at
         FROM bag_tips t JOIN users bu ON bu.id = t.user_id JOIN users tu ON tu.id = t.tipper_id JOIN snacks s ON s.id = t.snack_id
        WHERE t.user_id = ?1 OR t.tipper_id = ?1`,
    ),
    // Crisp of the Week votes. week_start is the Monday the battle began.
    all("SELECT v.week_start, s.name AS voted_for, v.created_at FROM cotw_votes v JOIN snacks s ON s.id = v.snack_id WHERE v.user_id = ?"),
    // Days they opened the app, Last Crisp games and shares (for the admin Stats
    // page). day = days since 1970. Empty if that table isn't there yet.
    all("SELECT day, feature, times FROM app_usage WHERE user_id = ? ORDER BY day").catch(() => []),
    // Devices you've signed in on (Settings > Keep your account safe).
    all("SELECT label, first_seen, last_seen FROM known_devices WHERE user_id = ? ORDER BY last_seen DESC").catch(() => []),
  ]);

  return {
    exportedAt: new Date().toISOString(),
    note: "Everything Crunchd holds about you. Times are Unix seconds. Photo links work while you're signed in.",
    account,
    checkins: checkins.map((c) => ({
      ...c,
      sliders: Object.fromEntries(attributes.filter((a) => a.checkin_id === c.id).map((a) => [a.attribute, a.value])),
      photos: photos.filter((p) => p.checkin_id === c.id).map((p) => ({ status: p.status, url: `${origin}/api/photos/${p.id}` })),
    })),
    points,
    groups,
    following: follows,
    tastePreferences: tastes,
    exploreChoices: explore,
    badges,
    snacksAdded: snacks,
    reportsMade: reports,
    blocked: blocks,
    hearted: likes,
    comments,
    welcomed: welcomes,
    invites,
    bagTips: tips,
    crispOfTheWeekVotes: votes,
    appUsage: usage,
    devices,
  };
}
