// Wires as things to read and to tap: which one a point is on, which end a tap goes to, and the names written
// where a wire leaves the screen. Worked out from the same curves the light layer (map-fx.ts) draws.
import { along, stubOf, stubStops, STUB_PX, type Cover, type Curve, type Wire } from "./map-fx";
import { clearOf, nameSize, type Box } from "./map-labels";
import { smooth } from "./map-zoom";
import type { Point, Size, View } from "./chatmap-layout";

export const HIT_MOUSE = 12, HIT_TOUCH = 20; // px round the curve
const STEPS = 32, SEEN = 0.02, EDGE = 12, TOP = 58, FOOT = 56, ASIDE = 14, FAR_PX: [number, number] = [8, 140], MOST = 4, MOST_NARROW = 3;

export const wireKey = (w: Pick<Wire, "from" | "to">): string => `${w.from}>${w.to}`;
const onScreenCurve = (q: Curve, v: View): Curve => {
  const p = (a: Point) => ({ x: (a.x - v.x) * v.k, y: (a.y - v.y) * v.k });
  return { a: p(q.a), c: p(q.c), b: p(q.b) };
};
// How far from each end a wire is drawn, as a share of it: 0.5 each while it is whole.
function drawnEnds(w: Wire, q: Curve, k: number, covers: ReadonlyMap<string, Cover>): [number, number] {
  const len = (id: string) => { const c = covers.get(id); return STUB_PX + (c ? (Math.min(c.w, c.h) / 2) * (c.form ?? 1) * k : 0); };
  const a = len(w.from), b = len(w.to);
  return stubStops(q, a, b, w.stub ?? 0, 1, 1).glow < 0.5 ? [stubOf(q, a), stubOf(q, b)] : [0.5, 0.5];
}
function toSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y, t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
// The wire drawn nearest the screen point `p`, within `tol` px; null: none.
export function hitWire(wires: readonly Wire[], covers: readonly Cover[], v: View, p: Point, tol: number): Wire | null {
  const cover = new Map(covers.map((c) => [c.id, c]));
  let best: Wire | null = null, near = tol;
  for (const w of wires) {
    if (Math.max(w.alphaA, w.alphaB) < SEEN) continue;
    const q = onScreenCurve(w.curve, v);
    // the curve lies inside the box of its three points
    if (p.x < Math.min(q.a.x, q.b.x, q.c.x) - near || p.x > Math.max(q.a.x, q.b.x, q.c.x) + near || p.y < Math.min(q.a.y, q.b.y, q.c.y) - near || p.y > Math.max(q.a.y, q.b.y, q.c.y) + near) continue;
    const [head, tail] = drawnEnds(w, q, v.k, cover);
    let was = q.a;
    for (let i = 1; i <= STEPS; i++) {
      const u = i / STEPS, at = along(q, u), mid = u - 0.5 / STEPS;
      if (mid <= head || mid >= 1 - tail) { const d = toSegment(p, was, at); if (d <= near) { near = d; best = w; } }
      was = at;
    }
  }
  return best;
}
const inView = (p: Point, size: Size) => p.x >= 0 && p.y >= 0 && p.x <= size.w && p.y <= size.h;
const beyond = (p: Point, size: Size) => Math.hypot(Math.max(0, -p.x, p.x - size.w), Math.max(0, -p.y, p.y - size.h));
// Which end a tap on a wire goes to: the one further from the middle of the screen; with both on it, the one
// further from the tap.
export function flyEnd(w: Wire, v: View, size: Size, tap: Point): string {
  const q = onScreenCurve(w.curve, v), from = inView(q.a, size) && inView(q.b, size) ? tap : { x: size.w / 2, y: size.h / 2 };
  return Math.hypot(q.a.x - from.x, q.a.y - from.y) > Math.hypot(q.b.x - from.x, q.b.y - from.y) ? w.from : w.to;
}

export type EndName = { label: string; rank: number; group: string }; // rank: how much it asks to be named
export type Tag = { key: string; wire: string; end: string; x: number; y: number; alpha: number }; // x, y: its centre on screen
export const tagWidth = (label: string): number => nameSize(label.length, 12).w + 26; // the glyph and padding

