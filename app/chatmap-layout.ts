// The chat map's geometry (app/chatmap.tsx): the force-directed cluster and the view (pan and zoom). It
// works on objects and links (map-model.ts); what a kind looks like is map-kinds.ts's to say, what a zoom
// does to it map-zoom.ts's.
import { kindOf, linkOf, stackRadius, HUB_H, HUB_W, LEAF_W, MACHINE_BOX, type Look } from "./map-kinds";
import { DEVICE_Y } from "./map-gauge";
import type { MapEvent, MapLink, MapObject, MapStatus } from "./map-model";
export type Point = { x: number; y: number };
export type View = { x: number; y: number; k: number }; // x, y: the scene point at the top left of the screen
export type Size = { w: number; h: number };
export type Rect = Point & Size; // x, y: the top left corner
export const BODY_GAP = 18;
export const K_MIN = 0.02, K_MAX = 3;

// #region graph
// A hub per project and machine, its things packed round it: the most important nearest the middle. Then the
// hubs are placed against each other as the small marks they are from far out. A circle is only as big as
// what it shows at a zoom (map-paint.ts), and where two would meet the whole map spreads by one factor, so
// the cluster keeps its shape. Nothing is random: the same input gives the same places.
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export function boundsOf(rects: Rect[]): Rect {
  if (!rects.length) return { x: 0, y: 0, w: 0, h: 0 };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rects) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
const seedOf = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0) / 4294967296; };

export type Body = { key: string; w: number; h: number; gap?: number; pin?: Point; seat?: Point; near?: string; round?: boolean; tier?: number; aside?: boolean }; // aside: it does not count in how large its project is (a pinned card). pin and positions: the centre, from the hub. seat: where it goes while it has had no place. near: the body it stands beside. round: a circle of width w. tier: the lower, the nearer the middle
export type Spring = [string, string]; // two bodies, or a body and the hub
type Spot = { x: number; y: number; w: number; h: number; gap: number; round: boolean };

// Do two things, with the room kept between them, share any space?
function meets(a: Spot, b: Spot): boolean {
  const gap = Math.max(a.gap, b.gap), dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y);
  if (a.round && b.round) return Math.hypot(dx, dy) < (a.w + b.w) / 2 + gap - 0.01;
  if (a.round !== b.round) {
    const c = a.round ? a : b, box = a.round ? b : a;
    return Math.hypot(Math.max(0, dx - box.w / 2), Math.max(0, dy - box.h / 2)) < c.w / 2 + gap - 0.01;
  }
  return dx < (a.w + b.w) / 2 + gap - 0.01 && dy < (a.h + b.h) / 2 + gap - 0.01;
}
const reach = (d: Spot): number => (d.round ? Math.hypot(d.x, d.y) + d.w / 2 : Math.hypot(Math.abs(d.x) + d.w / 2, Math.abs(d.y) + d.h / 2));

// The place a hub itself takes among its things: nothing for a project, whose mark goes as its circle opens;
// a machine's dials stay.
export const hubSize = (o: Pick<MapObject, "kind" | "detail">): Size =>
  (kindOf(o.kind).rows && o.detail?.rows?.length ? { w: MACHINE_BOX, h: MACHINE_BOX } : { w: 0, h: 0 });

