import { describe, expect, it } from "vitest";
import { launchTarget, worthRemembering } from "../src/lib/lastPageRules";
import { cleanSaved, oneOf } from "../src/lib/viewState";

describe("cleanSaved", () => {
  const initial = { kind: "snacks", period: "all", category: "" };
  it("uses the default when nothing was saved", () => {
    expect(cleanSaved(undefined, initial)).toEqual(initial);
  });
  it("keeps saved fields of the right type", () => {
    expect(cleanSaved({ kind: "people", period: "week", category: "crisps" }, initial)).toEqual({
      kind: "people",
      period: "week",
      category: "crisps",
    });
  });
  it("fills in fields added since it was saved, and drops odd ones", () => {
    expect(cleanSaved({ kind: "people", period: 7, old: true }, initial)).toEqual({ kind: "people", period: "all", category: "" });
  });
  it("lets a validity check reset an unknown value", () => {
    const valid = (v: typeof initial) => ["week", "month", "all"].includes(v.period);
    expect(cleanSaved({ period: "decade" }, initial, valid)).toEqual(initial);
  });
  it("handles plain values and nothing-open settings", () => {
    expect(cleanSaved("rating", "recent")).toBe("rating");
    expect(cleanSaved(3, "recent")).toBe("recent");
    expect(cleanSaved("saved", null, oneOf<string | null>("saved", null))).toBe("saved");
    expect(cleanSaved("bogus", null, oneOf<string | null>("saved", null))).toBe(null);
    expect(cleanSaved(null, "x" as string | null)).toBe(null);
  });
});

describe("launchTarget", () => {
  const saved = (path: string, user = "u1") => JSON.stringify({ user, path });
  it("goes back to the last screen when the app opens on the feed", () => {
    expect(launchTarget("/", saved("/boards"), "u1")).toBe("/boards");
    expect(launchTarget("/", saved("/checkin?edit=abc"), "u1")).toBe("/checkin?edit=abc");
  });
  it("leaves links and notifications alone", () => {
    expect(launchTarget("/snack/x", saved("/boards"), "u1")).toBeNull();
    expect(launchTarget("/?ref=abc", saved("/boards"), "u1")).toBeNull();
  });
  it("ignores another account's page", () => {
    expect(launchTarget("/", saved("/admin/users", "u2"), "u1")).toBeNull();
  });
  it("ignores nothing saved, the feed, odd values and one-off steps", () => {
    expect(launchTarget("/", null, "u1")).toBeNull();
    expect(launchTarget("/", saved("/"), "u1")).toBeNull();
    expect(launchTarget("/", "not json", "u1")).toBeNull();
    expect(launchTarget("/", saved("//evil.example"), "u1")).toBeNull();
    expect(launchTarget("/", saved("https://evil.example"), "u1")).toBeNull();
    expect(launchTarget("/", saved("/join/abc"), "u1")).toBeNull();
    expect(worthRemembering("/welcome")).toBe(false);
  });
});
