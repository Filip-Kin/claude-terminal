// What the pointers on the map are doing: one drags the scene or an object, two pinch. A pinch that loses a
// finger is over: what is left moves nothing until every finger is up (or a second one lands again).
import type { Point } from "./chatmap-layout";
import { TAP_PX } from "./map-tap";

// at: every pointer down, where it is now. spent: a pinch lost a finger. pinched: no tap comes of it.
export type Gesture = { at: Map<number, Point>; node: string | null; start: Point; origin: Point; moved: boolean; pinched: boolean; spent: boolean };
export type Move =
  | { do: "none" }
  | { do: "pinch"; from: Point; to: Point; factor: number } // from, to: the two fingers' middle before and after
  | { do: "pan"; dx: number; dy: number }                   // screen pixels
  | { do: "drag"; node: string; dx: number; dy: number };   // screen pixels from where it was pressed

export const pressed = (id: number, p: Point, node: string | null, origin: Point): Gesture => ({ at: new Map([[id, p]]), node, start: p, origin, moved: false, pinched: false, spent: false });
export function joined(g: Gesture, id: number, p: Point): void {
  g.at.set(id, p);
  g.pinched = true;
  g.node = null;
}
export function moved(g: Gesture, id: number, p: Point): Move {
  const was = g.at.get(id);
  if (!was) return { do: "none" };
  g.at.set(id, p); // always: a finger that joins later pairs with where this one is, not where it was
  if (g.at.size > 1) {
    const [a, b] = g.at.keys(); // the first two pinch: a third moves nothing
    if (id !== a && id !== b) return { do: "none" };
    const other = g.at.get(id === a ? b : a)!;
    const d0 = Math.hypot(was.x - other.x, was.y - other.y), d1 = Math.hypot(p.x - other.x, p.y - other.y);
    return { do: "pinch", from: { x: (was.x + other.x) / 2, y: (was.y + other.y) / 2 }, to: { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 }, factor: d0 > 0 ? d1 / d0 : 1 };
  }
  if (g.spent || (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < TAP_PX)) return { do: "none" };
  const from = g.moved ? was : g.start;
  g.moved = true;
  return g.node ? { do: "drag", node: g.node, dx: p.x - g.start.x, dy: p.y - g.start.y } : { do: "pan", dx: p.x - from.x, dy: p.y - from.y };
}
// true: that was the last one, the gesture is over.
export function lifted(g: Gesture, id: number): boolean {
  if (!g.at.delete(id)) return false;
  if (g.pinched) g.spent = true;
  return g.at.size === 0;
}
// A wheel step zooms the map unless what is under it scrolls that way itself. `root`: the map.
type Boxed = { scrollTop: number; scrollHeight: number; clientHeight: number; parentElement: Boxed | null };
export function wheelZooms(target: Boxed | null, root: Boxed, dy: number, scrolls: (el: Boxed) => boolean): boolean {
  for (let el = target; el && el !== root; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight + 1 || !scrolls(el)) continue;
    if (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return false;
  }
  return true;
}
