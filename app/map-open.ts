// Which circles are open: only what is looked at costs anything. Zoomed in, at most MOST circles (projects and
// machines; and, by the same rule, stacks) have their members built and drawn: the one picked or written in,
// the one that holds the middle of the screen, then the one with most of the screen. Every other one is its mark.
import type { Point, Size, View } from "./chatmap-layout";

export const MOST = 2;
// A circle is large enough to be open once it is this much of the screen's short side across, or is zoomed to
// where names are read (a small one would else open very late).
export type Opens = { share: number; k: number };
export const HUB_OPENS: Opens = { share: 0.3, k: 0.42 };
export const STACK_OPENS: Opens = { share: 0.15, k: 0.62 };
const STICK = 1.2; // an open one keeps its place until another has this much more of the screen

// x, y, r: the circle in the world; k: the zoom it is seen at (its project's own measure, map-zoom.ts boost)
export type Ring = Point & { id: string; r: number; k: number };

export function openSet(rings: readonly Ring[], v: View, size: Size, lead: string | null, was: ReadonlySet<string>, opens: Opens): Set<string> {
  const short = Math.min(size.w, size.h), large = (o: Ring) => 2 * o.r * v.k >= opens.share * short || o.k >= opens.k;
  const seen = rings.flatMap((o) => {
    const x = (o.x - v.x) * v.k, y = (o.y - v.y) * v.k, r = o.r * v.k;
    const area = Math.max(0, Math.min(size.w, x + r) - Math.max(0, x - r)) * Math.max(0, Math.min(size.h, y + r) - Math.max(0, y - r));
    return area > 0 && large(o) ? [{ id: o.id, area: area * (was.has(o.id) ? STICK : 1), off: Math.hypot(x - size.w / 2, y - size.h / 2) / Math.max(1, r) }] : [];
  });
  const out = new Set<string>();
  // what is picked stays open wherever the screen goes
  const held = lead === null ? undefined : rings.find((o) => o.id === lead);
  if (held && (large(held) || seen.length)) out.add(held.id);
  const middle = seen.filter((o) => o.off <= 1).sort((a, b) => a.off - b.off)[0];
  if (middle) out.add(middle.id);
  for (const o of [...seen].sort((a, b) => b.area - a.area || (a.id < b.id ? -1 : 1))) {
    if (out.size >= MOST) break;
    out.add(o.id);
  }
  return out;
}

// How much of a member is there. `open`: how far its circle is open; `any`: how far some circle is. While none
// is, a live chat keeps its dot round the mark, as from far out.
export const presence = (live: number, open: number, any: number): number => Math.max(open, live * (1 - any));
