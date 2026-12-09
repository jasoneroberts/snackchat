// Comments on check-ins.
//
// Who can do what:
//   - Comment: anyone who can see the check-in (same rule as hearts: not on a
//     private profile unless it's yours, and not if either of you has blocked
//     the other).
//   - Read: the same people. Comments from anyone the viewer has blocked, or
//     who has blocked the viewer, are left out, like hearts are.
//   - Delete: the person who wrote it, the check-in's owner (it's their post),
//     and admins.
//
// A new comment pushes a message to the check-in's owner, worded like the
// like pushes (lib/likeAlerts.ts) and switched off by the same Settings switch
// (users.like_alerts). All comment pushes share one tag ("comment"), so a
// chatty evening leaves one notification that keeps updating rather than a
// stack of them.

import type { CheckinComment } from "../../shared/types";
import { badWordError } from "../../shared/badWords";
import type { Env } from "../env";
import { blockedEitherWay } from "./blocks";
import { pushToUser } from "./notify";

export const MAX_COMMENT_LENGTH = 300;

/** Tidy and check what someone typed. Returns the text to save, or an error. */
export function validateComment(body: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const raw = (body as { body?: unknown } | null)?.body;
  const text =
    typeof raw === "string"
      ? raw
          .replace(/\r\n?/g, "\n")
          .replace(/[ \t]+/g, " ") // runs of spaces become one
          .replace(/ *\n */g, "\n") // no spaces hugging line breaks
          .replace(/\n{3,}/g, "\n\n") // at most one blank line
          .trim()
      : "";
  if (!text) return { ok: false, error: "Write something first." };
  if (text.length > MAX_COMMENT_LENGTH) return { ok: false, error: `Keep comments under ${MAX_COMMENT_LENGTH} characters.` };
  const rude = badWordError({ comment: text });
  if (rude) return { ok: false, error: rude };
  return { ok: true, value: text };
}

/** Squash a comment to one short line for a push notification. */
export function snippet(text: string, max = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/** The push text, in the owner's own voice. */
export function commentMessage(voice: string | null, commenter: string, snack: string, text: string): { title: string; body: string } {
  const said = `"${snippet(text)}"`;
  if (voice === "lad") return { title: `${commenter} has words on your ${snack}`, body: said };
  return { title: `${commenter} commented on your ${snack} check-in`, body: said };
}

/**
 * A check-in's comments, oldest first (so they read like a conversation).
 * `canDelete` says whether the viewer gets a Delete link on each one.
 */
export async function listComments(db: D1Database, viewer: { id: string; is_admin: number }, checkinId: string): Promise<CheckinComment[]> {
  const { results } = await db
    .prepare(
      `SELECT m.id, u.username, u.avatar_id, m.body, m.created_at,
              m.user_id = ?1 AS mine, (m.user_id = ?1 OR c.user_id = ?1 OR ?3 = 1) AS can_delete
         FROM comments m
         JOIN users u ON u.id = m.user_id
         JOIN checkins c ON c.id = m.checkin_id
        WHERE m.checkin_id = ?2 AND NOT ${blockedEitherWay("?1", "m.user_id")}
        ORDER BY m.created_at, m.id
        LIMIT 200`,
    )
    .bind(viewer.id, checkinId, viewer.is_admin === 1 ? 1 : 0)
    .all<{ id: string; username: string; avatar_id: string | null; body: string; created_at: number; mine: number; can_delete: number }>();
  return results.map((r) => ({
    id: r.id,
    username: r.username,
    avatarId: r.avatar_id,
    body: r.body,
    createdAt: r.created_at,
    mine: r.mine === 1,
    canDelete: r.can_delete === 1,
  }));
}

/** The comment count after a change, counted the same way as the feed. */
export const commentCount = (db: D1Database, viewerId: string, checkinId: string) =>
  db
    .prepare(`SELECT COUNT(*) AS n FROM comments m WHERE m.checkin_id = ?2 AND NOT ${blockedEitherWay("?1", "m.user_id")}`)
    .bind(viewerId, checkinId)
    .first<number>("n")
    .then((n) => n ?? 0);

/**
 * Delete a comment if this person is allowed to: they wrote it, it's on their
 * check-in, or they're an admin. Returns false if there was nothing they
 * could delete (gone already, or not theirs to delete).
 */
export async function deleteComment(db: D1Database, viewer: { id: string; is_admin: number }, checkinId: string, commentId: string): Promise<boolean> {
  const r = await db
    .prepare(
      `DELETE FROM comments
        WHERE id = ?1 AND checkin_id = ?2
          AND (user_id = ?3 OR ?4 = 1 OR EXISTS (SELECT 1 FROM checkins c WHERE c.id = ?2 AND c.user_id = ?3))`,
    )
    .bind(commentId, checkinId, viewer.id, viewer.is_admin === 1 ? 1 : 0)
    .run();
  return r.meta.changes > 0;
}

/**
 * Tell a check-in's owner about a new comment. Skipped when it's their own
 * check-in, either has blocked the other, the owner switched like/comment
 * messages off, or the owner has no phone signed up for pushes.
 * Never throws: a failed push mustn't break the comment.
 */
export async function notifyComment(env: Env, origin: string, checkinId: string, commenterId: string, text: string): Promise<number> {
  try {
    const target = await env.DB.prepare(
      `SELECT o.id AS owner_id, o.voice, s.name AS snack, w.username AS commenter
         FROM checkins c
         JOIN users o ON o.id = c.user_id
         JOIN snacks s ON s.id = c.snack_id
         JOIN users w ON w.id = ?2
        WHERE c.id = ?1 AND o.id != ?2 AND o.like_alerts = 1 AND o.id NOT LIKE 'demo-%'
          AND NOT ${blockedEitherWay("o.id", "?2")}
          AND EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = o.id)`,
    )
      .bind(checkinId, commenterId)
      .first<{ owner_id: string; voice: string | null; snack: string; commenter: string }>();
    if (!target) return 0;
    return await pushToUser(env, origin, target.owner_id, {
      kind: "comment",
      // Opens their profile with this check-in's comments showing.
      url: `/me?comments=${encodeURIComponent(checkinId)}`,
      ...commentMessage(target.voice, target.commenter, target.snack, text),
    });
  } catch (err) {
    console.error("[push] notifyComment failed", err);
    return 0;
  }
}
