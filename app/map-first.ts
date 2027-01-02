// The first view of a narrow upright screen (a phone). The places and their directions are the desktop's; only
// the zoom and where it looks differ: what asks or works and its nearest neighbours fill the width, the rest
// is reached by panning, and Fit still shows all of it.
import { boundsOf, fitScene, type Point, type Size } from "./chatmap-layout";
import type { MapStatus } from "./map-model";

// #region which projects
export type FirstHub = { id: string; x: number; y: number; status: MapStatus; weight: number; count: number };
export const NEIGHBOURS = 2, HEAVIEST = 3;
const CALLS: ReadonlyMap<MapStatus, number> = new Map([["waiting", 0], ["busy", 1], ["ready", 2]]); // the most urgent first
// What calls, the most urgent first, then the heavier; with nothing calling, the heaviest.
export function firstSeeds(hubs: readonly FirstHub[]): FirstHub[] {
  const ranked = [...hubs].sort((a, b) => (CALLS.get(a.status) ?? 3) - (CALLS.get(b.status) ?? 3) || b.weight - a.weight || b.count - a.count || (a.id < b.id ? -1 : 1));
  const calling = ranked.filter((h) => CALLS.has(h.status));
  return calling.length ? calling : ranked.slice(0, HEAVIEST);
}
// The same data gives the same answer, in whatever order it comes: every tie goes by id.
export function firstHubs(hubs: readonly FirstHub[]): string[] {
  const byId = [...hubs].sort((a, b) => (a.id < b.id ? -1 : 1));
  const seeds = firstSeeds(byId);
  const out = new Set(seeds.map((h) => h.id));
  for (const s of seeds) {
    const near = byId.filter((h) => h.id !== s.id).sort((a, b) => Math.hypot(a.x - s.x, a.y - s.y) - Math.hypot(b.x - s.x, b.y - s.y));
    for (const h of near.slice(0, NEIGHBOURS)) out.add(h.id);
  }
  return [...out].sort();
}
// #endregion

// #region where it looks
export const FIRST_ZOOM = 1.5; // never further out than this many times what Fit shows
// The zoom that shows things FIRST_ZOOM times as far apart as Fit does, at most `max`. Far out the map spreads as
// it is zoomed out, so the camera's zoom alone says nothing: `seen` is that zoom times the spread, and only rises.
export function zoomFloor(seen: (k: number) => number, fit: number, max: number): number {
  const want = FIRST_ZOOM * seen(fit);
  if (seen(max) <= want) return max;
  let lo = fit, hi = max;
  for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (seen(mid) < want) lo = mid; else hi = mid; }
  return hi;
}
export const FIRST_ROOM = { x: 48, y: 36 }; // px round a mark: its name and pill
// x, y: the scene point in the middle of the screen.
export type Aim = Point & { k: number };
// `at`: where every project stands at a zoom. `size`: of the room a fitted view has. `floor`: the furthest out a
// first view goes (zoomFloor), `max`: the closest it comes. What calls and its neighbours where they fit; else what calls alone, in the
// middle of them; else the most urgent project in the middle, with of the rest what that shows. At the map's
// edge it stands off the middle by as much as keeps the screen on the map: no half of it empty.
export function firstAim(hubs: readonly FirstHub[], at: (k: number) => ReadonlyMap<string, Point>, size: Size, floor: number, max: number): Aim {
  const seeds = firstSeeds(hubs);
  const around = (ids: readonly string[]) => (k: number) => {
    const places = at(k);
    return boundsOf(ids.flatMap((id) => { const p = places.get(id); return p ? [{ x: p.x - FIRST_ROOM.x / k, y: p.y - FIRST_ROOM.y / k, w: (2 * FIRST_ROOM.x) / k, h: (2 * FIRST_ROOM.y) / k }] : []; }));
  };
  const middle = (ids: readonly string[], k: number): Aim => { const r = around(ids)(k); return { x: r.x + r.w / 2, y: r.y + r.h / 2, k }; };
  const all = firstHubs(hubs), whole = fitScene(around(all), size, max).k;
  if (whole >= floor) return middle(all, whole);
  const calling = seeds.map((h) => h.id);
  if (fitScene(around(calling), size, max).k >= floor) return middle(calling, floor);
  const aim = middle(calling.slice(0, 1), floor), map = around(hubs.map((h) => h.id))(floor);
  const onMap = (v: number, from: number, long: number, screen: number) => (long <= screen ? from + long / 2 : Math.min(from + long - screen / 2, Math.max(from + screen / 2, v)));
  return { x: onMap(aim.x, map.x, map.w, size.w / floor), y: onMap(aim.y, map.y, map.h, size.h / floor), k: floor };
}
// #endregion
