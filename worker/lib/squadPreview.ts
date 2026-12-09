// Each squad's own invite picture: the 1200 × 630 image WhatsApp, iMessage
// and the rest show above a /join/<code> link, with the squad's picture,
// name and some of its members' faces.
//
// The picture is drawn by a member's phone, not here. Drawing text and
// photos needs a canvas and fonts, which the phone already has (the share
// pictures work the same way), while doing it in the Worker would mean a
// few MB of WebAssembly and far more CPU time per request than Cloudflare
// allows on a normal request. So:
//
// 1. previewInfo() works out what the picture should show, and a short
//    `version` fingerprint of exactly that (name, squad picture, member
//    count, the faces). Anything changes, the version changes.
// 2. When a member opens the squad or its Invite page, the app asks for
//    that info. If R2 has no picture for this version yet, the phone draws
//    one and uploads it (savePreview, which checks it's a real 1200 × 630
//    JPEG for the current version).
// 3. linkPreview.ts points og:image at the picture for the current version,
//    or at the general /og-image.png until one exists.
//
// Versioned URLs matter because WhatsApp and Facebook keep a link's picture
// for days: a new URL is the only reliable way to make them fetch a new one.

import type { SquadPreviewFace, SquadPreviewInfo } from "../../shared/types";
import { sha256 } from "./crypto";

/** Faces on the picture. Six fit in a row next to the squad's badge. */
export const PREVIEW_FACES = 6;

/** Bump to redraw every squad's picture after changing how it looks (src/lib/squadCard.ts). */
export const PREVIEW_DESIGN = 1;

export const PREVIEW_WIDTH = 1200;
export const PREVIEW_HEIGHT = 630;

/** A drawn JPEG is about 60-150 KB. WhatsApp skips pictures much over 300 KB. */
export const MAX_PREVIEW_BYTES = 400 * 1024;

export const previewKey = (groupId: string, version: string) => `og/squads/${groupId}/${version}.jpg`;
export const previewPath = (groupId: string, version: string) => `/${previewKey(groupId, version)}`;

/** "/og/squads/<id>/<version>.jpg" → its R2 key, anything else → null. */
export function previewKeyFromPath(pathname: string): string | null {
  const m = pathname.match(/^\/og\/squads\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{8,32})\.jpg$/);
  return m ? previewKey(m[1], m[2]) : null;
}

interface FaceRow {
  username: string;
  avatar_id: string | null;
  is_private: number;
}

/**
 * Who's on the picture: the owner first, then people with a profile picture
 * (they make the row look alive), then everyone else, longest-standing first.
 * Private people can be on it, as their letters on a colour, but their photo
 * isn't shown and they aren't named, since the picture is public to anyone
 * the link is sent to.
 */
export async function previewFaces(db: D1Database, groupId: string): Promise<SquadPreviewFace[]> {
  const { results } = await db
    .prepare(
      `SELECT u.username, u.avatar_id, u.is_private
         FROM group_members m JOIN users u ON u.id = m.user_id
        WHERE m.group_id = ?
        ORDER BY m.role = 'owner' DESC, (u.avatar_id IS NOT NULL AND u.is_private = 0) DESC, m.joined_at, u.username
        LIMIT ${PREVIEW_FACES}`,
    )
    .bind(groupId)
    .all<FaceRow>();
  return results.map((r) => ({
    username: r.username,
    avatarId: r.is_private ? null : r.avatar_id,
    named: !r.is_private,
  }));
}

/** A short fingerprint of everything drawn on the picture. */
export async function previewVersion(p: Pick<SquadPreviewInfo, "name" | "pictureId" | "members" | "faces">): Promise<string> {
  const drawn = [PREVIEW_DESIGN, p.name, p.pictureId, p.members, p.faces.map((f) => [f.username, f.avatarId, f.named])];
  return (await sha256(JSON.stringify(drawn))).slice(0, 16);
}

/** What the squad's picture should show, and whether it's already been drawn. */
export async function previewInfo(
  db: D1Database,
  photos: R2Bucket,
  group: { id: string; name: string; picture_id: string | null },
): Promise<SquadPreviewInfo> {
  const [faces, count] = await Promise.all([
    previewFaces(db, group.id),
    db.prepare("SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?").bind(group.id).first<number>("n"),
  ]);
  const base = { name: group.name, pictureId: group.picture_id, members: count ?? 0, faces };
  const version = await previewVersion(base);
  const ready = (await photos.head(previewKey(group.id, version))) !== null;
  return { ...base, version, ready, image: previewPath(group.id, version) };
}

/** The width and height of a JPEG, read from its first frame header, or null if it isn't one. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    // Padding bytes between segments.
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    // SOF0-SOF15 hold the size, except C4 (Huffman tables), C8 and CC.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
    }
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

export type SaveResult = { ok: true; image: string } | { ok: false; status: 400 | 409; error: string };

/**
 * Stores a picture a member's phone drew. It must be for the squad's current
 * version (otherwise the phone drew it from out-of-date info) and a real
 * 1200 × 630 JPEG. Older versions are deleted, since nothing links to them now.
 */
export async function savePreview(
  photos: R2Bucket,
  info: SquadPreviewInfo,
  groupId: string,
  version: string,
  bytes: Uint8Array,
): Promise<SaveResult> {
  if (version !== info.version) return { ok: false, status: 409, error: "The squad changed while the picture was drawn." };
  if (bytes.length === 0 || bytes.length > MAX_PREVIEW_BYTES) return { ok: false, status: 400, error: "That picture is the wrong size." };
  const size = jpegSize(bytes);
  if (!size || size.width !== PREVIEW_WIDTH || size.height !== PREVIEW_HEIGHT) {
    return { ok: false, status: 400, error: `The picture must be a ${PREVIEW_WIDTH} × ${PREVIEW_HEIGHT} JPEG.` };
  }
  const key = previewKey(groupId, version);
  await photos.put(key, bytes, { httpMetadata: { contentType: "image/jpeg" } });
  const old = await photos.list({ prefix: `og/squads/${groupId}/` });
  const stale = old.objects.map((o) => o.key).filter((k) => k !== key);
  if (stale.length) await photos.delete(stale);
  return { ok: true, image: previewPath(groupId, version) };
}

/** Serves a stored picture to anyone (link checkers aren't signed in). The version in the URL means it never changes. */
export async function servePreview(photos: R2Bucket, key: string): Promise<Response> {
  const object = await photos.get(key);
  if (!object) return new Response("Not found", { status: 404 });
  return new Response(object.body, {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=31536000, immutable",
      ETag: object.httpEtag,
    },
  });
}