// The centre of a name beside the wire, `u` of the way along it, held on the screen.
function beside(q: Curve, u: number, w: number, size: Size): Point {
  const p = along(q, u), r = along(q, Math.min(1, u + 0.02)), l = along(q, Math.max(0, u - 0.02));
  let nx = -(r.y - l.y), ny = r.x - l.x;
  const len = Math.hypot(nx, ny) || 1;
  if (ny > 0) { nx = -nx; ny = -ny; } // above the wire
  const aside = ASIDE + Math.abs(nx / len) * (w / 2 - ASIDE); // a steep wire needs the name's width, not its height
  return { x: Math.max(w / 2 + 6, Math.min(size.w - w / 2 - 6, p.x + (nx / len) * aside)), y: Math.max(TOP, Math.min(size.h - FOOT, p.y + (ny / len) * aside)) };
}
const boxOf = (c: Point, w: number, alpha: number): Box => ({ x0: c.x - w / 2, y0: c.y - 10, x1: c.x + w / 2, y1: c.y + 10, alpha });
// How far along from `a` a wire stays on the screen, away from its edges, no further than `most`.
function leaves(q: Curve, most: number, size: Size): number {
  let last = 0;
  for (let i = 1; i <= 64; i++) {
    const u = (most * i) / 64, p = along(q, u);
    if (p.x < EDGE || p.y < TOP || p.x > size.w - EDGE || p.y > size.h - FOOT) break;
    last = u;
  }
  return last;
}
const flip = (q: Curve): Curve => ({ a: q.b, c: q.c, b: q.a });

// The names for the wires that leave the screen, a handful at most, the most wanted first; each gives way to
// what is on the screen already (`taken`) and to the names before it. `skip`: a project named at the top.
export function edgeTags(wires: readonly Wire[], covers: readonly Cover[], v: View, size: Size, narrow: boolean,
  names: (id: string) => EndName | undefined, taken: readonly Box[], skip?: string): Tag[] {
  const cover = new Map(covers.map((c) => [c.id, c]));
  const found: (Tag & { rank: number; w: number })[] = [];
  for (const w of wires) {
    const alpha = Math.max(w.alphaA, w.alphaB);
    if (alpha < SEEN) continue;
    const q = onScreenCurve(w.curve, v), a = inView(q.a, size), b = inView(q.b, size);
    if (a === b) continue;
    const end = a ? w.to : w.from, named = names(end), nearName = names(a ? w.from : w.to);
    if (!named || end === skip) continue;
    const near = a ? q : flip(q), ends = drawnEnds(w, q, v.k, cover), most = ends[a ? 0 : 1] >= 0.5 ? 1 : ends[a ? 0 : 1];
    const u = leaves(near, most, size), width = tagWidth(named.label), at = beside(near, u * 0.85, width, size);
    const share = smooth(...FAR_PX, beyond(near.b, size));
    if (share < 0.02) continue;
    const rank = named.rank + (nearName && nearName.group !== named.group ? 0.5 : 0) + Math.min(0.4, alpha);
    found.push({ key: end, wire: wireKey(w), end, ...at, alpha: share, rank, w: width });
  }
  // one name per far end, the best wire to it
  found.sort((a, b) => b.rank - a.rank || a.end.localeCompare(b.end));
  const one = found.filter((t, i) => found.findIndex((o) => o.end === t.end) === i);
  const shares = clearOf(one.map((t) => boxOf(t, t.w, t.alpha)), taken);
  return one.flatMap((t, i): Tag[] => (t.alpha * shares[i] >= 0.02 ? [{ key: t.key, wire: t.wire, end: t.end, x: t.x, y: t.y, alpha: t.alpha * shares[i] }] : [])).slice(0, narrow ? MOST_NARROW : MOST);
}
// Both ends of the wire pointed at, named where they are, or where the wire leaves the screen.
export function endTags(w: Wire, v: View, size: Size, names: (id: string) => EndName | undefined): Tag[] {
  const q = onScreenCurve(w.curve, v);
  return ([[w.from, q], [w.to, flip(q)]] as const).flatMap(([end, curve]): Tag[] => {
    const named = names(end);
    if (!named) return [];
    const u = inView(curve.a, size) ? Math.min(0.12, leaves(curve, 1, size)) : 0.5;
    return [{ key: "hot " + end, wire: wireKey(w), end, ...beside(curve, u, tagWidth(named.label), size), alpha: 1 }];
  });
}
