import { useState } from "react";

// Screen settings (tabs, filters, which board is showing) are remembered on
// this device, so closing the app and opening it again puts everything back
// exactly as it was. Each screen's defaults only apply the very first time.
//
// Two layers:
//  - `memory` (a Map) answers instantly while the app is open, so moving
//    between screens never touches storage on the way in.
//  - localStorage keeps a copy that survives the app being closed, the phone
//    restarting, or an update being installed.

const PREFIX = "crunchd.view.";
const memory = new Map<string, unknown>();

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
const storage = () => (globalThis as { localStorage?: KeyValueStore }).localStorage;

/**
 * Turn whatever was saved into something safe to show, or the default.
 *
 * Saved settings can be from an older version of the app (a field added since,
 * a tab renamed), so they're never trusted as-is:
 *  - An object setting keeps each saved field only if it has the same type as
 *    the default's field; missing or odd fields get the default.
 *  - A plain value must have the same type as the default (null is allowed
 *    either way round, for "nothing open" settings).
 *  - `valid`, when given, has the final say (e.g. "period is week, month or all").
 */
export function cleanSaved<T>(saved: unknown, initial: T, valid?: (v: T) => boolean): T {
  if (saved === undefined) return initial;
  let value: unknown = saved;
  if (isPlainObject(initial)) {
    if (!isPlainObject(saved)) return initial;
    const merged: Record<string, unknown> = { ...initial };
    for (const [k, def] of Object.entries(initial)) {
      if (k in saved && typeof saved[k] === typeof def) merged[k] = saved[k];
    }
    value = merged;
  } else if (!(saved === null || initial === null || typeof saved === typeof initial)) {
    return initial;
  }
  return !valid || valid(value as T) ? (value as T) : initial;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function read<T>(key: string, initial: T, valid?: (v: T) => boolean): T {
  if (memory.has(key)) return memory.get(key) as T;
  let saved: unknown;
  try {
    const raw = storage()?.getItem(PREFIX + key);
    if (raw != null) saved = JSON.parse(raw);
  } catch {
    // Storage blocked or a garbled value: just use the default.
  }
  const value = cleanSaved(saved, initial, valid);
  memory.set(key, value);
  return value;
}

function write(key: string, value: unknown) {
  memory.set(key, value);
  try {
    storage()?.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // Storage blocked (some private browsing): remembered until the app closes.
  }
}

/**
 * Like useState, but remembered on this device under `key`.
 * `valid` rejects saved values the screen can't show (unknown tab names etc.).
 */
export function useViewState<T>(
  key: string,
  initial: T,
  valid?: (v: T) => boolean,
): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => read(key, initial, valid));
  const update = (next: T | ((prev: T) => T)) =>
    setValue((prev) => {
      const v = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      write(key, v);
      return v;
    });
  return [value, update];
}

/** A `valid` check for settings that must be one of a fixed list. */
export const oneOf =
  <T>(...allowed: T[]) =>
  (v: T) =>
    allowed.includes(v);
