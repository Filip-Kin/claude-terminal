// Where a tap on empty space starts a new chat, and which objects a search text finds.
import type { MapObject } from "./map-model";
import type { Disc, Point } from "./chatmap-layout";

export const TAP_MS = 300;
// The hub whose light the point is in, the closest to its centre where two overlap; else `home`.
export function hubUnder(p: Point, hubs: Iterable<[string, Disc]>, home: string | null): string | null {
  let best: { id: string; near: number } | null = null;
  for (const [id, h] of hubs) { const near = Math.hypot(p.x - h.x, p.y - h.y) / h.r; if (near <= 1 && (!best || near < best.near)) best = { id, near }; }
  return best?.id ?? home;
}
// What the search text names, hubs first. Under two characters it names nothing.
export function matching(objects: readonly MapObject[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  return [...objects].sort((a, b) => Number(!!a.group) - Number(!!b.group)).filter((o) => o.label.toLowerCase().includes(q)).map((o) => o.id);
}
