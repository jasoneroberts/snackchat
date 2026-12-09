// A squad's invite picture: the 1200 × 630 image chat apps show above a
// /join/<code> link. The squad's badge, "Join the squad", its name, a row of
// members' faces and who's in it, on the app's orange.
//
// Drawn on the phone, like the check-in share picture (shareCard.ts), then
// uploaded so the Worker can point the link preview at it. Why the phone
// draws it, and when: worker/lib/squadPreview.ts.

import type { SquadPreviewFace, SquadPreviewInfo } from "../../shared/types";
import { avatarColour, groupInitials, initials } from "./format";
import { CREAM, FONT, INK, MUTED, ORANGE, ORANGE_DARK, drawFit, loadImage, roundRect } from "./shareCard";
import { wrap } from "./textWrap";
import { whoLine } from "./squadCardText";

export const CARD_W = 1200;
export const CARD_H = 630;
/** Keep in step with MAX_PREVIEW_BYTES in worker/lib/squadPreview.ts. */
const MAX_BYTES = 400 * 1024;

/** Draws the picture and gives it back as a JPEG, ready to upload. */
export async function makeSquadCard(info: SquadPreviewInfo): Promise<Blob> {
  await Promise.all(["900 72px Nunito", "800 30px Nunito", "700 30px Nunito"].map((f) => document.fonts.load(f))).catch(() => {});
  const [icon, badge, ...faceImages] = await Promise.all([
    loadImage("/icon-512.png"),
    info.pictureId ? loadImage(`/api/groups/picture/${encodeURIComponent(info.pictureId)}`) : Promise.resolve(null),
    ...info.faces.map((f) => (f.avatarId ? loadImage(`/api/avatars/${encodeURIComponent(f.avatarId)}`) : Promise.resolve(null))),
  ]);

  const canvas = document.createElement("canvas");
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext("2d")!;
  ctx.textBaseline = "alphabetic";

  // Background: the app's orange, a little darker at the bottom.
  const bg = ctx.createLinearGradient(0, 0, 0, CARD_H);
  bg.addColorStop(0, ORANGE);
  bg.addColorStop(1, "#e07a12");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  // Top row: the app's icon and name on the left, the address on the right.
  const iconSize = 64;
  if (icon) {
    ctx.save();
    roundRect(ctx, 56, 40, iconSize, iconSize, 16);
    ctx.clip();
    ctx.drawImage(icon, 56, 40, iconSize, iconSize);
    ctx.restore();
  }
  ctx.fillStyle = INK;
  ctx.textAlign = "left";
  ctx.font = `900 52px ${FONT}`;
  ctx.fillText("crunchd", 56 + iconSize + 16, 90);
  ctx.textAlign = "right";
  ctx.font = `800 30px ${FONT}`;
  ctx.fillText("getcrunchd.com", CARD_W - 56, 84);

  // The cream card the squad sits on.
  const card = { x: 40, y: 136, w: CARD_W - 80, h: CARD_H - 136 - 40 };
  ctx.fillStyle = CREAM;
  roundRect(ctx, card.x, card.y, card.w, card.h, 40);
  ctx.fill();

  // The squad's badge on the left: its picture, or its letters on a colour.
  const badgeSize = 260;
  const bx = card.x + 56;
  const by = card.y + (card.h - badgeSize) / 2;
  ctx.save();
  roundRect(ctx, bx, by, badgeSize, badgeSize, 52);
  ctx.clip();
  if (badge) drawFit(ctx, badge, bx, by, badgeSize, "cover");
  else {
    ctx.fillStyle = avatarColour(info.name);
    ctx.fillRect(bx, by, badgeSize, badgeSize);
    ctx.fillStyle = INK;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 ${Math.round(badgeSize * 0.34)}px ${FONT}`;
    ctx.fillText(groupInitials(info.name) || "?", bx + badgeSize / 2, by + badgeSize / 2 + 6);
    ctx.textBaseline = "alphabetic";
  }
  ctx.restore();

  // The right-hand column, worked out first so it can be centred.
  const tx = bx + badgeSize + 56;
  const tw = card.x + card.w - 56 - tx;
  ctx.textAlign = "left";
  // Long names step down a size before they get cut short.
  let nameSize = 72;
  ctx.font = `900 ${nameSize}px ${FONT}`;
  if (wrap(ctx, info.name, tw, 9).length > 2) {
    nameSize = 58;
    ctx.font = `900 ${nameSize}px ${FONT}`;
  }
  const nameLine = Math.round(nameSize * 1.11);
  const nameLines = wrap(ctx, info.name, tw, 2);
  ctx.font = `700 30px ${FONT}`;
  const who = wrap(ctx, whoLine(info.faces, info.members), tw, 2);
  const face = 84;
  const blockH = 34 + 18 + nameLines.length * nameLine + 24 + face + 20 + who.length * 40;
  let y = card.y + (card.h - blockH) / 2;

  ctx.fillStyle = ORANGE_DARK;
  ctx.font = `900 30px ${FONT}`;
  y += 30;
  ctx.fillText("JOIN THE SQUAD", tx, y);
  y += 18;

  ctx.fillStyle = INK;
  ctx.font = `900 ${nameSize}px ${FONT}`;
  for (const line of nameLines) {
    y += nameLine;
    ctx.fillText(line, tx, y - Math.round(nameSize * 0.19));
  }
  y += 24;

  // Faces, overlapping a little, each with a cream ring so they stand apart.
  const step = face - 8;
  info.faces.forEach((f, i) => drawFace(ctx, f, faceImages[i] ?? null, tx + i * step, y, face));
  const extra = info.members - info.faces.length;
  if (extra > 0) {
    const fx = tx + info.faces.length * step;
    ring(ctx, fx, y, face);
    ctx.fillStyle = INK;
    ctx.beginPath();
    ctx.arc(fx + face / 2, y + face / 2, face / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = CREAM;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 ${extra > 99 ? 26 : 32}px ${FONT}`;
    ctx.fillText(`+${extra}`, fx + face / 2, y + face / 2 + 2);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }
  y += face + 20;

  ctx.fillStyle = MUTED;
  ctx.font = `700 30px ${FONT}`;
  for (const line of who) {
    y += 40;
    ctx.fillText(line, tx, y - 10);
  }

  // JPEG keeps it small enough for WhatsApp; squeeze harder if a photo makes it big.
  for (const quality of [0.88, 0.75, 0.6]) {
    const blob = await toJpeg(canvas, quality);
    if (blob.size <= MAX_BYTES) return blob;
  }
  throw new Error("The picture came out too big");
}

function toJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't make the picture"))), "image/jpeg", quality),
  );
}

/** A cream circle slightly bigger than a face, so overlapping faces have an edge. */
function ring(ctx: CanvasRenderingContext2D, x: number, y: number, size: number) {
  ctx.fillStyle = CREAM;
  ctx.beginPath();
  ctx.arc(x + size / 2, y + size / 2, size / 2 + 6, 0, Math.PI * 2);
  ctx.fill();
}

/** One member: their photo in a circle, or their letters on their colour, like the app's Avatar. */
function drawFace(ctx: CanvasRenderingContext2D, f: SquadPreviewFace, img: HTMLImageElement | null, x: number, y: number, size: number) {
  ring(ctx, x, y, size);
  ctx.save();
  ctx.beginPath();
  ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
  ctx.clip();
  if (img) drawFit(ctx, img, x, y, size, "cover");
  else {
    ctx.fillStyle = avatarColour(f.username);
    ctx.fillRect(x, y, size, size);
    ctx.fillStyle = INK;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 ${Math.round(size * 0.37)}px ${FONT}`;
    ctx.fillText(initials(f.username), x + size / 2, y + size / 2 + 2);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }
  ctx.restore();
}
