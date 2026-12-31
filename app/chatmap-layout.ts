// The chat map's geometry (app/chatmap.tsx): the force-directed cluster, the view (pan and zoom, and what
// each zoom level shows) and the message lines. It works on objects and links (map-model.ts); what a kind
// looks like is map-kinds.ts's to say.
import { kindOf, linkOf, AGENT_H, AGENT_W, HUB_H, HUB_W, PANEL_H, PANEL_W, type Level, type Look } from "./map-kinds";
import type { MapEvent, MapLink, MapObject, MapStatus } from "./map-model";
export type Point = { x: number; y: number };
export type View = { x: number; y: number; k: number }; // x, y: the scene point at the top left of the screen
export type Size = { w: number; h: number };
export type Rect = Point & Size; // x, y: the top left corner
export const BODY_GAP = 18;
export const K_MIN = 0.02, K_MAX = 3;

// #region graph
// The map is a force-directed cluster: a hub per project, its chats and notes held to it (and a chat to the
// chat that started it) by springs, everything pushed apart by the size of the box it is drawn as. Each
// project settles by itself, then the projects settle against each other. Nothing is random and nothing
// moves on screen while it settles: the same input gives the same places.
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export function boundsOf(rects: Rect[]): Rect {
  if (!rects.length) return { x: 0, y: 0, w: 0, h: 0 };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rects) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
const seedOf = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0) / 4294967296; };

export type Body = { key: string; w: number; h: number; gap?: number; pin?: Point }; // pin and positions: the centre, from the hub
export type Spring = [string, string]; // two bodies, or a body and the hub
type Dot = { x: number; y: number; w: number; h: number; q: number; gap: number; fixed: boolean };

// Pushes two overlapping boxes apart along the shorter way out; false: they do not overlap.
function part(a: Dot, b: Dot): boolean {
  const dx = b.x - a.x, dy = b.y - a.y;
  const gap = Math.max(a.gap, b.gap), ox = (a.w + b.w) / 2 + gap - Math.abs(dx), oy = (a.h + b.h) / 2 + gap - Math.abs(dy);
  if (ox <= 0.01 || oy <= 0.01 || (a.fixed && b.fixed)) return false;
  const sa = a.fixed ? 0 : b.fixed ? 1 : 0.5, sb = 1 - sa;
  if (ox < oy) { const push = (dx < 0 ? -1 : 1) * ox; a.x -= push * sa; b.x += push * sb; }
  else { const push = (dy < 0 ? -1 : 1) * oy; a.y -= push * sa; b.y += push * sb; }
  return true;
}
const touches = (a: Dot, b: Dot) => Math.abs(b.x - a.x) < (a.w + b.w) / 2 && Math.abs(b.y - a.y) < (a.h + b.h) / 2;

// One project: its hub at 0,0. Every link is a spring, so what has more links sits nearer the middle.
// `from`: where the bodies were, so a change moves little. A pinned body stays.
// The place a hub itself takes; one with meters takes their panel too.
export const hubSize = (o: Pick<MapObject, "kind" | "detail">): Size =>
  (kindOf(o.kind).rows && o.detail?.rows?.length ? { w: PANEL_W, h: PANEL_H } : { w: HUB_W, h: HUB_H });