const STEP = 16, ARC = 28; // how finely places are tried
// The free place nearest `to`, on rings round it. `min`: a ring inside of which nothing was free before.
function place(b: Spot, placed: readonly Spot[], to: Point, min: number, turn: number): number {
  for (let d = min; ; d += STEP) {
    const n = Math.max(1, Math.ceil((2 * Math.PI * d) / ARC));
    for (let i = 0; i < n; i++) {
      const t = turn + (2 * Math.PI * i) / n;
      b.x = to.x + Math.cos(t) * d; b.y = to.y + Math.sin(t) * d * 0.9; // a little wider than high, as screens are
      if (!placed.some((p) => meets(b, p))) return d;
    }
  }
}
// One project: its hub at 0,0, the rest packed round it in order of tier, then of links. A pinned body stays,
// one that had a place (`from`) looks for the free place nearest to it, and one with a `near` starts beside it.
export function settleCluster(hub: string, bodies: Body[], springs: Spring[] = [], from: ReadonlyMap<string, Point> = new Map(), size: Size = { w: HUB_W, h: HUB_H }): { at: Map<string, Point>; r: number } {
  const links = new Map<string, number>(), aside = new Set(bodies.filter((b) => b.aside).map((b) => b.key)); // a card's line changes no one's turn
  for (const [a, b] of springs) if (a !== b && !aside.has(a) && !aside.has(b)) { links.set(a, (links.get(a) ?? 0) + 1); links.set(b, (links.get(b) ?? 0) + 1); }
  const spot = (b: Body): Spot => ({ x: 0, y: 0, w: b.w, h: b.h, gap: b.gap ?? BODY_GAP, round: !!b.round });
  const set = (b: Body): Point | undefined => b.pin ?? (from.has(b.key) ? undefined : b.seat);
  const order = [...bodies].sort((a, b) => Number(!!set(b)) - Number(!!set(a)) || (a.tier ?? 0) - (b.tier ?? 0) || (links.get(b.key) ?? 0) - (links.get(a.key) ?? 0) || (a.key < b.key ? -1 : 1));
  const placed: Spot[] = size.w ? [{ x: 0, y: 0, w: size.w, h: size.h, gap: BODY_GAP, round: size.w === MACHINE_BOX }] : [];
  const at = new Map<string, Point>(), done = new Map<string, number>(); // done: by size, how far out the last one went
  for (const b of order) {
    const d = spot(b), fixed = set(b), was = from.get(b.key), beside = b.near ? at.get(b.near) : undefined;
    if (fixed) { d.x = fixed.x; d.y = fixed.y; }
    else if (was || beside) place(d, placed, was ?? beside!, 0, seedOf(b.key) * 2 * Math.PI);
    else { const like = `${b.w}x${b.h}`; done.set(like, place(d, placed, { x: 0, y: 0 }, done.get(like) ?? 0, seedOf(b.key) * 2 * Math.PI)); }
    placed.push(d);
    at.set(b.key, { x: d.x, y: d.y });
  }
  const skip = size.w ? 1 : 0, counted = placed.filter((_, i) => i < skip || !aside.has(order[i - skip].key));
  return { at: new Map(bodies.map((b) => [b.key, at.get(b.key)!])), r: Math.max(0, ...counted.map(reach)) };
}

export const HUB_GAP = 90;
export type HubIn = { id: string; r: number; members: Point[] }; // members: centres, from the hub
// The projects on the plane: those that have a place first, then by size. Each takes the free
// place nearest to where it was (`from`), else to the middle, in the screen's shape. No two overlap, and
// every member stays nearer its own hub than any other.
export function settleHubs(items: HubIn[], aspect: number, from: ReadonlyMap<string, Point> = new Map(), fixed: ReadonlySet<string> = new Set()): Map<string, Point> {
  const a = clamp(aspect, 0.4, 2.5), out = new Map<string, Point>(), placed: (HubIn & Point)[] = [];
  const own = (p: HubIn & Point, other: Point) => p.members.every((m) => Math.hypot(m.x, m.y) < Math.hypot(p.x + m.x - other.x, p.y + m.y - other.y));
  const order = [...items].sort((p, q) => Number(fixed.has(q.id)) - Number(fixed.has(p.id)) || Number(from.has(q.id)) - Number(from.has(p.id)) || q.r - p.r || p.id.localeCompare(q.id));
  for (const c of order) {
    const free = (x: number, y: number) => placed.every((p) => {
      const d = Math.hypot(p.x - x, p.y - y);
      return d >= p.r + c.r + HUB_GAP && (d > 2 * Math.max(p.r, c.r) || (own(p, { x, y }) && own({ ...c, x, y }, p)));
    });
    const want = from.get(c.id) ?? { x: 0, y: 0 }, turn0 = seedOf(c.id) * 2 * Math.PI;
    let spot: Point | null = fixed.has(c.id) || free(want.x, want.y) ? want : null;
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

// x, y: where the hub stands, seen from far out; r: the radius of all of it out.
export type Disc = Point & { r: number };

// #region room by what shows
// Far out every hub takes the same room, whatever it holds.
export const FAR_R = 600;
const FAR_WIDE = 1.25; // names are wide: far places stand further apart sideways than up and down
export const farRadius = (id: string): number => Math.round(FAR_R * (0.87 + 0.26 * seedOf(id))); // a little uneven: no grid
export const ROOM_GAP = 40; // kept between two circles
// How far the map is spread, so that no two of these circles (at their far places, as big as they are drawn)
// come closer than ROOM_GAP: one factor for all of it, so the cluster keeps its shape. It moves as evenly as
// the radii do.
export function spreadFactor(discs: readonly Disc[]): number {
  let s = 1;
  for (let i = 0; i < discs.length; i++) for (let j = i + 1; j < discs.length; j++) {
    const a = discs[i], b = discs[j], d = Math.hypot(a.x - b.x, a.y - b.y);
    if (d > 1) s = Math.max(s, (a.r + b.r + ROOM_GAP) / d);
  }
  return s;
}
// How far the scene under `p` moves when the spread goes from `s0` to `s1`: what the hubs round it do, the
// nearest counting most. A zoom that adds this keeps what it points at under the pointer.
export function slide(hubs: Iterable<Point>, p: Point, s0: number, s1: number): Point {
  let x = 0, y = 0, all = 0;
  if (s0 !== s1) for (const h of hubs) {
    const w = 1 / (Math.hypot(p.x - h.x * s0, p.y - h.y * s0) ** 2 + 100 ** 2) ** 2;
    x += w * h.x * (s1 - s0); y += w * h.y * (s1 - s0); all += w;
  }
  return all ? { x: x / all, y: y / all } : { x: 0, y: 0 };
}
// #endregion
export type Cluster = { id: string; bodies: Body[]; springs: Spring[]; hub?: Size };
export const LAYOUT_ASPECT = 1.2; // the shape places are packed in: one for every screen, so every device agrees
export type GraphLayout = { hubs: Map<string, Disc>; at: Map<string, Point>; mem?: Map<string, Point>; fixed?: ReadonlySet<string> }; // fixed: hubs that stand where they are said to, whatever is near (map-shared.ts)
// at: top left corners, with the hubs at their far places. mem: every centre ever given, from its hub, also of what has gone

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
    // a machine's devices are in a row under its dials: one of them leaves its circle hardly larger than those
    const devices = hubSize(hub).w ? (members.get(hub.id) ?? []).filter((o) => o.kind === "device") : [];
    const under = new Map(devices.map((o, i): [string, Point] => [o.id, { x: (i - (devices.length - 1) / 2) * (LEAF_W + BODY_GAP), y: DEVICE_Y }]));
    const bodies = (members.get(hub.id) ?? []).flatMap((o): Body[] => {
      const look = slotOf(o);
      const card = o.kind === "card"; // placed after all else, so that no other place depends on it
      const tie = o.inner ? ties.find((l) => l[1] === o.id && l[0] !== hub.id)?.[0] : card ? ties.flatMap(([a, b]) => (a === o.id && b !== hub.id ? [b] : b === o.id && a !== hub.id ? [a] : []))[0] : undefined;
      const parent = tie; // a subagent, or a card, starts beside its chat
      const kind = kindOf(o.kind), tier = card ? 3 : look?.circle ? 1 : kind.satellite ? 2 : 0;
      return look ? [{ key: o.id, w: look.w, h: look.h, tier, ...(card ? { aside: true } : {}), ...(look.circle ? { round: true } : {}), ...(parent ? { near: parent } : {}), ...(look.gap ? { gap: look.gap } : {}), ...(pins.has(o.id) ? { pin: pins.get(o.id) } : under.has(o.id) ? { seat: under.get(o.id) } : {}) }] : [];
    });
    const here = new Set([hub.id, ...bodies.map((b) => b.key)]);
    return { id: hub.id, bodies, springs: ties.filter(([a, b]) => here.has(a) && here.has(b) && a !== hub.id && b !== hub.id), hub: hubSize(hub) };
  });
}

