// The chat map's geometry (app/chatmap.tsx): the force-directed cluster and the view (pan and zoom). It
// works on objects and links (map-model.ts); what a kind looks like is map-kinds.ts's to say, what a zoom
// does to it map-zoom.ts's.
import { kindOf, linkOf, stackRadius, HUB_H, HUB_W, PANEL_H, PANEL_W, type Look } from "./map-kinds";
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

export type Body = { key: string; w: number; h: number; gap?: number; pin?: Point; near?: string }; // pin and positions: the centre, from the hub. near: the body it starts beside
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
// A hub is a region, not a thing in it: only the numbers of a machine take room at its middle.
export const hubSize = (o: Pick<MapObject, "kind" | "detail">): Size =>
  (kindOf(o.kind).rows && o.detail?.rows?.length ? { w: PANEL_W, h: PANEL_H } : { w: 60, h: 60 });
export function settleCluster(hub: string, bodies: Body[], springs: Spring[] = [], from: ReadonlyMap<string, Point> = new Map(), size: Size = { w: HUB_W, h: HUB_H }): { at: Map<string, Point>; r: number } {
  const index = new Map([[hub, 0], ...bodies.map((b, i): [string, number] => [b.key, i + 1])]);
  const ties = springs.flatMap(([a, b]) => { const i = index.get(a), j = index.get(b); return i !== undefined && j !== undefined && i !== j ? [[i, j] as const] : []; });
  const dots: Dot[] = [{ x: 0, y: 0, w: size.w, h: size.h, q: 60, gap: BODY_GAP, fixed: true }, ...bodies.map((b, i) => {
    const turn = i * 2.399963 + seedOf(b.key), out = 170 + 46 * Math.sqrt(i); // golden angle: an even first spread
    const by = b.near ? bodies.find((o) => o.key === b.near)?.pin : undefined;
    const start = b.pin ?? from.get(b.key) ?? (by ? { x: by.x * 1.15, y: by.y * 1.15 + 20 } : undefined) ?? { x: Math.cos(turn) * out * 1.3, y: Math.sin(turn) * out };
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
export type HubIn = { id: string; r: number; members: Point[] }; // members: centres, from the hub
// The projects on the plane: those that have a place first, then by size. Each takes the free
// place nearest to where it was (`from`), else to the middle, in the screen's shape. No two overlap, and
// every member stays nearer its own hub than any other.
export function settleHubs(items: HubIn[], aspect: number, from: ReadonlyMap<string, Point> = new Map()): Map<string, Point> {
  const a = clamp(aspect, 0.4, 2.5), out = new Map<string, Point>(), placed: (HubIn & Point)[] = [];
  const own = (p: HubIn & Point, other: Point) => p.members.every((m) => Math.hypot(m.x, m.y) < Math.hypot(p.x + m.x - other.x, p.y + m.y - other.y));
  const order = [...items].sort((p, q) => Number(from.has(q.id)) - Number(from.has(p.id)) || q.r - p.r || p.id.localeCompare(q.id));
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

// x, y: the centre, r: the radius, with everything in it out. far: both as it is seen from far out, where
// only the hub, its name and a few dots show.
export type Disc = Point & { r: number; far?: Point & { r: number } };

// #region room by what shows
// Two settled places for the same hubs. Far out every project takes the same room, whatever it holds. Open,
// it takes its own: that layout is the far one with overlapping projects pushed apart, so nothing changes
// sides on the way between them and only what is round a large project moves.
export const FAR_R = 600;
const FAR_WIDE = 1.25; // names are wide: far places stand further apart sideways than up and down
export const farRadius = (id: string): number => Math.round(FAR_R * (0.87 + 0.26 * seedOf(id))); // a little uneven: no grid
export function spreadHubs(items: HubIn[], from: ReadonlyMap<string, Point>): Map<string, Point> {
  const all = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((c) => ({ ...c, ...(from.get(c.id) ?? { x: 0, y: 0 }) }));
  const own = (p: (typeof all)[number], other: Point) => p.members.every((m) => Math.hypot(m.x, m.y) < Math.hypot(p.x + m.x - other.x, p.y + m.y - other.y));
  for (let pass = 0, moved = true; moved && pass < 600; pass++) {
    moved = false;
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
      const a = all[i], b = all[j], d = Math.hypot(b.x - a.x, b.y - a.y);
      const short = a.r + b.r + HUB_GAP - d, mixed = short <= 0.01 && d <= 2 * Math.max(a.r, b.r) && !(own(a, b) && own(b, a));
      if (short <= 0.01 && !mixed) continue;
      moved = true;
      const by = mixed ? 40 : short + 0.5, turn = d > 1 ? Math.atan2(b.y - a.y, b.x - a.x) : seedOf(a.id + b.id) * 2 * Math.PI;
      const sa = (b.r * b.r) / (a.r * a.r + b.r * b.r); // the larger one gives way less
      a.x -= Math.cos(turn) * by * sa; a.y -= Math.sin(turn) * by * sa;
      b.x += Math.cos(turn) * by * (1 - sa); b.y += Math.sin(turn) * by * (1 - sa);
    }
  }
  return new Map(all.map((c) => [c.id, { x: c.x, y: c.y }]));
}
// A hub `t` of the way from its far place to its open one.
export function hubAt(h: Disc, t: number): Point & { r: number } {
  const f = h.far;
  return !f || t >= 1 ? { x: h.x, y: h.y, r: h.r } : { x: f.x + (h.x - f.x) * t, y: f.y + (h.y - f.y) * t, r: f.r + (h.r - f.r) * t };
}
// How far the scene under `p` moves when the hubs go from `t0` to `t1` of the way: what the hubs round it
// do, the nearest counting most. A zoom that adds this keeps what it points at under the pointer.
export function slide(hubs: Iterable<Disc>, p: Point, t0: number, t1: number): Point {
  let x = 0, y = 0, all = 0;
  if (t0 !== t1) for (const h of hubs) {
    const a = hubAt(h, t0), b = hubAt(h, t1), w = 1 / (Math.hypot(p.x - a.x, p.y - a.y) ** 2 + 100 ** 2) ** 2;
    x += w * (b.x - a.x); y += w * (b.y - a.y); all += w;
  }
  return all ? { x: x / all, y: y / all } : { x: 0, y: 0 };
}
// #endregion
export type Cluster = { id: string; bodies: Body[]; springs: Spring[]; hub?: Size };
export type GraphLayout = { hubs: Map<string, Disc>; at: Map<string, Point> }; // at: top left corners

export const attention = (status: MapStatus | undefined): boolean => status === "waiting" || status === "ready";
// The room the layout keeps for an object: its kind's open size, whatever it is doing now, so that a chat
// turning quiet or busy moves nothing.
export const INNER = 0.8; // a subagent inside a chat is drawn this much smaller
const sized = (o: Pick<MapObject, "inner">, l: Look | null): Look | null => (l && o.inner ? { ...l, w: l.w * INNER, h: l.h * INNER, disc: l.disc * INNER, ...(l.gap ? { gap: l.gap * INNER } : {}) } : l);
type Sized = Pick<MapObject, "kind" | "inner" | "sub" | "items" | "detail">;
// how many a stack holds: what the server says, else what it lists
export const stackCount = (o: Pick<MapObject, "sub" | "items" | "detail">): number => parseInt(o.sub ?? "", 10) || o.items?.length || o.detail?.lines?.length || 0;
const filled = (o: Sized, l: Look | null): Look | null => (l?.circle ? { ...l, w: 2 * stackRadius(stackCount(o)), h: 2 * stackRadius(stackCount(o)) } : l);
export const slotOf = (o: Sized): Look | null => { const k = kindOf(o.kind); return filled(o, sized(o, k.full ?? k.node ?? null)); };
// How an object is drawn fully open. A window only while it matters.
export function lookAt(o: Sized & { awake?: boolean }): Look | null {
  const k = kindOf(o.kind), look = k.full ?? k.node ?? null;
  return filled(o, sized(o, look?.shape === "window" && !look.always && o.awake === false && k.node ? k.node : look));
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
export function clustersFor(objects: MapObject[], links: MapLink[], pins: ReadonlyMap<string, Point> = new Map()): Cluster[] {
  // by id: the same things give the same places, whatever order they came in
  const sorted = [...objects].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ties = links.map((l): Spring => [l.from, l.to]).sort((a, b) => `${a[0]} ${a[1]}`.localeCompare(`${b[0]} ${b[1]}`));
  const members = new Map<string, MapObject[]>();
  for (const o of sorted) if (o.group) members.set(o.group, [...(members.get(o.group) ?? []), o]);
  return sorted.filter((o) => !o.group).map((hub) => {
    const bodies = (members.get(hub.id) ?? []).flatMap((o): Body[] => {
      const look = slotOf(o);
      const parent = o.inner ? ties.find((l) => l[1] === o.id && l[0] !== hub.id)?.[0] : undefined; // a subagent starts beside its chat
      return look ? [{ key: o.id, w: look.w, h: look.h, ...(parent ? { near: parent } : {}), ...(look.gap ? { gap: look.gap } : {}), ...(pins.has(o.id) ? { pin: pins.get(o.id) } : {}) }] : [];
    });
    const here = new Set([hub.id, ...bodies.map((b) => b.key)]);
    return { id: hub.id, bodies, springs: ties.filter(([a, b]) => here.has(a) && here.has(b)), hub: hubSize(hub) };
  });
}

// A project's settling, kept while nothing about it changed: a change elsewhere costs nothing here.
export type Settled = Map<string, { sig: string; at: Map<string, Point>; r: number }>;
const sigOf = (c: Cluster): string => JSON.stringify([c.bodies, c.springs, c.hub]);
// What already has a place keeps it, unless something now stands there: those bodies are pinned, the rest
// settle round them.
function held(c: Cluster, prev: GraphLayout): Body[] {
  const hub = prev.hubs.get(c.id);
  if (!hub) return c.bodies;
  const size = c.hub ?? { w: HUB_W, h: HUB_H }, taken: Rect[] = [{ x: -size.w / 2, y: -size.h / 2, ...size }];
  return c.bodies.map((b) => {
    const was = prev.at.get(b.key), pin = b.pin ?? (was ? { x: was.x + b.w / 2 - hub.x, y: was.y + b.h / 2 - hub.y } : undefined);
    if (!pin) return b;
    const box = { x: pin.x - b.w / 2, y: pin.y - b.h / 2, w: b.w, h: b.h };
    if (!b.pin && taken.some((t) => box.x < t.x + t.w - 1 && t.x < box.x + box.w - 1 && box.y < t.y + t.h - 1 && t.y < box.y + box.h - 1)) return b;
    taken.push(box);
    return { ...b, pin };
  });
}
const R_STEP = 100; // a project's radius grows in steps, so a small change moves no neighbour
export function layoutGraph(clusters: Cluster[], aspect: number, prev?: GraphLayout, settled?: Settled): GraphLayout {
  const parts = clusters.map((c) => {
    const sig = settled ? sigOf(c) : "", had = settled?.get(c.id);
    if (had && had.sig === sig) return { ...c, at: had.at, r: Math.max(had.r, farRadius(c.id)) };
    const s = settleCluster(c.id, prev ? held(c, prev) : c.bodies, c.springs, new Map(), c.hub), r = Math.max(220, Math.ceil(s.r / R_STEP) * R_STEP);
    settled?.set(c.id, { sig, at: s.at, r });
    return { ...c, at: s.at, r: Math.max(r, farRadius(c.id)) }; // a region only ever grows as it is gone into
  });
  // a project stays where it was far out for as long as that place is free; its open place follows from that
  const from = new Map(parts.flatMap((p): [string, Point][] => { const h = prev?.hubs.get(p.id)?.far; return h ? [[p.id, { x: h.x / FAR_WIDE, y: h.y }]] : []; }));
  const narrow = settleHubs(parts.map((p) => ({ id: p.id, r: farRadius(p.id), members: [] })), aspect / FAR_WIDE, from);
  const far = new Map([...narrow].map(([id, q]): [string, Point] => [id, { x: q.x * FAR_WIDE, y: q.y }]));
  const spots = spreadHubs(parts.map((p) => ({ id: p.id, r: p.r, members: [...p.at.values()] })), far);
  const out: GraphLayout = { hubs: new Map(), at: new Map() };
  for (const p of parts) {
    const c = spots.get(p.id)!;
    out.hubs.set(p.id, { x: c.x, y: c.y, r: p.r, far: { ...far.get(p.id)!, r: farRadius(p.id) } });
    for (const b of p.bodies) { const q = p.at.get(b.key)!; out.at.set(b.key, { x: c.x + q.x - b.w / 2, y: c.y + q.y - b.h / 2 }); }
  }
  return out;
}

// #region places kept
// The layout as text, with what was kept before for things that are not there now.
export function savePlaces(now: GraphLayout, before?: GraphLayout): string {
  const all = <T,>(a: Map<string, T> | undefined, b: Map<string, T>) => [...new Map([...(a ?? []), ...b])].slice(-3000);
  return JSON.stringify({ hubs: all(before?.hubs, now.hubs), at: all(before?.at, now.at) });
}
export function readPlaces(text: string | null): GraphLayout | undefined {
  if (!text) return undefined;
  try {
    const j = JSON.parse(text) as { hubs: [string, Disc][]; at: [string, Point][] };
    return { hubs: new Map(j.hubs), at: new Map(j.at) };
  } catch (e) {
    console.error("[chatmap] places not read:", e);
    return undefined;
  }
}
// #endregion
export const discRect = (c: Disc): Rect => ({ x: c.x - c.r, y: c.y - c.r, w: 2 * c.r, h: 2 * c.r });

// #endregion

// #region status
// "waiting": it needs an answer. "ready": a chat a person wrote in has finished and nobody has read it.
const URGENCY: MapStatus[] = ["waiting", "ready", "busy", "held", "free", "idle", "off"];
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
export function zoomAt(v: View, sx: number, sy: number, factor: number, min = K_MIN): View {
  const k = clamp(v.k * factor, Math.min(min, v.k), K_MAX);
  return { x: v.x + sx / v.k - sx / k, y: v.y + sy / v.k - sy / k, k };
}
export const PAD = { side: 8, top: 56, bottom: 48 }; // room for the close button and the counts
// The view held so that a quarter of the scene, or of the screen where the scene is larger, stays on screen.
export function keepIn(v: View, scene: Rect, size: Size): View {
  const w = size.w / v.k, h = size.h / v.k, nx = 0.25 * Math.min(w, scene.w), ny = 0.25 * Math.min(h, scene.h);
  if (!scene.w || !scene.h) return v;
  return { x: clamp(v.x, scene.x + nx - w, scene.x + scene.w - nx), y: clamp(v.y, scene.y + ny - h, scene.y + scene.h - ny), k: v.k };
}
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
// #endregion
