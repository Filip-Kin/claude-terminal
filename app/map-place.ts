// Where the things fixed on the screen over the map stand, so that they lie on nothing that matters: the
// pinned project name and the small new-chat box. Pure; screen px from the top left of the map.
import type { Box } from "./map-labels";

export type Rect = { left: number; top: number; right: number; bottom: number };
const over = (a: Rect, b: Rect): number => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
const covers = (r: Rect, b: Box): boolean => {
  if (!b.round) return over(r, { left: b.x0, top: b.y0, right: b.x1, bottom: b.y1 }) > 0;
  const x = (b.x0 + b.x1) / 2, y = (b.y0 + b.y1) / 2;
  return Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom)) < (b.x1 - b.x0) / 2;
};

// The pinned name: at the first of `tops` (centred) where it lies on nothing; null: nowhere, it is not shown.
export function titleSpot(screen: number, pill: { w: number; h: number }, tops: readonly number[], there: readonly Box[]): number | null {
  const left = (screen - pill.w) / 2;
  return tops.find((top) => there.every((b) => b.alpha < 0.2 || !covers({ left, top, right: left + pill.w, bottom: top + pill.h }, b))) ?? null;
}

const EDGE = 12, HEAD = 60, STEP = 20; // the room left at the edges, and under the controls at the top
// A box of this size on the screen: at the bottom right where that covers nothing in `avoid`, else in the
// other bottom corner, else at the free place highest up (clear of an on-screen keyboard), else where it
// covers least.
export function placeBox(screen: { w: number; h: number }, box: { w: number; h: number }, avoid: readonly Rect[]): { left: number; top: number } {
  const edge = box.w > screen.w - 2 * EDGE ? 0 : EDGE, right = Math.max(0, screen.w - box.w - edge), bottom = Math.max(0, screen.h - box.h - edge);
  const spots = [{ left: right, top: bottom }, { left: Math.min(edge, right), top: bottom }];
  for (let top = Math.min(HEAD, bottom); top <= bottom; top += STEP) for (let left = right; left >= edge; left -= STEP) spots.push({ left, top });
  let best = spots[0], least = Infinity;
  for (const s of spots) {
    const covered = avoid.reduce((sum, a) => sum + over({ ...s, right: s.left + box.w, bottom: s.top + box.h }, a), 0);
    if (!covered) return s;
    if (covered < least) { least = covered; best = s; }
  }
  return best;
}
