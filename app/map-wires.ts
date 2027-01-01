// Wires as things to read and to tap: which one a point is on, which end a tap goes to, and the names written
// along the wires of what is selected. Worked out from the same curves the light layer (map-fx.ts) draws.
import { along, stubOf, stubStops, STUB_PX, type Cover, type Curve, type Wire } from "./map-fx";
import type { Box } from "./map-labels";
import type { Point, Size, View } from "./chatmap-layout";

export const HIT_MOUSE = 12, HIT_TOUCH = 20; // px round the curve
const STEPS = 32, SEEN = 0.02, EDGE = 8;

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
// A name along a wire. `d`: the line it is written on, in screen px, left to right so it is never upside down.
export type Along = { key: string; wire: string; end: string; text: string; d: string; alpha: number };

export const CHAR_PX = 7.4; // a letter of the 12px face the names are written in
const LEAD = 12, LINE_STEPS = 96;
const BELOW = 22; // px from a wire to a name written under it
const SLIDE = 12; // px between the places tried along a wire
const PROBE = 7; // half the height of a name, and of each square of it that is tested
const ABOVE = 8; // px from a wire to the middle of the name written on it
// Whether text written from `a` towards `b` would stand on its head: then it is written from `b`'s side.
export const flipped = (a: Point, b: Point): boolean => b.x < a.x - 0.5 || (Math.abs(b.x - a.x) <= 0.5 && b.y > a.y);

// The part of a wire that can be written on, from its start: on the screen, and drawn.
function run(q: Curve, most: number, size: Size): { p: Point; s: number }[] {
  const out = [{ p: q.a, s: 0 }];
  for (let i = 1; i <= LINE_STEPS; i++) {
    const p = along(q, (most * i) / LINE_STEPS), last = out[out.length - 1];
    if (p.x < EDGE || p.y < EDGE || p.x > size.w - EDGE || p.y > size.h - EDGE) break;
    out.push({ p, s: last.s + Math.hypot(p.x - last.p.x, p.y - last.p.y) });
  }
  return out;
}
const pointAt = (line: readonly { p: Point; s: number }[], s: number): Point => {
  let i = 1;
  while (i < line.length - 1 && line[i].s < s) i++;
  const a = line[i - 1], b = line[i], t = Math.max(0, Math.min(1, (s - a.s) / (b.s - a.s || 1)));
  return { x: a.p.x + (b.p.x - a.p.x) * t, y: a.p.y + (b.p.y - a.p.y) * t };
};
const flip = (q: Curve): Curve => ({ a: q.b, c: q.c, b: q.a });

// Where a name of `wide` px would lie from `start` along `line`, `under` px below it: the line it is written
// on, left to right, and the squares its letters cover.
function placed(line: readonly { p: Point; s: number }[], start: number, wide: number, under: number): { points: Point[]; boxes: Box[] } {
  const n = Math.max(12, Math.ceil(wide / PROBE));
  const on = Array.from({ length: n + 1 }, (_, i) => pointAt(line, start + (wide * i) / n));
  const ordered = flipped(on[0], on[n]) ? on.reverse() : on;
  const dx = ordered[n].x - ordered[0].x, dy = ordered[n].y - ordered[0].y, long = Math.hypot(dx, dy) || 1, down = { x: -dy / long, y: dx / long };
  const points = ordered.map((p) => ({ x: p.x + down.x * under, y: p.y + down.y * under }));
  const boxes = points.map((p, i): Box => {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(n, i + 1)], l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const x = p.x + ((b.y - a.y) / l) * ABOVE, y = p.y - ((b.x - a.x) / l) * ABOVE; // the letters stand over their line
    return { x0: x - PROBE, y0: y - PROBE, x1: x + PROBE, y1: y + PROBE, alpha: 1 };
  });
  return { points, boxes };
}
function meets(n: Box, b: Box): boolean {
  if (!b.round) return n.x0 < b.x1 && b.x0 < n.x1 && n.y0 < b.y1 && b.y0 < n.y1;
  const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
  return Math.hypot(Math.max(n.x0 - cx, 0, cx - n.x1), Math.max(n.y0 - cy, 0, cy - n.y1)) < (b.x1 - b.x0) / 2;
}

