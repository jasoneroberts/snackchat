import { describe, expect, it } from "vitest";
import { attributesFor } from "../shared/catalogue";
import {
  type Candidate,
  closestFavourite,
  effectiveTastes,
  learnTastes,
  likeWeight,
  matchScore,
  rankMatches,
  readPreferences,
} from "../worker/lib/explore";

describe("matchScore", () => {
  it("is 100% when the snack's averages are exactly your taste", () => {
    expect(matchScore({ flavour: 4, salt: 5 }, { flavour: 4, salt: 5, sweet: 1 })).toBe(1);
  });

  it("is 0% when every slider is at the opposite end", () => {
    expect(matchScore({ salt: 5, sweet: 1 }, { salt: 1, sweet: 5 })).toBe(0);
  });

  it("averages the gaps: one point off on each of two sliders is 75%", () => {
    expect(matchScore({ flavour: 4, salt: 4 }, { flavour: 3, salt: 5 })).toBe(0.75);
  });

  it("ignores sliders you don't mind about", () => {
    expect(matchScore({ flavour: 5, salt: 5 }, { flavour: 5, salt: 5, sweet: 5, value: 1 })).toBe(1);
  });

  it("needs two sliders in common, so one lucky match can't win", () => {
    expect(matchScore({ flavour: 5, salt: 5, sweet: 1 }, { flavour: 5 })).toBeNull();
    expect(matchScore({ flavour: 5, salt: 5, sweet: 1 }, { flavour: 5, sweet: 2 })).toBeCloseTo(1 - 0.5 / 4);
  });

  it("works with a single preference when that's all you set", () => {
    expect(matchScore({ sweet: 5 }, { sweet: 4, salt: 1 })).toBe(0.75);
  });

  it("can't score anything without preferences", () => {
    expect(matchScore({}, { flavour: 3, salt: 3 })).toBeNull();
  });
});

describe("rankMatches", () => {
  const prefs = { flavour: 5, salt: 5, sweet: 1 };
  const snacks: Candidate[] = [
    { id: "chocolate", prefs, averages: { flavour: 3, salt: 1, sweet: 5 }, rating: 4.5 },
    { id: "vinegar", prefs, averages: { flavour: 5, salt: 5, sweet: 1 }, rating: 3.5 },
    { id: "cheese", prefs, averages: { flavour: 4, salt: 4, sweet: 1 }, rating: 4 },
    { id: "unrated", prefs, averages: {}, rating: 5 },
  ];

  it("puts the closest match first and drops snacks it can't score", () => {
    expect(rankMatches(snacks).map((s) => s.id)).toEqual(["vinegar", "cheese", "chocolate"]);
  });

  it("breaks a tie with the better-rated snack", () => {
    const tied = [
      { id: "a", prefs, averages: { flavour: 5, salt: 5 }, rating: 3 },
      { id: "b", prefs, averages: { flavour: 5, salt: 5 }, rating: 4.2 },
    ];
    expect(rankMatches(tied).map((s) => s.id)).toEqual(["b", "a"]);
  });

  it("matches each snack on your taste for its own type", () => {
    const hotCrisps = { flavour: 5, spice: 5, crunch: 5 };
    const mildChocolate = { flavour: 3, sweet: 5, melt: 5 };
    const ranked = rankMatches([
      { id: "takis", prefs: hotCrisps, averages: { flavour: 5, spice: 5, crunch: 4 }, rating: 3 },
      { id: "dairy-milk", prefs: mildChocolate, averages: { flavour: 3, sweet: 5, melt: 5 }, rating: 3 },
      { id: "ready-salted", prefs: hotCrisps, averages: { flavour: 2, spice: 1, crunch: 3 }, rating: 5 },
    ]);
    expect(ranked.map((s) => s.id)).toEqual(["dairy-milk", "takis", "ready-salted"]);
  });
});

