// Keeps a squad's invite picture up to date. Called when a member opens the
// squad or its Invite page: asks the Worker what the picture should show and,
// if nobody has drawn that version yet, draws it here and uploads it.
// The plan behind it: worker/lib/squadPreview.ts.

import type { SquadPreviewInfo } from "../../shared/types";
import { api } from "../api";
import { makeSquadCard } from "./squadCard";

// One try per version per visit, so a failed upload doesn't repeat on every open.
const tried = new Set<string>();
// The squad page and Invite page both ask; the second waits for the first.
const running = new Map<string, Promise<string | null>>();

/**
 * Makes sure the squad's picture exists for how the squad looks now, and
 * gives back its address, or null if it couldn't be made. Never throws:
 * the link still works with the general picture.
 */
export function refreshSquadPreview(groupId: string): Promise<string | null> {
  const existing = running.get(groupId);
  if (existing) return existing;
  const job = refresh(groupId).finally(() => running.delete(groupId));
  running.set(groupId, job);
  return job;
}

async function refresh(groupId: string): Promise<string | null> {
  try {
    const info = await api<SquadPreviewInfo>(`/groups/${encodeURIComponent(groupId)}/preview`);
    if (info.ready) return info.image;
    const key = `${groupId}/${info.version}`;
    if (tried.has(key)) return null;
    tried.add(key);
    const jpeg = await makeSquadCard(info);
    const res = await fetch(`/api/groups/${encodeURIComponent(groupId)}/preview/${encodeURIComponent(info.version)}`, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg" },
      body: jpeg,
      credentials: "same-origin",
    });
    if (!res.ok) return null;
    return ((await res.json()) as { image: string }).image;
  } catch {
    return null;
  }
}