export function settleCluster(hub: string, bodies: Body[], springs: Spring[] = [], from: ReadonlyMap<string, Point> = new Map(), size: Size = { w: HUB_W, h: HUB_H }): { at: Map<string, Point>; r: number } {
  const index = new Map([[hub, 0], ...bodies.map((b, i): [string, number] => [b.key, i + 1])]);
  const ties = springs.flatMap(([a, b]) => { const i = index.get(a), j = index.get(b); return i !== undefined && j !== undefined && i !== j ? [[i, j] as const] : []; });
  const dots: Dot[] = [{ x: 0, y: 0, w: size.w, h: size.h, q: 60, gap: BODY_GAP, fixed: true }, ...bodies.map((b, i) => {
    const turn = i * 2.399963 + seedOf(b.key), out = 170 + 46 * Math.sqrt(i); // golden angle: an even first spread
    const start = b.pin ?? from.get(b.key) ?? { x: Math.cos(turn) * out * 1.3, y: Math.sin(turn) * out };
    return { x: start.x, y: start.y, w: b.w, h: b.h, q: Math.sqrt(b.w * b.h) / 2, gap: b.gap ?? BODY_GAP, fixed: !!b.pin };
  })];
  const n = dots.length, ticks = from.size ? 80 : 220;
  for (let t = 0; t < ticks; t++) {
    const alpha = 1 - t / ticks;
    for (const [i, j] of ties) {
      const a = dots[i], b = dots[j], dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
      const pull = ((d - (a.q + b.q) * 0.9 - 40) / d) * 0.05 * alpha;
      if (!a.fixed) { a.x += dx * pull; a.y += dy * pull; }
      if (!b.fixed) { b.x -= dx * pull; b.y -= dy * pull; }
    }
    for (const a of dots) if (!a.fixed) { a.x -= a.x * 0.012 * alpha; a.y -= a.y * 0.016 * alpha; } // a weak, even gravity
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const a = dots[i], b = dots[j], dx = b.x - a.x, dy = b.y - a.y, d2 = Math.max(400, dx * dx + dy * dy);
      const push = (a.q * b.q * 0.9 * alpha) / (d2 * Math.sqrt(d2));
      if (!a.fixed) { a.x -= dx * push; a.y -= dy * push; }
      if (!b.fixed) { b.x += dx * push; b.y += dy * push; }
      part(a, b);
    }
  }
  for (let pass = 0, moved = true; moved && pass < 120; pass++) {
    moved = false;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (part(dots[i], dots[j])) moved = true;
  }
  // a crowd that will not give way: the later body walks outwards to free room
  for (let i = 1; i < n; i++) {
    const a = dots[i];
    if (a.fixed || !dots.slice(0, i).some((b) => touches(a, b))) continue;
    const turn = Math.atan2(a.y, a.x);
    for (let d = Math.hypot(a.x, a.y); dots.slice(0, i).some((b) => touches(a, b)); d += 24) { a.x = Math.cos(turn) * d; a.y = Math.sin(turn) * d; }
  }
  const at = new Map(bodies.map((b, i) => [b.key, { x: dots[i + 1].x, y: dots[i + 1].y }]));
  const r = Math.max(0, ...dots.map((d) => Math.hypot(Math.abs(d.x) + d.w / 2, Math.abs(d.y) + d.h / 2)));
  return { at, r };
}

export const HUB_GAP = 90;
export type HubIn = { id: string; r: number; hot: number; members: Point[] }; // members: centres, from the hub
// The projects on the plane: busy ones first and so nearest the middle, then by size. Each takes the free
// place nearest to where it was (`from`), else to the middle, in the screen's shape. No two overlap, and
// every member stays nearer its own hub than any other.
export function settleHubs(items: HubIn[], aspect: number, from: ReadonlyMap<string, Point> = new Map()): Map<string, Point> {
  const a = clamp(aspect, 0.4, 2.5), out = new Map<string, Point>(), placed: (HubIn & Point)[] = [];
  const own = (p: HubIn & Point, other: Point) => p.members.every((m) => Math.hypot(m.x, m.y) < Math.hypot(p.x + m.x - other.x, p.y + m.y - other.y));
  const order = [...items].sort((p, q) => q.hot - p.hot || q.r - p.r || p.id.localeCompare(q.id));
  for (const c of order) {
    const free = (x: number, y: number) => placed.every((p) => {
      const d = Math.hypot(p.x - x, p.y - y);
      return d >= p.r + c.r + HUB_GAP && (d > 2 * Math.max(p.r, c.r) || (own(p, { x, y }) && own({ ...c, x, y }, p)));
    });
    const want = from.get(c.id) ?? { x: 0, y: 0 }, turn0 = seedOf(c.id) * 2 * Math.PI;
    let spot: Point | null = free(want.x, want.y) ? want : null;
    for (let d = 50; !spot; d += 50) { // ellipses of the screen's shape, outwards
      const rx = d * Math.sqrt(a), ry = d / Math.sqrt(a), steps = Math.ceil((2 * Math.PI * Math.max(rx, ry)) / 110);
      for (let i = 0; i < steps && !spot; i++) {
        const t = turn0 + (2 * Math.PI * i) / steps, x = want.x + rx * Math.cos(t), y = want.y + ry * Math.sin(t);
        if (free(x, y)) spot = { x, y };
      }
    }
    placed.push({ ...c, ...spot });
    out.set(c.id, spot);
  }
  return out;
}