// The names along the wires of what is selected (`mine`: its side of a wire) and along the wire pointed at.
// A name is written whole or not at all: on the first stretch of its wire, from the selected end, where all of
// it is clear of the windows, of `blocked` (cards, other objects and their names) and of the other wire names.
// `kept`: the share of its wire at which each name stood, tried first, so that it does not move about.
// `straight`: on a straight line over the name's own length instead of the curve.
export function alongNames(wires: readonly Wire[], covers: readonly Cover[], v: View, size: Size, mine: (id: string) => boolean,
  names: (id: string) => EndName | undefined, hot?: string | null, straight = false, blocked: readonly Box[] = [], kept?: Map<string, number>): Along[] {
  const cover = new Map(covers.map((c) => [c.id, c]));
  // what is selected has branches in several projects: each branch's name says which (three wires reading "main")
  const branch = (id: string) => id.startsWith("branch:");
  const repos = new Set(wires.flatMap((w) => {
    const a = mine(w.from), b = mine(w.to), far = a ? w.to : w.from;
    return a !== b && branch(far) ? [names(far)?.group ?? ""] : [];
  }));
  const called = (id: string, e: EndName) => {
    const project = repos.size > 1 && branch(id) ? names(e.group)?.label : undefined;
    return project ? `${project} · ${e.label}` : e.label;
  };
  const found = wires.flatMap((w) => {
    const a = mine(w.from), b = mine(w.to), pointed = wireKey(w) === hot;
    if (a === b && !pointed) return [];
    if (Math.max(w.alphaA, w.alphaB) < SEEN && !pointed) return [];
    const end = b && !a ? w.from : w.to, named = names(end), other = names(end === w.to ? w.from : w.to);
    if (!named) return [];
    const otherId = end === w.to ? w.from : w.to;
    const label = a === b && other ? `${called(otherId, other)} → ${called(end, named)}` : called(end, named);
    const q = onScreenCurve(w.curve, v), from = end === w.to ? q : flip(q), ends = drawnEnds(w, q, v.k, cover);
    return [{ w, end, label, from, most: pointed ? 1 : ends[end === w.to ? 0 : 1] >= 0.5 ? 1 : ends[end === w.to ? 0 : 1], rank: (pointed ? 100 : 0) + named.rank }];
  }).sort((x, y) => y.rank - x.rank || x.end.localeCompare(y.end));
  // the names are drawn with their wires, under the windows
  const windows: Box[] = covers.filter((c) => (c.form ?? 1) >= 0.5).map((c): Box => ({ x0: (c.x - v.x) * v.k, y0: (c.y - v.y) * v.k, x1: (c.x + c.w - v.x) * v.k, y1: (c.y + c.h - v.y) * v.k, alpha: 1 }));
  const there = [...windows, ...blocked], taken: Box[] = [];
  const out: Along[] = [], written = new Set<string>();
  for (const f of found) {
    if (written.has(f.end + "\n" + f.label)) continue; // two wires to one end (holds it, and used it) are named once
    const line = run(f.from, f.most, size), long = line[line.length - 1].s, wide = f.label.length * CHAR_PX + 10;
    const last = long - wide - 6; // the latest it can start
    if (last < LEAD) continue;
    const xs = line.map((q) => q.p.x), ys = line.map((q) => q.p.y), reach = BELOW + ABOVE + PROBE;
    const around: Box = { x0: Math.min(...xs) - reach, y0: Math.min(...ys) - reach, x1: Math.max(...xs) + reach, y1: Math.max(...ys) + reach, alpha: 1 };
    const near = there.filter((b) => meets(around, { ...b, round: false }));
    const key = wireKey(f.w), was = kept?.get(key);
    const starts = Array.from({ length: Math.floor((last - LEAD) / SLIDE) + 1 }, (_, i) => LEAD + i * SLIDE);
    starts.push(last);
    const tries: [number, number][] = [0, BELOW].flatMap((under) => starts.map((start): [number, number] => [start, under]));
    // under its wire where no place over it is free: wires that leave one end side by side stay within a name's height
    if (was !== undefined) tries.unshift([Math.min(last, Math.max(LEAD, Math.abs(was) * long)), was < 0 ? BELOW : 0]);
    for (const [start, under] of tries) {
      const { points, boxes } = placed(line, start, wide, under);
      if (boxes.some((n) => near.some((b) => meets(n, b)) || taken.some((t) => meets(n, t)))) continue;
      taken.push(...boxes); written.add(f.end + "\n" + f.label);
      kept?.set(key, (under ? -1 : 1) * (start / long));
      const used = straight ? [points[0], points[points.length - 1]] : points;
      out.push({ key, wire: key, end: f.end, text: f.label, d: "M" + used.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join("L"), alpha: 1 });
      break;
    }
  }
  return out;
}