// A project's settling, kept while nothing about it changed: a change elsewhere costs nothing here.
export type Settled = Map<string, { sig: string; at: Map<string, Point>; r: number }>;
const sigOf = (c: Cluster): string => JSON.stringify([c.bodies, c.springs, c.hub]);
// What has a place keeps it: its centre, whatever its size has become and whatever now stands near. Nothing is
// moved for another. What was gone and is back takes its old place if that is still free, else the free one
// nearest it; what is new looks for one beside what it is linked to.
function held(c: Cluster, prev: GraphLayout): { bodies: Body[]; from: Map<string, Point> } {
  const hub = prev.hubs.get(c.id), from = new Map<string, Point>();
  if (!hub) return { bodies: c.bodies, from };
  const taken: Rect[] = []; // not the hub: a place once given was clear of it, by the rules of its own row
  const boxOf = (p: Point, b: Body): Rect => ({ x: p.x - b.w / 2, y: p.y - b.h / 2, w: b.w, h: b.h });
  const free = (r: Rect) => !taken.some((t) => r.x < t.x + t.w - 1 && t.x < r.x + r.w - 1 && r.y < t.y + t.h - 1 && t.y < r.y + r.h - 1);
  const place = new Map<string, Point>();
  for (const b of c.bodies) {
    const was = prev.at.get(b.key), p = b.pin ?? (was ? prev.mem?.get(b.key) ?? { x: was.x + b.w / 2 - hub.x, y: was.y + b.h / 2 - hub.y } : undefined);
    if (p) { place.set(b.key, p); taken.push(boxOf(p, b)); }
  }
  for (const b of c.bodies) {
    const old = place.has(b.key) ? undefined : prev.mem?.get(b.key);
    if (!old) continue;
    if (free(boxOf(old, b))) { place.set(b.key, old); taken.push(boxOf(old, b)); } else from.set(b.key, old);
  }
  const linked = (key: string) => c.springs.flatMap(([a, b]) => (a === key && place.has(b) ? [b] : b === key && place.has(a) ? [a] : []))[0];
  return { from, bodies: c.bodies.map((b) => {
    const pin = place.get(b.key);
    if (pin) return { ...b, pin };
    const near = b.near ?? linked(b.key);
    return near ? { ...b, near } : b;
  }) };
}
const R_LEAST = 110; // of a project with next to nothing in it
export function layoutGraph(clusters: Cluster[], aspect: number, prev?: GraphLayout, settled?: Settled): GraphLayout {
  const parts = clusters.map((c) => {
    const sig = settled ? sigOf(c) : "", had = settled?.get(c.id);
    if (had && had.sig === sig) return { ...c, at: had.at, r: had.r };
    const h = prev ? held(c, prev) : { bodies: c.bodies, from: new Map<string, Point>() };
    // a project does not get smaller under what is in it: its radius says how soon that comes out (map-zoom.ts boost)
    const s = settleCluster(c.id, h.bodies, c.springs, h.from, c.hub), r = Math.max(R_LEAST, Math.round(s.r), prev?.hubs.get(c.id)?.r ?? 0);
    settled?.set(c.id, { sig, at: s.at, r });
    return { ...c, at: s.at, r };
  });
  // a hub stays where it was for as long as that place is free
  const from = new Map(parts.flatMap((p): [string, Point][] => { const h = prev?.hubs.get(p.id); return h ? [[p.id, { x: h.x / FAR_WIDE, y: h.y }]] : []; }));
  const spots = settleHubs(parts.map((p) => ({ id: p.id, r: farRadius(p.id), members: [] })), aspect / FAR_WIDE, from, prev?.fixed);
  const out: GraphLayout = { hubs: new Map(), at: new Map(), mem: new Map(prev?.mem) };
  for (const p of parts) {
    const q0 = spots.get(p.id)!, said = prev?.fixed?.has(p.id) ? prev.hubs.get(p.id) : undefined, c = said ? { x: said.x, y: said.y } : { x: q0.x * FAR_WIDE, y: q0.y };
    out.hubs.set(p.id, { ...c, r: p.r });
    for (const b of p.bodies) { const q = p.at.get(b.key)!; out.mem!.set(b.key, q); out.at.set(b.key, { x: c.x + q.x - b.w / 2, y: c.y + q.y - b.h / 2 }); }
  }
  return out;
}