export type Disc = Point & { r: number }; // x, y: the centre
export type Cluster = { id: string; hot: number; count: number; bodies: Body[]; springs: Spring[]; hub?: Size }; // count: members not dimmed
export type GraphLayout = { hubs: Map<string, Disc>; at: Map<string, Point> }; // at: top left corners

export const attention = (status: MapStatus | undefined): boolean => status === "waiting" || status === "ready";
// How an object is drawn at a level; null: not at this one. One that wants attention shows from the mid
// level even if its kind waits for the near one.
export function lookAt(o: Pick<MapObject, "kind" | "status"> & { awake?: boolean }, level: Level): Look | null {
  const k = kindOf(o.kind), look = k[level] ?? (level === "mid" && attention(o.status) ? k.near ?? null : null);
  return look?.shape === "window" && !look.always && o.awake === false && k.mid ? k.mid : look;
}
export const AWAKE_MS = 10 * 60_000;
// Does it deserve a window now: it works, waits or has a result, or a person writes to it and it is open. Once
// awake it stays so for AWAKE_MS after the last of that (`last`), so a worker between two turns does not jump.
export function awake(o: Pick<MapObject, "id" | "status" | "direct">, last: Map<string, number>, now: number): boolean {
  if (o.status === "busy" || attention(o.status)) { last.set(o.id, now); return true; }
  if (o.direct && o.status !== "off") return true;
  return now - (last.get(o.id) ?? -Infinity) < AWAKE_MS;
}
// Each object's line: the highest-ranking link into it.
export function topLinks(links: MapLink[]): Map<string, MapLink> {
  const out = new Map<string, MapLink>();
  for (const l of links) { const had = out.get(l.to); if (!had || linkOf(l.kind).rank > linkOf(had.kind).rank) out.set(l.to, l); }
  return out;
}
// An object and everything one wire away from it: what lights up when it is pointed at.
export function neighbours(id: string, wires_: { from: string; to: string }[]): Set<string> {
  const out = new Set([id]);
  for (const w of wires_) { if (w.from === id) out.add(w.to); if (w.to === id) out.add(w.from); }
  return out;
}
// The card that stands for each object at the mid level (itself when shown): a tree of folding links deeper
// than one folds into its parent. Only links within one group count.
export function folded(objects: Pick<MapObject, "id" | "group">[], links: MapLink[]): Map<string, string> {
  const group = new Map(objects.map((o) => [o.id, o.group]));
  const up = new Map(links.filter((l) => linkOf(l.kind).folds && group.get(l.from) === group.get(l.to)).map((l) => [l.to, l.from]));
  return foldTree(objects.map((o) => ({ id: o.id, parent: up.get(o.id) ?? null })));
}
// What a level draws of each hub and its members. Weight plays no part: it never moves anything.
export function clustersFor(level: Level, objects: MapObject[], links: MapLink[], hot: ReadonlyMap<string, number> = new Map(), pins: ReadonlyMap<string, Point> = new Map()): Cluster[] {
  const members = new Map<string, MapObject[]>(), shownAs = level === "mid" ? folded(objects, links) : null;
  for (const o of objects) if (o.group) members.set(o.group, [...(members.get(o.group) ?? []), o]);
  return objects.filter((o) => !o.group).map((hub) => {
    const mine = members.get(hub.id) ?? [];
    const bodies = mine.flatMap((o): Body[] => {
      const look = lookAt(o, level);
      return !look || (shownAs && shownAs.get(o.id) !== o.id) ? [] : [{ key: o.id, w: look.w, h: look.h, ...(look.gap ? { gap: look.gap } : {}), ...(pins.has(o.id) ? { pin: pins.get(o.id) } : {}) }];
    });
    const here = new Set([hub.id, ...bodies.map((b) => b.key)]);
    const springs = links.flatMap((l): Spring[] => (here.has(l.from) && here.has(l.to) ? [[l.from, l.to]] : []));
    return { id: hub.id, hot: hot.get(hub.id) ?? 0, count: mine.filter((o) => !o.dim).length, bodies, springs, hub: hubSize(hub) };
  });
}
// A hub's size at the far level, and the radius its glowing node is drawn at when it weighs most.
export const farRadius = (count: number): number => 300 + 70 * Math.sqrt(count);
export const nodeRadius = (count: number): number => farRadius(count) * 0.55;

