// The rules for reopening on the last screen (see lastPage.ts), kept apart
// from the browser code so the tests can run them in plain Node.

/** Screens that are one-off steps, not places to come back to. */
export function worthRemembering(path: string): boolean {
  // /reset-pin also carries a one-time token, which shouldn't sit in storage.
  return !(path === "/welcome" || path === "/reset-pin" || path.startsWith("/join/"));
}

/**
 * Where to go on launch, or null to stay put.
 * Only a launch on plain "/" (no ?ref= etc.) is redirected: any other address
 * came from a link or a notification, and that wins.
 */
export function launchTarget(launchedAt: string, saved: string | null, userId: string): string | null {
  if (launchedAt !== "/" || !saved) return null;
  try {
    const s = JSON.parse(saved) as { user?: unknown; path?: unknown };
    if (s.user !== userId || typeof s.path !== "string") return null;
    // Same-site paths only ("/x", never "//other.site").
    if (!s.path.startsWith("/") || s.path.startsWith("//") || s.path === "/") return null;
    return worthRemembering(s.path.split("?")[0]) ? s.path : null;
  } catch {
    return null;
  }
}
