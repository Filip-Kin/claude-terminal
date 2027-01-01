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
const LEAD = 12, SHORTEST = 36, LINE_STEPS = 96;
const BELOW = 22; // px from a wire to a name written under it
const HIDDEN_MOST = 0.5; // of a name: more of it under a window than this and it is not there to be read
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

// The names along the wires of what is selected (`mine`: its side of a wire) and along the wire pointed at.
// Each starts just off the selected end; one that would lie on another moves further along, or is left out.
// `straight`: on a straight line over the name's own length instead of the curve.
export function alongNames(wires: readonly Wire[], covers: readonly Cover[], v: View, size: Size, mine: (id: string) => boolean,
  names: (id: string) => EndName | undefined, hot?: string | null, straight = false): Along[] {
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
  // the names are drawn with their wires, under the windows: one takes a place where it can be read
  const windows: Box[] = covers.filter((c) => (c.form ?? 1) >= 0.5).map((c): Box => ({ x0: (c.x - v.x) * v.k, y0: (c.y - v.y) * v.k, x1: (c.x + c.w - v.x) * v.k, y1: (c.y + c.h - v.y) * v.k, alpha: 1 }));
  const hidden = (boxes: readonly Box[]) => boxes.filter((b) => { const x = (b.x0 + b.x1) / 2, y = (b.y0 + b.y1) / 2; return windows.some((w) => x > w.x0 && x < w.x1 && y > w.y0 && y < w.y1); }).length / boxes.length;
  const taken: Box[] = [];
  const out: Along[] = [], written = new Set<string>();
  for (const f of found) {
    if (written.has(f.end + "\n" + f.label)) continue; // two wires to one end (holds it, and used it) are named once
    const line = run(f.from, f.most, size), long = line[line.length - 1].s, room = long - LEAD - 6;
    if (room < SHORTEST) continue; // the far end's own name is right there
    const chars = Math.floor((room - 10) / CHAR_PX);
    const text = f.label.length <= chars ? f.label : f.label.slice(0, Math.max(1, chars - 1)) + "…", wide = text.length * CHAR_PX + 10;
    // Wires that leave one end side by side (a process to its chat and to that chat's project) stay within a
    // name's height of each other all along: where no place above is free, the name goes under its wire.
    const starts = [LEAD, LEAD + wide * 0.55, LEAD + wide + 12];
    for (let s = LEAD + wide * 1.5 + 12; s + wide <= long; s += wide / 2) starts.push(s); // the visible stretch may be further on
    const places = [0, BELOW].flatMap((u) => starts.map((s) => [s, u])).filter(([start]) => start + wide <= long).map(([start, under]) => {
      const on = Array.from({ length: 13 }, (_, i) => pointAt(line, start + (wide * i) / 12));
      const back = flipped(on[0], on[on.length - 1]), ordered = back ? [...on].reverse() : on;
      const dx = ordered[12].x - ordered[0].x, dy = ordered[12].y - ordered[0].y, long_ = Math.hypot(dx, dy) || 1;
      const points = ordered.map((p) => ({ x: p.x - (dy / long_) * under, y: p.y + (dx / long_) * under }));
      const boxes = points.map((p): Box => ({ x0: p.x - 6, y0: p.y - 15, x1: p.x + 6, y1: p.y, alpha: 1 }));
      return { points, boxes, hidden: hidden(boxes) };
    }).filter((p) => p.hidden <= HIDDEN_MOST && !p.boxes.some((n) => taken.some((t) => n.x0 < t.x1 && t.x0 < n.x1 && n.y0 < t.y1 && t.y0 < n.y1)));
    // in the clear where it can be, else partly under a window
    const place = places.find((p) => p.hidden === 0) ?? places[0];
    if (place) {
      const { points, boxes } = place;
      taken.push(...boxes); written.add(f.end + "\n" + f.label);
      const used = straight ? [points[0], points[points.length - 1]] : points;
      out.push({ key: wireKey(f.w), wire: wireKey(f.w), end: f.end, text, d: "M" + used.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join("L"), alpha: 1 });
    }
  }
  return out;
}