// The places for one level, warm-started from the layout on screen.
export function layoutGraph(clusters: Cluster[], level: Level, aspect: number, prev?: GraphLayout): GraphLayout {
  const parts = clusters.map((c) => {
    const hub = prev?.hubs.get(c.id), from = new Map<string, Point>();
    if (hub) for (const b of c.bodies) { const p = prev!.at.get(b.key); if (p) from.set(b.key, { x: p.x + b.w / 2 - hub.x, y: p.y + b.h / 2 - hub.y }); }
    const s = level === "far" ? { at: new Map<string, Point>(), r: farRadius(c.count) } : settleCluster(c.id, c.bodies, c.springs, from, c.hub);
    return { ...c, at: s.at, r: level === "far" ? s.r : Math.max(s.r, 220) };
  });
  // the old arrangement, grown or shrunk to the new sizes
  const sizes = parts.filter((p) => prev?.hubs.has(p.id));
  const grow = sizes.length ? sizes.reduce((sum, p) => sum + p.r, 0) / sizes.reduce((sum, p) => sum + prev!.hubs.get(p.id)!.r, 0) : 1;
  const mid = sizes.length ? { x: sizes.reduce((sum, p) => sum + prev!.hubs.get(p.id)!.x, 0) / sizes.length, y: sizes.reduce((sum, p) => sum + prev!.hubs.get(p.id)!.y, 0) / sizes.length } : { x: 0, y: 0 };
  const from = new Map(sizes.map((p) => { const h = prev!.hubs.get(p.id)!; return [p.id, { x: (h.x - mid.x) * grow, y: (h.y - mid.y) * grow }]; }));
  const spots = settleHubs(parts.map((p) => ({ id: p.id, r: p.r, hot: p.hot, members: [...p.at.values()] })), aspect, from);
  const out: GraphLayout = { hubs: new Map(), at: new Map() };
  for (const p of parts) {
    const c = spots.get(p.id)!;
    out.hubs.set(p.id, { x: c.x, y: c.y, r: p.r });
    for (const b of p.bodies) { const q = p.at.get(b.key)!; out.at.set(b.key, { x: c.x + q.x - b.w / 2, y: c.y + q.y - b.h / 2 }); }
  }
  return out;
}
// The layout moved as a whole so that what was nearest `point` stays where it is: the view does not jump.
export function anchored(next: GraphLayout, prev: GraphLayout | undefined, point: Point): GraphLayout {
  if (!prev) return next;
  let best: { d: number; dx: number; dy: number } | null = null;
  const offer = (old: Point, now: Point | undefined) => {
    const d = Math.hypot(old.x - point.x, old.y - point.y);
    if (now && (!best || d < best.d)) best = { d, dx: old.x - now.x, dy: old.y - now.y };
  };
  for (const [id, h] of prev.hubs) offer(h, next.hubs.get(id));
  for (const [key, p] of prev.at) offer(p, next.at.get(key));
  const shift = best as { dx: number; dy: number } | null;
  if (!shift) return next;
  const move = <T extends Point>(m: Map<string, T>) => new Map([...m].map(([k, p]) => [k, { ...p, x: p.x + shift.dx, y: p.y + shift.dy }]));
  return { hubs: move(next.hubs), at: move(next.at) };
}
export const discRect = (c: Disc): Rect => ({ x: c.x - c.r, y: c.y - c.r, w: 2 * c.r, h: 2 * c.r });

// #endregion

