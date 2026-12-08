import { Hono } from "hono";
import type { AppContext } from "../env";
import { checkChallenges } from "../lib/challenges";
import { currentUser } from "../lib/currentUser";

// This month's three challenges and how far you've got (the feed card).
// Opening it also hands out any Chieve you've reached but not been given yet.
export const challenges = new Hono<AppContext>();

challenges.get("/", async (c) => {
  const { page } = await checkChallenges(c.env.DB, currentUser(c).id);
  return c.json(page);
});
