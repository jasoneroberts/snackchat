// The words on a squad's invite picture (squadCard.ts). Kept apart from the
// drawing so tests can run it without a browser.

import type { SquadPreviewFace } from "../../shared/types";

/** Most names in the line under the faces; the rest are "and 6 more". */
const NAMED = 3;

/**
 * The line under the faces: "jase, sam, dave and 6 more are rating
 * snacks". Only people with public profiles are named.
 */
export function whoLine(faces: SquadPreviewFace[], members: number): string {
  const names = faces.filter((f) => f.named).slice(0, NAMED).map((f) => f.username);
  const more = members - names.length;
  if (!names.length) return members === 1 ? "1 person is rating snacks" : `${members} people are rating snacks`;
  const verb = names.length === 1 && more === 0 ? "is" : "are";
  if (more <= 0) {
    const list = names.length < 2 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
    return `${list} ${verb} rating snacks`;
  }
  return `${names.join(", ")} and ${more} more ${verb} rating snacks`;
}
