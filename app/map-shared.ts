// The map's places are the same on every device: the server's win over this one's, and what has none there
// is placed here once and sent (map-places.ts). A hub's key is its id, a member's is its hub's and its own,
// so one that moves to another project is placed anew there.
import type { GraphLayout } from "./chatmap-layout";

export type Spot = [number, number];
export type Shared = { v: number; places: Record<string, Spot> };
type Thing = { id: string; group?: string };

export const placeKey = (o: Thing): string => (o.group ? `${o.group}/${o.id}` : o.id);

// What the layout is to start from: this page's own last one, overlaid with what the server holds.
export function withShared(mine: GraphLayout | undefined, shared: Shared | null, objects: readonly Thing[]): GraphLayout | undefined {
  if (!shared) return mine;
  const out: GraphLayout = { hubs: new Map(mine?.hubs), at: new Map(mine?.at), mem: new Map(mine?.mem) };
  const fixed = new Set<string>();
  out.fixed = fixed;
  for (const o of objects) {
    const p = shared.places[placeKey(o)];
    if (!p) continue;
    if (o.group) { out.mem!.set(o.id, { x: p[0], y: p[1] }); if (!out.at.has(o.id)) out.at.set(o.id, { x: 0, y: 0 }); }
    else { out.hubs.set(o.id, { x: p[0], y: p[1], r: out.hubs.get(o.id)?.r ?? 0 }); fixed.add(o.id); }
  }
  return out;
}
// The places of `layout` the server does not have yet. `skip`: moved by hand on this page.
export function unsent(layout: GraphLayout, shared: Shared, objects: readonly Thing[], skip: ReadonlySet<string> = new Set()): Record<string, Spot> {
  const out: Record<string, Spot> = {};
  for (const o of objects) {
    const key = placeKey(o), p = o.group ? layout.mem?.get(o.id) : layout.hubs.get(o.id);
    if (p && !skip.has(o.id) && !shared.places[key]) out[key] = [p.x, p.y];
  }
  return out;
}

// The side of its project's disc a pinned card stands on while the circle is closed: the one with more room
// between it and the other projects, chosen by whoever places it first and kept with the places.
export const sideKey = (o: Thing): string => placeKey(o) + "|side";
export function freeSide(hubs: ReadonlyMap<string, { x: number; y: number }>, own: string): 1 | -1 {
  const h = hubs.get(own);
  if (!h) return 1;
  const room = (side: 1 | -1) => Math.min(Infinity, ...[...hubs].flatMap(([id, o]) => (id !== own && (o.x - h.x) * side > 0 ? [Math.hypot(o.x - h.x, (o.y - h.y) * 2)] : [])));
  return room(-1) > room(1) ? -1 : 1;
}
export function cardSides(hubs: ReadonlyMap<string, { x: number; y: number }>, shared: Shared | null, cards: readonly Thing[]): { sides: Map<string, 1 | -1>; unsent: Record<string, Spot> } {
  const sides = new Map<string, 1 | -1>(), unsent: Record<string, Spot> = {};
  for (const o of cards) {
    const had = shared?.places[sideKey(o)];
    const side = had ? (had[0] < 0 ? -1 : 1) : freeSide(hubs, o.group ?? "");
    sides.set(o.id, side);
    if (!had && hubs.has(o.group ?? "")) unsent[sideKey(o)] = [side, 0];
  }
  return { sides, unsent };
}