// #region levels
export const K_MID = 0.3, K_NEAR = 0.75, K_HYST = 0.05;
// A level is left downwards only K_HYST under the zoom that entered it, so a pinch at the edge does not flicker.
export function levelFor(k: number, prev: Level | null): Level {
  if (k >= K_NEAR - (prev === "near" ? K_HYST : 0)) return "near";
  return k >= K_MID - (prev === "mid" || prev === "near" ? K_HYST : 0) ? "mid" : "far";
}

// "waiting": it needs an answer. "ready": a chat a person wrote in has finished and nobody has read it.
const URGENCY: MapStatus[] = ["waiting", "ready", "busy", "idle", "off"];
// A finished result of an object a person writes to is "ready" until it is read; the page knows what was read.
export function statusOf(o: Pick<MapObject, "status" | "direct" | "at" | "open">, unread: (chat: string, at: number) => boolean = () => false): MapStatus {
  const s = o.status ?? "off";
  if (s === "waiting" || s === "busy") return s;
  return o.direct && o.at != null && o.open && unread(o.open.chat, o.at) ? "ready" : s;
}
export const mostUrgent = (all: MapStatus[]): MapStatus => URGENCY.find((s) => all.includes(s)) ?? "off";
// What a hub's ring comes from: a member that waits, else the newest finished one.
export function causeOf<T extends { status: MapStatus; at?: number }>(all: T[]): T | null {
  const of = (s: MapStatus) => all.filter((c) => c.status === s).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];
  return of("waiting") ?? of("ready") ?? null;
}

// At the mid level a worker tree deeper than one folds: chat -> the card that stands for it (itself when
// shown). Parents outside the list count as none.
export function foldTree(nodes: { id: string; parent: string | null }[]): Map<string, string> {
  const parent = new Map(nodes.map((n) => [n.id, n.parent]));
  return new Map(nodes.map((n) => {
    const chain = [n.id];
    for (let p = n.parent; p && parent.has(p) && !chain.includes(p); p = parent.get(p)) chain.push(p);
    return [n.id, chain.length > 2 ? chain[chain.length - 2] : n.id];
  }));
}

export type TailLine = { key: number; text: string };
// The window's lines with stable keys, so that only a line that is new slides in. The new list is the old
// one moved up by some lines; its newest line may still be growing.
export function carryKeys(prev: TailLine[], next: string[]): TailLine[] {
  let shift = prev.length, best = 0;
  for (let s = 0; s < prev.length; s++) {
    let same = 0;
    for (let i = 0; i < next.length && s + i < prev.length; i++) if (prev[s + i].text === next[i]) same++;
    if (same > best) { best = same; shift = s; }
  }
  if (!best && prev.length === 1 && next.length === 1) shift = 0; // one line, growing
  let key = prev.length ? prev[prev.length - 1].key : 0;
  return next.map((text, i) => ({ text, key: prev[shift + i]?.key ?? ++key }));
}
// #endregion

// #region view
// Zoom by `factor` with the scene point under screen point (sx, sy) staying there.
export function zoomAt(v: View, sx: number, sy: number, factor: number): View {
  const k = clamp(v.k * factor, K_MIN, K_MAX);
  return { x: v.x + sx / v.k - sx / k, y: v.y + sy / v.k - sy / k, k };
}
export const PAD = { side: 8, top: 56, bottom: 48 }; // room for the close button and the counts
// The view that centres a rectangle, as large as fits between `min` and `max` zoom.
export function fitRect(r: Rect, size: Size, min = K_MIN, max = 1): View {
  const tall = size.h - PAD.top - PAD.bottom;
  const k = clamp(Math.min((size.w - 2 * PAD.side) / (r.w || 1), tall / (r.h || 1)), Math.max(min, K_MIN), Math.min(max, K_MAX));
  return { x: r.x + r.w / 2 - size.w / 2 / k, y: r.y + r.h / 2 - (PAD.top + tall / 2) / k, k };
}
// Part of the way from one view to another: the zoom evenly by ratio, the screen's centre evenly by distance.
export function between(a: View, b: View, t: number, size: Size): View {
  if (t >= 1) return b;
  const k = a.k * Math.pow(b.k / a.k, t), mid = (v: View) => ({ x: v.x + size.w / 2 / v.k, y: v.y + size.h / 2 / v.k });
  const p = mid(a), q = mid(b);
  return { x: p.x + (q.x - p.x) * t - size.w / 2 / k, y: p.y + (q.y - p.y) * t - size.h / 2 / k, k };
}
// #endregion