describe("readPreferences", () => {
  const crisps = attributesFor("crisps").map((a) => a.key);

  it("keeps 1-5 values for the type's sliders and drops blanks and other keys", () => {
    expect(readPreferences({ flavour: 4, salt: null, spice: 5, grease: 1, melt: 5 }, crisps)).toEqual({ flavour: 4, spice: 5, grease: 1 });
  });

  it("only takes a type's own sliders: no spice for chocolate", () => {
    const chocolate = attributesFor("chocolate").map((a) => a.key);
    expect(readPreferences({ spice: 5, melt: 4, rich: 5 }, chocolate)).toEqual({ melt: 4, rich: 5 });
  });

  it("rejects anything off the scale", () => {
    expect(readPreferences({ flavour: 6 }, crisps)).toBeNull();
    expect(readPreferences({ flavour: 2.5 }, crisps)).toBeNull();
    expect(readPreferences({ flavour: "4" }, crisps)).toBeNull();
    expect(readPreferences(null, crisps)).toBeNull();
  });
});

describe("learnTastes", () => {
  const c = (snackId: string, overall: number, attributes: Record<string, number>, category = "crisps") => ({
    snackId,
    category,
    overall,
    attributes,
  });

  it("weighs each check-in by how much you liked it", () => {
    expect(likeWeight(5)).toBe(2.5);
    expect(likeWeight(3)).toBe(0.5);
    expect(likeWeight(2.5)).toBe(0);
    expect(likeWeight(1)).toBe(0);
  });

  it("is the liked-weighted average of your sliders, per type", () => {
    // 5 stars (weight 2.5) at salt 5, 3 stars (weight 0.5) at salt 2:
    // (2.5*5 + 0.5*2) / 3 = 4.5
    const tastes = learnTastes([c("a", 5, { salt: 5, crunch: 4 }), c("b", 3, { salt: 2, crunch: 4 })]);
    expect(tastes.crisps).toEqual({ salt: 4.5, crunch: 4 });
  });

  it("ignores snacks you didn't enjoy", () => {
    const tastes = learnTastes([c("a", 4, { salt: 5 }), c("b", 4, { salt: 5 }), c("c", 1, { salt: 1 })]);
    expect(tastes.crisps).toEqual({ salt: 5 });
  });

  it("needs two liked check-ins with sliders before guessing a type", () => {
    expect(learnTastes([c("a", 5, { salt: 5 }), c("b", 5, {})])).toEqual({});
    expect(learnTastes([c("a", 5, { salt: 5 }), c("b", 2, { salt: 1 })])).toEqual({});
  });

  it("keeps each type separate", () => {
    const tastes = learnTastes([
      c("a", 5, { spice: 5 }),
      c("b", 5, { spice: 5 }),
      c("x", 5, { spice: 1 }, "chocolate"),
      c("y", 5, { spice: 1 }, "chocolate"),
    ]);
    expect(tastes).toEqual({ crisps: { spice: 5 }, chocolate: { spice: 1 } });
  });

  it("only averages a slider over the check-ins that rated it", () => {
    const tastes = learnTastes([c("a", 5, { salt: 4, crunch: 5 }), c("b", 3, { salt: 4 })]);
    expect(tastes.crisps).toEqual({ salt: 4, crunch: 5 });
  });
});

describe("effectiveTastes", () => {
  it("uses sliders you set over learned ones, and learned ones for other types", () => {
    const set = { crisps: { salt: 1 } };
    const learned = { crisps: { salt: 5 }, chocolate: { sweet: 4 } };
    expect(effectiveTastes(set, learned)).toEqual({ crisps: { salt: 1 }, chocolate: { sweet: 4 } });
  });
});

describe("closestFavourite", () => {
  const favs = [
    { id: "vinegar", name: "Salt and Vinegar", category: "crisps", averages: { salt: 5, tang: 5, crunch: 4 } },
    { id: "cheese", name: "Cheese and Onion", category: "crisps", averages: { salt: 3, tang: 2, crunch: 4 } },
    { id: "dairy", name: "Dairy Milk", category: "chocolate", averages: { salt: 5, tang: 5, crunch: 4 } },
  ];

  it("picks the favourite of the same type with the most alike bars", () => {
    expect(closestFavourite({ category: "crisps", averages: { salt: 4.6, tang: 4.8, crunch: 4 } }, favs)).toEqual({
      id: "vinegar",
      name: "Salt and Vinegar",
    });
  });

  it("gives no reason when nothing is alike enough", () => {
    expect(closestFavourite({ category: "crisps", averages: { salt: 1, tang: 5, crunch: 1 } }, favs)).toBeNull();
  });

  it("never reaches across snack types", () => {
    expect(closestFavourite({ category: "nuts", averages: { salt: 5, tang: 5, crunch: 4 } }, favs)).toBeNull();
  });
});
