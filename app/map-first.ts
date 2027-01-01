// The first view of a narrow upright screen (a phone). The places and their directions are the desktop's; only
// the zoom and where it looks differ: what asks or works and its nearest neighbours fill the width, the rest
// is reached by panning, and Fit still shows all of it.
import type { MapStatus } from "./map-model";

// #region which projects
export type FirstHub = { id: string; x: number; y: number; status: MapStatus; weight: number; count: number };
export const NEIGHBOURS = 2, HEAVIEST = 3;
const CALLS: ReadonlySet<MapStatus> = new Set(["busy", "waiting", "ready"]);
// The same data gives the same answer, in whatever order it comes: every tie goes by id.
export function firstHubs(hubs: readonly FirstHub[]): string[] {
  const byId = [...hubs].sort((a, b) => (a.id < b.id ? -1 : 1));
  const calling = byId.filter((h) => CALLS.has(h.status));
  const seeds = calling.length ? calling : [...byId].sort((a, b) => b.weight - a.weight || b.count - a.count).slice(0, HEAVIEST);
  const out = new Set(seeds.map((h) => h.id));
  for (const s of seeds) {
    const near = byId.filter((h) => h.id !== s.id).sort((a, b) => Math.hypot(a.x - s.x, a.y - s.y) - Math.hypot(b.x - s.x, b.y - s.y));
    for (const h of near.slice(0, NEIGHBOURS)) out.add(h.id);
  }
  return [...out].sort();
}
// #endregion
