// Reopening the app goes back to the screen you were last on.
//
// A home-screen app always starts at "/" (the manifest's start_url) once the
// phone has closed it, so on its own it would always open on the feed. Each
// time the screen changes we note the address here, and on launch, if the
// app opened on plain "/", we jump back to that address.
//
// It's saved with the account's id, so a different person signing in on the
// same phone doesn't land on someone else's page (or an admin-only one).

import { launchTarget, worthRemembering } from "./lastPageRules";

const KEY = "crunchd.lastPage";

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
const storage = () => (globalThis as { localStorage?: KeyValueStore }).localStorage;

// Captured as the app's code first runs, before anything changes the address.
const launchedAt = typeof location === "undefined" ? "" : location.pathname + location.search;
let checked = false;

/**
 * Call once the signed-in user is known. On the first call only, jumps back to
 * the last screen. The feed is left underneath it in the history, so Back
 * goes to the feed instead of closing the app.
 */
export function restoreLastPage(userId: string) {
  if (checked) return;
  checked = true;
  let saved: string | null = null;
  try {
    saved = storage()?.getItem(KEY) ?? null;
  } catch {
    return;
  }
  const target = launchTarget(launchedAt, saved, userId);
  if (!target || location.pathname + location.search !== "/") return;
  history.pushState(null, "", target);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Nobody signed in at launch: don't jump later when someone does. */
export function skipRestore() {
  checked = true;
}

/** Note the screen showing now (path and ?query) for next launch. */
export function rememberPage(userId: string) {
  if (!worthRemembering(location.pathname)) return;
  try {
    // The feed is saved as plain "/" (dropping ?ref= and the like).
    const path = location.pathname === "/" ? "/" : location.pathname + location.search;
    storage()?.setItem(KEY, JSON.stringify({ user: userId, path }));
  } catch {
    // Storage blocked: the app just opens on the feed.
  }
}
