// Where each object of the chat map stands: one set per user, the same on every device. The first place
// sent for an object is its place; no later one changes it. State: claude-app-map-places.json.
import { readFileSync, renameSync, writeFileSync } from "fs";

export type Spot = [number, number];
export type Places = { v: number; places: Record<string, Spot> };
type Kept = Places & { seen: Record<string, number> }; // seen: when its object was last on the map, ms

export const GONE_MS = 30 * 24 * 3_600_000;
const SAVE_SEEN_MS = 24 * 3_600_000, KEY_MAX = 300, KEYS_MAX = 20_000, FAR = 1e7;
const kept = new Map<string, Kept & { saved: number }>();

function load(file: string, now: number): Kept & { saved: number } {
  const had = kept.get(file);
  if (had) return had;
  let read: Kept = { v: 0, places: {}, seen: {} };
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as Kept;
    read = { v: j.v, places: j.places, seen: j.seen ?? {} };
  } catch (e) {
    // a file that cannot be read is not written over
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") { console.error("[map-places] not read:", (e as Error).message); throw e; }
  }
  const out = { ...read, saved: now };
  kept.set(file, out);
  return out;
}
function save(file: string, k: Kept & { saved: number }, now: number): void {
  writeFileSync(file + ".tmp", JSON.stringify({ v: k.v, places: k.places, seen: k.seen }), { mode: 0o600 });
  renameSync(file + ".tmp", file);
  k.saved = now;
}
const spot = (p: unknown): p is Spot => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) < FAR);

export function readMapPlaces(file: string, now = Date.now()): Places {
  const k = load(file, now);
  return { v: k.v, places: k.places };
}
export function addMapPlaces(file: string, incoming: unknown, now = Date.now()): Places {
  const k = load(file, now);
  let added = 0;
  if (incoming && typeof incoming === "object") for (const [key, p] of Object.entries(incoming)) {
    if (key.length > KEY_MAX || !spot(p) || Object.hasOwn(k.places, key) || Object.keys(k.places).length >= KEYS_MAX) continue;
    k.places[key] = [p[0], p[1]];
    k.seen[key] = now;
    added++;
  }
  if (added) { k.v++; save(file, k, now); }
  return { v: k.v, places: k.places };
}
// The objects on the map now: a place whose object has been gone for GONE_MS is let go.
export function seenOnMap(file: string, keys: readonly string[], now = Date.now()): void {
  const k = load(file, now);
  for (const key of keys) if (Object.hasOwn(k.places, key)) k.seen[key] = now;
  const gone = Object.keys(k.places).filter((key) => now - (k.seen[key] ?? now) > GONE_MS);
  for (const key of gone) { delete k.places[key]; delete k.seen[key]; }
  if (gone.length) k.v++;
  if (gone.length || now - k.saved > SAVE_SEEN_MS) save(file, k, now);
}