// #region message lines
export const WINDOW_MS = 60 * 60_000;
export type Wire = { key: string; a: string; b: string; back: boolean; ts: number; count: number };
// One line per pair that sent something. `back`: the newest went from b to a.
export function wires(events: MapEvent[]): Wire[] {
  const out = new Map<string, Wire>();
  for (const e of events) {
    if (e.from === e.to) continue;
    const [a, b] = e.from < e.to ? [e.from, e.to] : [e.to, e.from], key = `${a} ${b}`, back = e.from === b;
    const l = out.get(key) ?? { key, a, b, back, ts: 0, count: 0 };
    l.count++;
    if (e.ts >= l.ts) { l.ts = e.ts; l.back = back; }
    out.set(key, l);
  }
  return [...out.values()];
}
// What came in since the last answer: newer than the newest one seen. `seen` null is the first answer,
// which is history and does not pulse.
export function newEvents(events: MapEvent[], seen: number | null, now: number): { fresh: MapEvent[]; seen: number } {
  return { fresh: seen === null ? [] : events.filter((e) => e.ts > seen), seen: Math.max(seen ?? now, ...events.map((e) => e.ts)) };
}

// Where the line from a box's centre towards `to` leaves the box.
function border(c: Point, to: Point, box: Size): Point {
  const dx = to.x - c.x, dy = to.y - c.y;
  if (!dx && !dy) return c;
  const t = Math.min(dx ? box.w / 2 / Math.abs(dx) : Infinity, dy ? box.h / 2 / Math.abs(dy) : Infinity, 1);
  return { x: c.x + dx * t, y: c.y + dy * t };
}
// A curve between two centres, bowed to one side so it does not cover the tree's own line. `edge` cuts it
// at the shape it starts or ends in.
function curve(a: Point, b: Point, back: boolean, edgeA: (to: Point) => Point, edgeB: (to: Point) => Point, bow?: number): { d: string; mid: Point } {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  bow ??= clamp(len * 0.15, 28, 240);
  const c = { x: (a.x + b.x) / 2 - ((b.y - a.y) / len) * bow, y: (a.y + b.y) / 2 + ((b.x - a.x) / len) * bow };
  const s = edgeA(c), e = edgeB(c);
  const [from, to] = back ? [e, s] : [s, e];
  return { d: `M${from.x} ${from.y}Q${c.x} ${c.y} ${to.x} ${to.y}`, mid: { x: 0.25 * s.x + 0.5 * c.x + 0.25 * e.x, y: 0.25 * s.y + 0.5 * c.y + 0.25 * e.y } };
}
// Between two cards (top left corners).
export function messageCurve(pa: Point, pb: Point, back: boolean, box: Size = { w: AGENT_W, h: AGENT_H }): { d: string; mid: Point } {
  const a = { x: pa.x + box.w / 2, y: pa.y + box.h / 2 }, b = { x: pb.x + box.w / 2, y: pb.y + box.h / 2 };
  return curve(a, b, back, (to) => border(a, to, box), (to) => border(b, to, box));
}
// Between two circles, rim to rim.
export function discCurve(a: Disc, b: Disc, back: boolean): { d: string; mid: Point } {
  const rim = (c: Disc) => (to: Point): Point => { const len = Math.hypot(to.x - c.x, to.y - c.y) || 1; return { x: c.x + ((to.x - c.x) / len) * c.r, y: c.y + ((to.y - c.y) / len) * c.r }; };
  // bowed by the open space between the rims: a bow from the centres' distance loops back between near circles
  return curve(a, b, back, rim(a), rim(b), clamp((Math.hypot(b.x - a.x, b.y - a.y) - a.r - b.r) * 0.2, 0, 160));
}
// #endregion