// Whether a new layout has anything to slide or fade in on the screen at zoom `k`: a place that moved by a
// pixel, or one that is new in a hub whose members show (`open`).
export function relaid(was: GraphLayout, now: GraphLayout, k: number, open: ReadonlySet<string>, objects: readonly { id: string; group?: string }[]): boolean {
  const moved = (a: Point, b: Point) => Math.abs(a.x - b.x) * k > 1 || Math.abs(a.y - b.y) * k > 1;
  for (const [id, h] of now.hubs) { const p = was.hubs.get(id); if (!p || moved(p, h)) return true; }
  const group = new Map(objects.map((o) => [o.id, o.group]));
  for (const [id, q] of now.at) {
    const p = was.at.get(id);
    if (p ? moved(p, q) : open.has(group.get(id) ?? "")) return true;
  }
  return false;
}

// #region places kept
// The layout as text, with what was kept before for things that are not there now.
export function savePlaces(now: GraphLayout, before?: GraphLayout): string {
  const all = <T,>(a: Map<string, T> | undefined, b: Map<string, T>) => [...new Map([...(a ?? []), ...b])].slice(-3000);
  return JSON.stringify({ hubs: all(before?.hubs, now.hubs), at: all(before?.at, now.at), mem: all(before?.mem, now.mem ?? new Map()) });
}
export function readPlaces(text: string | null): GraphLayout | undefined {
  if (!text) return undefined;
  try {
    const j = JSON.parse(text) as { hubs: [string, Disc][]; at: [string, Point][]; mem?: [string, Point][] };
    return { hubs: new Map(j.hubs), at: new Map(j.at), ...(j.mem ? { mem: new Map(j.mem) } : {}) };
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
// The closest view, no closer than `max`, that has all of a scene which is itself of another size at each
// zoom (the map spreads as it is zoomed out).
export function fitScene(at: (k: number) => Rect, size: Size, max: number): View {
  const wide = size.w - 2 * PAD.side, tall = size.h - PAD.top - PAD.bottom;
  const fits = (k: number) => { const r = at(k); return r.w * k <= wide + 0.5 && r.h * k <= tall + 0.5; };
  let k = max;
  if (!fits(k)) {
    let lo = K_MIN, hi = max;
    for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; }
    k = lo;
  }
  const r = at(k);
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
