// One frame of the map: where everything is drawn at this zoom (map-zoom.ts), written straight onto the
// elements (transforms, opacity and clipping only, so a zoom lays nothing out and renders nothing), and the
// same places handed to the canvas for wires and light.
import { BLOOM, DOT_PX, bareness, closedDisc, FORM, HUB_DISC, KIND, NAME, STUB, boost, counter, curveBetween, farPx, hubDisc, lerp, narrowOpen, restBy, smooth, unfold, type Drawn, type Item, type Role } from "./map-zoom";
import { DIAL_R, stackDrawn, stackSpread, tintOf } from "./map-kinds";
import { DIALS_R, IO_R, IO_X, IO_Y, SHOW, captionsAt, dialRadius } from "./map-gauge";
import { clearOf, fromSecond, nameSize, type Box, farNamed } from "./map-labels";
import { BODY, FRAME, LABEL, type Need } from "./map-built";
import { ringFor } from "./map-attention";
import { createTrail, type Ease, type Trail } from "./map-ease";
import { alongNames, wireKey, type Along, type EndName } from "./map-wires";
import type { Cover, Halo, Light, Region, Scene, Spark, Wire } from "./map-fx";
import { farRadius, spreadFactor, type Disc, type Point, type Size, type View } from "./chatmap-layout";
import type { MapStatus } from "./map-model";
import { HUB_OPENS, STACK_OPENS, openSet, presence } from "./map-open";
import { PAN_STEP } from "./map-pan";
import { NAME_PX, textScale } from "./map-window";
import { CARD_FACE, CARD_SMALL, CARD_TINY, MARK_DOT, MARK_LINE, MINI_ARC, arcRadius, dotSpot, besideDisc, cardOrMark, cardShow, covered, keepOff, type Beside, type Move, type Obstacle } from "./map-card";

// What there is to draw: fixed between two renders.
// window: one now; morph: of a kind that can be
export const WAITING = "#a78bfa", NOTICE = "#38bdf8"; // a question; a notice (styles.css has the same)
export type PaintItem = Item & { chars: number; w: number; h: number; window: boolean; morph: boolean; disc: number; ring: boolean; dot?: number; circle?: number; held?: number; win?: number; grow: number; weight: number; dim: boolean; status: MapStatus; role: Role; noticed?: boolean; kindChars?: number; card?: number; side?: 1 | -1; arc?: boolean }; // card: a pinned card's importance; side: of its project's disc; arc: its mark is a progress arc. kindChars: the length of the small label under its name
export type PaintHub = Disc & { px?: number; g?: number; chars: number; id: string; top: number; count: number; weight: number; status: MapStatus; noticed?: boolean; lively: boolean; ring: boolean; dials: boolean; load?: number; tint?: string; mark?: boolean }; // mark: it has its own silhouette
export type PaintLink = { a: string; b: string; tint: string; alpha: number; width: number; back?: boolean; tie: boolean; cross: boolean; focused: boolean; until?: number }; // until: a message's wire, faded out by then
export type PaintSpark = { key: string; group: string; from: string; to: string; born: number; tint: string };
// What the map was drawn with at the zoom it stands at. While the zoom stands, what arrives changes no spread and
// makes no mark smaller; a project moves only out of a circle grown into it (push), and stays there.
export type Keep = { k: number; s: number; rim: Map<string, number>; push: Map<string, Point>; shown: Map<string, Point>; fixed: Set<string>; side?: Set<string> /* names standing in their second place */; tags?: Map<string, number> /* where each wire name stands along its wire */; off?: Map<string, Move> /* how far a pinned card stands from its own place */; beside?: Map<string, Beside> /* how it stands at its project's disc */; held?: Map<string, CardPlace> /* where it last had room, from its project's disc */; spot?: Map<string, number> /* the angle of its dot */ };
type CardPlace = { dx: number; dy: number; w: number; h: number; small: boolean }; // fixed: projects that are not moved (picked, or read in view)
export const createKeep = (): Keep => ({ k: 0, s: 1, rim: new Map(), push: new Map(), shown: new Map(), fixed: new Set(), side: new Set(), tags: new Map(), off: new Map(), beside: new Map(), held: new Map(), spot: new Map() });
export type PaintInput = { keep?: Keep; items: PaintItem[]; hubs: PaintHub[]; links: PaintLink[]; sparks: PaintSpark[]; marked: ReadonlySet<string>; active: ReadonlySet<string>; size: Size; narrow: boolean; now: number; held: number; at: number; rest: boolean; ease: Ease; names?: ReadonlyMap<string, EndName>; hot?: string | null; selected?: ReadonlySet<string>; straight?: boolean; typing?: string | null; lead?: string | null; foot?: number /* what a sheet over the map leaves of it */; arrived?: ReadonlyMap<string, number> }; // arrived: when each began to ask, for its one ripple. // typing: the window written in, held open. // hot: the wire pointed at. now: the server's clock; at: the frame's; rest: the zoom stands
export type Painted = { follows: boolean; occupied: Box[]; scene: Scene; tails: boolean; here: Here | null; need: Map<string, Need>; tags: Along[]; inside: Map<string, number> }; // inside: how many of each stack's members show. tags: names at the ends of wires
export type Here = { id: string; alpha: number }; // the project the screen is in, and how far its pinned name shows

// How many of a stack's members there is room for at this zoom: a handful, then dozens.
export const stackShown = (ke: number): number => (ke < 0.22 ? 0 : [24, 48, 96].filter((n) => ke >= 0.3 * Math.cbrt(n / 12)).pop() ?? 12);
// #region elements
type Parts = { slot: HTMLElement; face?: HTMLElement; disc?: HTMLElement; label?: HTMLElement; kind?: HTMLElement; frame?: HTMLElement; say?: HTMLElement; region?: HTMLElement; members?: HTMLElement[]; badge?: HTMLElement; hit?: HTMLElement; stk?: HTMLElement; lines: HTMLElement[]; nums?: HTMLElement; io?: HTMLElement };
export type Elements = Map<string, Parts>;
export function partsOf(slot: HTMLElement): Parts {
  const parts: Parts = { slot, lines: [...slot.querySelectorAll<HTMLElement>(".cm-line")], members: [...slot.querySelectorAll<HTMLElement>(".cm-member")] };
  for (const el of slot.querySelectorAll<HTMLElement>("[data-el]")) /* a dial's groups are SVG, styled the same way */ parts[el.dataset.el as Exclude<keyof Parts, "slot" | "lines" | "members">] = el;
  return parts;
}
const pictured = new WeakSet<Ease>(); // those that have had a first picture: after it, what is new comes up
type Trails = { wires: Trail<Wire>; halos: Trail<Halo>; lights: Trail<Light> };
const trailsOf = new WeakMap<Ease, Trails>();
const SORTS = ["wire", "halo", "light", "sel"]; // ease keys that are no object's
const NONE: Need = { build: 0, keep: 0 };
// the circles that were open at the last frame, of hubs and of stacks
const swept = new WeakMap<Ease, number>(), SWEEP_MS = 5000;
// the keys one item is eased by, made once: a key made anew at each frame is hashed anew too
const itemKeys = new Map<string, readonly [string, string, string, string, string, string]>();
const keysOf = (id: string) => {
  let k = itemKeys.get(id);
  if (!k) itemKeys.set(id, (k = [id + "\nl", id + "\na", id + "\nb", id + "\ng", id + "\nw", id + "\nn"]));
  return k;
};
const openOf = new WeakMap<Ease, { hubs: Set<string>; stacks: Set<string> }>();
// The parts of an object the view needs (map-built.ts): built a little before they show (`early` times the zoom,
// `rim` of a screen round it), kept a while after. Nothing further than about half a screen away is built.
function needOf(i: PaintItem, ke: number, sooner: number, f: number, off: number): Need {
  const at = (early: number, rim: number): number => {
    if (off > rim || (!i.live && ke * sooner * early <= BLOOM[i.role][0])) return 0;
    return BODY | (ke * sooner * early > NAME[0] && f < 0.5 ? LABEL : 0) | (i.morph && ke * early > FORM[0] ? FRAME : 0);
  };
  return { build: at(1.2, 0.5), keep: at(1.5, 0.6) };
}
// A style is written only when it changes.
const isCustom = (prop: string): prop is `--${string}` => prop.startsWith("--");
const written = new WeakMap<HTMLElement, Record<string, string>>();
function put(el: HTMLElement | undefined, prop: "transform" | "opacity" | "display" | "clipPath" | "pointerEvents" | "width" | "height" | "left" | "top" | "padding" | "gap" | "--bare" | "--open" | "--tz" | "--mk-r" | "--mk-a" | "--mk-w" | "--mk-d", value: string): void {
  if (!el) return;
  let had = written.get(el);
  if (!had) written.set(el, (had = {}));
  if (had[prop] === value) return;
  had[prop] = value;
  if (isCustom(prop)) el.style.setProperty(prop, value); else el.style[prop] = value;
}
const num = (v: number) => v.toFixed(3);
// The size of a hub's name in its own px. Read from the page once for each: it does not change with the view.
const sizes = new WeakMap<HTMLElement, { w: number; h: number }>();
function drawnSize(label: HTMLElement): { w: number; h: number } | undefined {
  const had = sizes.get(label);
  if (had) return had;
  const name = label.querySelector<HTMLElement>(".cm-name"), size = name && { w: name.offsetWidth, h: name.offsetHeight };
  if (!size?.w) return undefined; // not on the page yet
  sizes.set(label, size);
  return size;
}
const at = (x: number, y: number, scale: number) => `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) scale(${scale.toFixed(4)})`;
// faded away entirely: taken out, so it takes no tap and costs no paint
function fade(el: HTMLElement | undefined, alpha: number): void {
  put(el, "display", alpha < 0.02 ? "none" : "");
  if (alpha >= 0.02) put(el, "opacity", alpha > 0.995 ? "" : num(alpha));
}
// #endregion

const BARE_R = 1.15; // of a disc's radius: a bare silhouette reaches past it (styles.css .cm-icon-mask)
const tintVar = (hub: string, own?: string) => own ?? `--cm-p${tintOf(hub)}`;
// A stack's ring at this radius: the element is built at its full size, and its members stand as far apart
// as fills the ring with those that show.
function stretch(p: Parts, r: number, full: number, n: number): void {
  put(p.region, "transform", `scale(${(r / full).toFixed(4)})`);
  const sp = stackSpread(r, n).toFixed(3), line = (Math.round(Math.min(6, full / r) * 4) / 4).toString(); // its line stays seen while it is small
  if (p.slot.style.getPropertyValue("--ring") !== line) p.slot.style.setProperty("--ring", line);
  if (p.slot.style.getPropertyValue("--sp") !== sp) p.slot.style.setProperty("--sp", sp);
}

// #region where everything is at a zoom
// rim: the radius of the hub's mark; r: of all of it settled. R: the circle as drawn, born: how far it has
// become one (0: only the mark, as from far out).
// live: how far it is a project with chats at work or asking, which keeps an outline round them at every zoom.
export type Circle = PaintHub & { markR: number; R: number; born: number; early: number; live: number };
export type Arranged = { hubs: Circle[]; items: PaintItem[]; drawn: Map<string, Drawn>; spread: number; push: Map<string, Point> };
// The least moves that take overlapping circles apart: of two, the smaller one goes, a fixed one never.
export function pushApart(discs: readonly (Point & { id: string; r: number })[], push: ReadonlyMap<string, Point>, fixed: ReadonlySet<string>): Map<string, Point> {
  const out = new Map(push), at = (d: Point & { id: string }) => ({ x: d.x + (out.get(d.id)?.x ?? 0), y: d.y + (out.get(d.id)?.y ?? 0) });
  for (let turn = 0; turn < 6; turn++) {
    let moved = false;
    for (let i = 0; i < discs.length; i++) for (let j = i + 1; j < discs.length; j++) {
      const a = discs[i], b = discs[j], p = at(a), q = at(b), d = Math.hypot(q.x - p.x, q.y - p.y), over = a.r + b.r - d;
      if (over <= 0.5 || (fixed.has(a.id) && fixed.has(b.id))) continue;
      const go = fixed.has(a.id) || (!fixed.has(b.id) && b.r <= a.r) ? b : a, from = go === b ? p : q, here = go === b ? q : p;
      const ux = d ? (here.x - from.x) / d : 1, uy = d ? (here.y - from.y) / d : 0, was = out.get(go.id) ?? { x: 0, y: 0 };
      out.set(go.id, { x: was.x + ux * over, y: was.y + uy * over });
      moved = true;
    }
    if (!moved) break;
  }
  return out;
}
// A mark's size from far out. A machine is no smaller than a project of a few things, so it is read as one.
export const MACHINE_FAR = farPx(6);
export function markPx(h: Pick<PaintHub, "count" | "weight" | "lively" | "status" | "dials">): number {
  const own = farPx(h.count) * (0.7 + 0.3 * h.weight) * (h.lively || h.status === "waiting" || h.status === "ready" ? 1.35 : 1);
  return h.dials ? Math.max(own, MACHINE_FAR) : own;
}
const MARK_W = 21; // px of a 14 px name: the silhouette beside it and its gap (styles.css .cm-name-mark)
const MARK_MOST = 0.55; // of a hub's far room: no mark grows into its neighbour's
// How big an item is drawn: its dot, its window or its ring, out to where it reaches.
function extent(i: PaintItem, d: Drawn, k: number, ke: number): number {
  if (i.circle) return (stackDrawn(i.circle, ke) + 18 / k) * Math.max(0.05, d.scale);
  const g = i.grow, live = Number(i.live ?? 0);
  const full = g * counter(i.disc * g, k, 18, 96), scale = lerp(full * d.scale, lerp((i.dot ?? DOT_PX) / (i.disc * k), full, d.bloom), live), R0 = (i.disc * scale) / 2;
  const node = R0 * (i.ring ? 1.33 : 1) + (18 / k) * smooth(...NAME, ke);
  return i.morph ? lerp(node, Math.hypot(i.w * g, i.h * g) / 2, smooth(0, 0.5, d.form) * Number(i.win ?? (i.window ? 1 : 0))) : node;
}
// Every hub's circle is the hug of what it shows at `k`; then the map is spread until no two meet.
export function arrange(input: Pick<PaintInput, "items" | "hubs" | "size" | "narrow" | "keep">, k: number): Arranged {
  const held = input.keep && input.keep.k === k ? input.keep : null;
  const marks = new Map<string, Circle>(input.hubs.map((h) => {
    // one rule for a project and a machine: size says how much is there. No least size on the screen
    const width = h.id.startsWith("project:") ? closedDisc(h.px ?? markPx(h), k) : hubDisc(h.px ?? markPx(h), h.g ?? 0.85 + 0.15 * h.weight, k, h.r, h.dials ? 2 * DIAL_R : HUB_DISC);
    let markR = Math.min(width / 2, MARK_MOST * farRadius(h.id));
    markR = Math.max(markR, held?.rim.get(h.id) ?? 0);
    const early = input.narrow ? narrowOpen((h.r * k) / input.size.w).early : 1;
    return [h.id, { ...h, markR, R: markR, born: 0, early, live: 0 }];
  }));
  const drawn = unfold(input.items, new Map([...marks].map(([id, h]) => [id, { x: h.x, y: h.y, r: h.r, rim: h.markR, early: h.early, centre: h.y }])), k);
  const mine = new Map<string, PaintItem[]>();
  for (const i of input.items) if (!i.card) mine.get(i.hub)?.push(i) ?? mine.set(i.hub, [i]);
  const margin = Math.max(26, 10 / k);
  for (const h of marks.values()) {
    const items = mine.get(h.id);
    if (!items) continue;
    const ke = k * boost(h.r);
    h.born = smooth(0.03, 0.3, Math.max(...items.map((i) => drawn.get(i.id)!.bloom)));
    h.live = Math.max(0, ...items.map((i) => (i.dot ? 0 : Number(i.live ?? 0)))); // a device in use is no chat
    const ringed = Math.max(h.born, h.live);
    if (!ringed) continue;
    const io = h.dials ? smooth(...SHOW.io, 2 * h.markR * k) : 0;
    // from far out the outline is only round the dots: a few pixels past them
    const pad = lerp(Math.max(12, 4 / k), margin, h.born);
    const base = h.markR * (h.dials ? lerp(1, DIALS_R / DIAL_R, io) : 1) + pad;
    let hug = base;
    for (const i of items) {
      const d = drawn.get(i.id)!, out = Math.max(smooth(0, 0.12, d.bloom), Number(i.live ?? 0));
      if (out) hug = Math.max(hug, base + out * (Math.hypot(d.x - h.x, d.y - h.y) + extent(i, d, k, ke) + pad - base));
    }
    h.R = lerp(h.markR, hug, ringed);
  }
  const s = held ? held.s : spreadFactor([...marks.values()].map((h) => ({ x: h.x, y: h.y, r: h.R })));
  const push = held ? pushApart([...marks.values()].map((h) => ({ id: h.id, x: h.x * s, y: h.y * s, r: h.R })), held.push, held.fixed) : new Map<string, Point>();
  const moved = <T extends Point>(o: T, h: Point & { id: string }): T => {
    const by = held?.shown.get(h.id) ?? push.get(h.id);
    return s === 1 && !by ? o : { ...o, x: o.x + h.x * (s - 1) + (by?.x ?? 0), y: o.y + h.y * (s - 1) + (by?.y ?? 0) };
  };
  const items = input.items.map((i) => { const h = marks.get(i.hub); return h ? moved(i, h) : i; });
  // a circle is drawn round its cards too. Only drawn: the spread and the pushes above know nothing of them,
  // so a card that comes or goes moves no project
  for (const i of input.items) {
    const h = marks.get(i.hub);
    if (!i.card || !h || !h.born) continue;
    const d = drawn.get(i.id)!, out = Math.hypot(d.x - h.x, d.y - h.y) + Math.hypot(CARD_FACE.w, CARD_FACE.h) / 2;
    h.R = Math.max(h.R, lerp(h.R, out, h.born * smooth(0.3, 0.62, k * boost(h.r))));
  }
  for (const i of input.items) { const h = marks.get(i.hub), d = drawn.get(i.id); if (h && d) drawn.set(i.id, moved(d, h)); }
  return { hubs: [...marks.values()].map((h) => { const to = moved(h, h); return { ...to, top: h.top + to.y - h.y }; }), items, drawn, spread: s, push };
}
// #endregion

export function paint(input: PaintInput, v: View, els: Elements, fresh: ReadonlyMap<string, number>): Painted {
  const k = v.k, u = 1 / k, { size, narrow, ease, at: now } = input;
  // a change of what an object is goes over in a moment; one that was not there comes up
  const seenBefore = pictured.has(ease);
  if (input.items.length) pictured.add(ease);
  const eased = (key: string, to: number) => ease.to(key, to, now);
  const coming = input.items.map((i) => {
    const ramp = BLOOM[i.role];
    const [l, a, b, g, w, n] = keysOf(i.id);
    return { ...i, live: eased(l, i.live ? 1 : 0), ramp: [eased(a, ramp[0]), eased(b, ramp[1])] as const,
      grow: eased(g, i.grow), win: eased(w, i.window ? 1 : 0), born: ease.to(n, 1, now, seenBefore ? 0 : 1) };
  });
  const sized = input.hubs.map((h) => {
    return { ...h, px: eased(h.id + "\nf", markPx(h)), g: eased(h.id + "\ng", 0.85 + 0.15 * h.weight) };
  });
  const keep = input.keep;
  // a push is gone to gently
  if (keep && keep.k === k) keep.shown = new Map([...keep.push].map(([id, p]) => [id, { x: eased(id + "\nux", p.x), y: eased(id + "\nuy", p.y) }]));
  else if (keep) { keep.push = new Map(); keep.shown = new Map(); keep.rim = new Map(); }
  const laid = arrange({ hubs: sized, items: coming, size, narrow, keep }, k);
  if (keep) {
    const grew = [...laid.push].some(([id, p]) => { const was = keep.push.get(id); return !was || Math.hypot(was.x - p.x, was.y - p.y) > 0.5; });
    keep.k = k; keep.s = laid.spread; keep.push = laid.push;
    for (const h of laid.hubs) keep.rim.set(h.id, h.markR);
    if (grew) ease.to("push\ngo", now, now); // a frame more, in which it starts to move
  }
  const items = laid.items as typeof coming, drawn = laid.drawn, discs = new Map(laid.hubs.map((h) => [h.id, h]));
  // #region which circles are open (map-open.ts): where things are is the same either way, only what is built
  const was = openOf.get(ease) ?? { hubs: new Set<string>(), stacks: new Set<string>() };
  const lead = input.lead ?? null, leadHub = (lead && items.find((i) => i.id === lead)?.hub) || lead;
  const opened = openSet(laid.hubs.map((h) => ({ id: h.id, x: h.x, y: h.y, r: h.R, k: k * boost(h.r) })), v, size, leadHub, was.hubs, HUB_OPENS);
  const hubOpen = new Map(laid.hubs.map((h) => [h.id, eased(h.id + "\no", opened.has(h.id) ? 1 : 0)]));
  const there_ = new Map(items.map((i) => [i.id, presence(Number(i.live), hubOpen.get(i.hub) ?? 0)]));
  const stacks = openSet(items.flatMap((i) => {
    const d = drawn.get(i.id)!, hub = discs.get(i.hub);
    if (!i.circle || !hub || !opened.has(i.hub)) return [];
    const ke = k * boost(hub.r);
    return [{ id: i.id, x: d.x, y: d.y, r: stackDrawn(i.circle, ke) * Math.max(0.05, d.scale), k: ke }];
  }), v, size, lead, was.stacks, STACK_OPENS);
  openOf.set(ease, { hubs: opened, stacks });
  const shut = new Map<string, string>(); // a member that is not there, and the hub whose mark stands for it
  let follows = false;
  // #endregion
  const badge = counter(11, k, 10, 16); // a status badge stays readable at every zoom
  const regions: Region[] = [], spots = new Map<string, Point>(), lights: Light[] = [], halos: Halo[] = [], wires: Wire[] = [], sparks: Spark[] = [], covers: Cover[] = [];
  const round = new Map<string, { x: number; y: number; r: number; alpha: number }>(); // where a wire ends on each
  const seen = (x: number, y: number, reach: number) => (x + reach - v.x) * k > -80 && (x - reach - v.x) * k < size.w + 80 && (y + reach - v.y) * k > -80 && (y - reach - v.y) * k < size.h + 80;
  // how far off the screen, in screens
  const off = (x: number, y: number, reach: number) => Math.max(0, (v.x - x - reach) * k / size.w, (x - reach - v.x) * k / size.w - 1, (v.y - y - reach) * k / size.h, (y - reach - v.y) * k / size.h - 1);
  const need = new Map<string, Need>(), inside = new Map<string, number>(), border = new Map<string, { x: number; y: number; r: number; alpha: number }>();
  const held = new Map<string, number>(); // what is still inside the one it comes out of
  const cards: typeof items = []; // placed after the projects' names, which they keep off
  for (const i of items) if (i.from && (i.role === "worker" || i.role === "deep")) held.set(i.from, Math.max(held.get(i.from) ?? 0, 1 - (drawn.get(i.id)?.bloom ?? 1)));
  // Names wait for all places. A project that asks or works is named first; then the other projects, where
  // there is room beside the discs and badges; a member's badge stays off all of those; then the names of the
  // members, off every window and every other dot, and last the small lines under them.
  type Name = { el: HTMLElement; shows: number; box: Box; rank: string; key: string; place?: string[]; swapped?: boolean }; // place: its transform at the box and at the box's second place
  const machines: Name[] = [], urgent: Name[] = [], quiet: Name[] = [], badges: Name[] = [], names: Name[] = [], kinds: Name[] = [];
  const hubTaken: Box[] = [], taken: Box[] = [], hubPills: Box[] = []; // hubPills: the projects' own, also in hubTaken
  // a badge keeps its size on screen
  const badgeAt = (x: number, foot: number, alpha: number, of: string): Box => { const s = badge * k, px = (x - v.x) * k, py = (foot - v.y) * k; return { x0: px - 32 * s, y0: py - 18 * s, x1: px + 32 * s, y1: py, alpha, of }; };
  const boxAt = (x: number, top: number, w: number, h: number, alpha: number): Box => ({ x0: (x - v.x) * k - w / 2, y0: (top - v.y) * k, x1: (x - v.x) * k + w / 2, y1: (top - v.y) * k + h, alpha });
  const ranks: Record<Role, number> = { member: 0, worker: 1, deep: 2, satellite: 3 };
  // what asks keeps its own colour also while it is picked
  const ringOf = (id: string, status: MapStatus, noticed?: boolean) => ringFor(status, noticed) ?? (input.marked.has(id) ? "found" as const : undefined);
  const asking = (o: { noticed?: boolean }) => (o.noticed ? NOTICE : WAITING);
  let tails = false;
  const pinned: Here[] = [];

  for (const h of laid.hubs) {
    const ke = k * boost(h.r), { R, markR, y, live } = h, open = h.born * hubOpen.get(h.id)!, mark = 1 - open, ringed = Math.max(open, live); // closed: its mark, and an outline round its live chats
    const born = ease.to(h.id + "\nn", 1, now, seenBefore ? 0 : 1);
    // a machine's centre grows with its circle (map-gauge.ts), clear of the stacks that stand beside it
    const dialR = h.dials ? dialRadius({ markR, R, k, open, short: Math.min(size.w, size.h), room: Math.min(Infinity, ...items.filter((i) => i.circle && i.hub === h.id).map((i) => {
      const d = drawn.get(i.id)!;
      return lerp(R, Math.hypot(d.x - h.x, d.y - y) - stackDrawn(i.circle!, ke) * d.scale, smooth(0, 0.5, d.bloom));
    })) }) : markR;
    round.set(h.id, { x: h.x, y, r: lerp(markR, R, Math.max(hubOpen.get(h.id)!, live)), alpha: born }); // a wire ends on the outline where there is one
    const tint = h.status === "waiting" ? asking(h) : tintVar(h.id, h.tint), ring = ringOf(h.id, h.status, h.noticed);
    // the border and the fill go as the circle grows past the screen: inside it is the project's own space
    const past = smooth(0.55, 1.5, (R * k) / Math.min(size.w, size.h));
    lights.push({ x: h.x, y, r: lerp(farRadius(h.id), R, open), tint: tintVar(h.id, h.tint), power: lerp(h.status === "off" ? 0.07 : h.lively ? 0.24 : 0.14, (h.status === "off" ? 0.05 : h.lively ? 0.2 : 0.1) * (1 - 0.6 * past), open) });
    if (ringed > 0.02) regions.push({ id: h.id, x: h.x, y, r: R, tint, fill: born * open * lerp(0.07, 0.015, past), line: born * ringed * lerp(h.status === "off" ? 0.22 : 0.5, 0.12, past), glow: born * ringed * Math.max(ring ? 0.8 : h.lively ? 0.4 : 0, h.dials ? 0 : 0.9 * (h.load ?? 0)) * (1 - 0.7 * past), ...(ring ? { ring } : {}), ...(live > 0.5 && open < 0.5 ? { mark: true } : {}) });
    // the mark's own glow, until the circle takes its place
    if (mark > 0.02) halos.push({ id: h.id, x: h.x, y, rx: markR * 2.1, ry: markR * 2.1, tint, power: born * mark * (h.status === "off" ? 0.12 : h.lively ? 0.6 : 0.36) * (h.dials ? 0.5 : 1), ...(ring && mark > 0.5 ? { ring, born: input.arrived?.get(h.id) } : {}) });
    const ls = counter(14, k, 12, 16), name = nameSize(h.chars, 14), tall = name.h * ls;
    // the name: under the mark from far out (over a machine's dials), on the circle's top once there is one;
    // once that is off the screen it is pinned there
    // with an outline round its live chats, under that
    // on a narrow screen a pill has the place over the mark to itself: the name goes under it
    const pilled = narrow && open < 0.5 && (h.status === "waiting" || h.status === "ready");
    const far = h.dials ? (pilled ? y + dialR * 1.08 + 2 / k : y - dialR - tall - 4 / k) : lerp(y + markR * (h.ring ? 1.33 : 1) + 5 * ls, y + R + 4 * ls, live);
    const top = lerp(far, y - R - tall / 2, ease.toward(h.id + "\nt", open < 0.5 ? 0 : 1, now));
    const inside = 1 - smooth(0.85, 1.1, Math.hypot(h.x - v.x - size.w / 2 / k, y - v.y - size.h / 2 / k) / R);
    const alpha = open * inside * smooth(-15, 15, 20 - (y - R - v.y) * k);
    if (alpha > 0) pinned.push({ id: h.id, alpha });
    // its pinned name comes or goes within a step of a pan
    const edge = (y - R - v.y) * k;
    if (open > 0 && inside > 0 && (inside < 1 || (edge > 5 - PAN_STEP && edge < 35 + PAN_STEP))) follows = true;
    const p = els.get(h.id), shown = seen(h.x, y, Math.max(R, markR * 1.4) + 60 / k);
    put(p?.slot, "display", shown ? "" : "none");
    // its name is moved in from an edge that would cut it, while the mark itself is on the screen
    const beside = h.mark ? open * MARK_W : 0; // the silhouette beside the name of an open circle
    const sx = (h.x - v.x) * k, half = (Math.min(180, h.chars * 14 * 0.62 + 16 + beside) * ls * k) / 2 + 4; // of the bold letters, not less
    const dx = sx > 0 && sx < size.w ? Math.min(Math.max(sx, half), size.w - half) - sx : 0;
    if (shown && ((sx > -PAN_STEP && sx < half + PAN_STEP) || (sx > size.w - half - PAN_STEP && sx < size.w + PAN_STEP))) follows = true;
    if (!p || !shown) continue;
    put(p.slot, "transform", at(h.x, y, 1));
    p.slot.classList.toggle("round", open > 0.5); // its name takes a border once it stands on one
    put(p.slot, "opacity", born > 0.995 ? "" : num(born));
    if (open >= 0.5) put(p.label, "transform", at(dx * u, top - y, ls)); // else placed with the names, below
    const d = 2 * markR;
    if (h.dials) {
      put(p.face, "transform", at(0, 0, dialR / DIAL_R));
      const across = 2 * dialR * k;
      fade(p.nums, smooth(...SHOW.numbers, across));
      p.slot.classList.toggle("bare", across < SHOW.numbers[0]); // too small for numbers: its icon fills it
      const captions = captionsAt(across); // where each number's name stands
      p.slot.classList.toggle("cap-one", captions === "one");
      p.slot.classList.toggle("cap-stack", captions === "stack");
      p.slot.classList.toggle("named", captions === "beside");
      // disk and network stand outside the dials: they come once the dials are their own size
      fade(p.io, smooth(...SHOW.io, d * k) * smooth(0.85, 0.98, markR / dialR));
    } else {
      put(p.face, "transform", at(0, 0, d / HUB_DISC));
      fade(p.face, mark);
      // bare as it was from far out: growing with the zoom, the silhouette stays the mark and gets no ring round it
      if (h.mark) { put(p.face, "--bare", bareness(Math.min(d * k, h.id.startsWith("project:") ? h.px ?? markPx(h) : d * k)).toFixed(2)); put(p.label, "--open", open.toFixed(2)); }
    }
    if (h.dials || mark > 0.5) hubTaken.push({ ...boxAt(h.x, y - dialR, 2 * dialR * k, 2 * dialR * k, born), of: h.id, round: h.dials });
    if (h.dials && smooth(...SHOW.io, d * k) > 0.5) for (const side of [-1, 1]) { // disk and network, which stand outside
      const s = markR / DIAL_R, r = (IO_R + 30) * s;
      hubTaken.push({ ...boxAt(h.x + side * IO_X * s, y + IO_Y * s - r, 2 * r * k, 2 * r * k, born), of: h.id, round: true });
    }
    const over = h.dials ? (pilled ? -markR - 4 * badge : top - y - 2 * badge) : lerp(lerp(-markR - 4 * badge, -R - 2 * badge, live), top - y - 2 * badge, open);
    if (h.status === "waiting" || h.status === "ready") { const b = badgeAt(h.x, y + over, born, h.id), pill = narrow ? { ...b, x0: b.x0 - 4, y0: b.y0 - 4, x1: b.x1 + 4, y1: b.y1 + 2 } : b; hubTaken.push(pill); hubPills.push(pill); }
    // and a mark that is off the side has no name there: it would be cut by the edge
    const named = narrow ? (open < 0.5 && (sx < 0 || sx > size.w) ? 0 : 1) * farNamed(markPx(h), h.status === "waiting" || h.status === "ready" || h.status === "busy", ke) : 1;
    if (named < 0.02) fade(p.label, 0);
    else if (p.label) {
      const asks = h.status === "waiting" || h.status === "ready" || h.status === "busy";
      const wide = Math.min(180, name.w + beside) * 1.08 * ls * k;
      // a hub's name has a rim round its letters: on a narrow screen its box is all of that, so that none touch
      const across = narrow ? wide + 12 : wide, deep = narrow ? 24 * ls * k : tall * k;
      const box: Box = { ...boxAt(h.x + dx * u, top, across, deep, born), of: h.id, el: p.label };
      // of two quiet ones the fuller wins
      // its second place while it is a mark, for where the first is taken: under a machine's dials, over a
      // project's mark and badge
      const below = h.dials ? y + dialR * 1.08 + 2 / k : y + Math.min(over, -lerp(markR * (h.ring ? 1.33 : 1), R, live)) - (h.status === "waiting" || h.status === "ready" ? 18 * badge : 0) - tall, second = open < 0.5;
      // where the place under a pilled mark is taken, over the pill: the pill and the name are both taller than their boxes
      const spare = pilled ? y + over - 26 * badge - tall : below;
      if (second) box.alt = { ...boxAt(h.x + dx * u, spare, across, deep, born), of: h.id, el: p.label };
      const place = second ? [at(dx * u, top - y, ls), at(dx * u, spare - y, ls)] : undefined;
      // on a narrow screen one that asks or works has two more places to go, beside its disc, so that no other disc is under it
      if (place && narrow && asks) for (const dir of [1, -1]) {
        const off = dir * (markR * k + across / 2 + 2), side_ = boxAt(h.x + off * u, y - Math.min(markR, 12 * u), across, deep, born);
        if (side_.x0 < 0 || side_.x1 > size.w) continue;
        let last: Box = box; while (last.alt) last = last.alt;
        last.alt = { ...side_, of: h.id, el: p.label };
        place.push(at(off * u, -Math.min(markR, 12 * u), ls));
      }
      // a machine that asks is named as a project that asks is: off every disc
      (h.dials && !(narrow && asks) ? machines : asks ? urgent : quiet).push({ el: p.label, shows: (1 - alpha) * named, box, ...(place ? { place } : {}), key: h.id + "\nc", rank: `${h.status === "waiting" ? 0 : h.status === "ready" ? 1 : h.lively ? 2 : 3}${narrow ? (1 - h.weight).toFixed(4) : ""}${String(1e6 - h.count).padStart(7, "0")}${h.id}` });
    }
    put(p.badge, "transform", at(0, over, badge));
    if (p.hit) { put(p.hit, "display", narrow ? "" : "none"); put(p.hit, "transform", at(0, top - y, u)); }
    // a tap on a mark that has gone is a tap in the circle
    put(p.face, "pointerEvents", !h.dials && mark < 0.5 ? "none" : "");
  }
  // two projects at once: the one further in, fading through nothing where they are even
  pinned.sort((a, b) => b.alpha - a.alpha);
  if (keep) {
    const of = new Map(items.map((i) => [i.id, i.hub]));
    keep.fixed = new Set([...(input.selected ?? [])].map((id) => of.get(id) ?? id));
    for (const i of items) { const d = drawn.get(i.id), hub = discs.get(i.hub); if (d && hub && opened.has(i.hub) && i.window && smooth(...FORM, k * boost(hub.r)) > 0.9 && seen(d.x, d.y, 0)) keep.fixed.add(i.hub); }
  }
  const here = pinned.length ? { id: pinned[0].id, alpha: pinned[0].alpha - (pinned[1]?.alpha ?? 0) } : null;

  for (const i of items) {
    const d = drawn.get(i.id)!, born = Math.min(fresh.get(i.id) ?? 1, i.born), hub = discs.get(i.hub);
    if (!hub) continue;
    if (i.card) { cards.push(i); continue; }
    // a closed circle draws the dots of its live chats and nothing else. what is picked or written in keeps its circle open (openSet)
    const opening = hubOpen.get(i.hub)!, there = there_.get(i.id)!, wanted = there > 0 || opened.has(i.hub);
    if (!there) shut.set(i.id, i.hub);
    // the window written in stays open at any zoom: closed, it would take the box and its words away
    const alpha = (input.selected?.has(i.id) ? 1 : d.alpha) * born * there, g = i.grow, W = i.w * g, H = i.h * g, f = !i.morph ? 0 : input.typing === i.id ? 1 : Math.min(1, Math.max(0, d.form + eased(i.id + "\ns", restBy(d.form, input.rest)))) * i.win * opening, y = d.y - 10 * (1 - i.win) * d.bloom; // a node stands a little above the middle of its window
    const full = g * counter(i.disc * g, k, 18, 96), discScale = lerp(full * d.scale, lerp((i.dot ?? DOT_PX) / (i.disc * k), full, d.bloom), i.live), R0 = (i.disc * discScale) / 2;
    const ringR = i.circle ? stackDrawn(i.circle, k * boost(hub.r)) : 0;
    const own = ringR || lerp(R0, Math.min(W, H) / 2, f), outer = round.get(i.hub)!;
    const inW = Math.min(1, d.alpha) * there;
    round.set(i.id, { x: lerp(outer.x, d.x, inW), y: lerp(outer.y, y, inW), r: lerp(outer.r, own, inW), alpha });
    // a wire from outside reaches what is not yet out at its project's border
    const out_ = d.bloom * there;
    border.set(i.id, { x: lerp(outer.x, d.x, out_), y: lerp(outer.y, y, out_), r: lerp(outer.r, own, out_), alpha });
    const needs = wanted ? needOf(i, k * boost(hub.r), hub.early, f, input.typing === i.id || lead === i.id ? 0 : off(d.x, y, Math.max(W, H) / 2)) : NONE;
    need.set(i.id, opened.has(i.hub) ? needs : { build: needs.build & BODY, keep: needs.keep & BODY }); // closed: no name and no window is rendered
    const p = els.get(i.id), shown = there > 0 && (input.typing === i.id || (alpha >= 0.02 && seen(d.x, y, Math.max(W, H) / 2)));
    if (shown) spots.set(i.id, { x: d.x, y: y }); // the canvas drifts only what is drawn
    put(p?.slot, "display", shown ? "" : "none");
    const ring = ringOf(i.id, i.status, i.noticed);
    if (alpha >= 0.02) {
      if (f > 0) { const w = lerp(2 * R0, W, f), h = lerp(2 * R0, H, f); covers.push({ id: i.id, x: d.x - w / 2, y: y - h / 2, w, h, form: f }); } // form: how far open, for the light round it
      if (!i.dim || ring) {
        const power = (input.active.has(i.id) ? 0.55 : 0.12 + i.weight * 0.25) * lerp(1, 0.6, f) * alpha;
        halos.push({ id: i.id, x: d.x, y: y, rx: lerp(R0 * 2.3, i.w * 0.75, f), ry: lerp(R0 * 2.3, i.h * 0.8, f), tint: i.status === "waiting" ? asking(i) : tintVar(i.hub, hub.tint), power, ...(ring ? { ring, born: input.arrived?.get(i.id) } : {}) });
      }
    }
    if (i.circle) { // a stack: its ring, as big as what it shows, and as many of its members as there is room for
      // its members are there while it is open, and go over in a moment
      const out = alpha >= 0.02 && seen(d.x, y, ringR), within = eased(i.id + "\no", stacks.has(i.id) ? 1 : 0), n = out && (within > 0 || stacks.has(i.id)) ? stackShown(k * boost(hub.r)) : 0;
      if (out) spots.set(i.id, { x: d.x, y });
      put(p?.slot, "display", out ? "" : "none");
      const near = wanted && off(d.x, y, ringR) <= 0.5;
      need.set(i.id, { build: near && d.bloom > 0.02 ? BODY : 0, keep: near ? BODY : 0 });
      inside.set(i.id, n);
      if (!p || !out) continue;
      put(p.slot, "transform", at(d.x, y, Math.max(0.05, d.scale)));
      put(p.slot, "opacity", alpha > 0.995 ? "" : num(alpha));
      stretch(p, ringR, i.circle, Math.min(n, i.held ?? n));
      const tz = textScale(k * Math.max(0.05, d.scale), NAME_PX).toFixed(4);
      for (const m of p.members ?? []) { put(m, "opacity", within > 0.995 ? "" : num(within)); put(m, "--tz", tz); }
      // names from outside do not run into its ring
      if (n) { const r = ringR * d.scale * k, px = (d.x - v.x) * k, py = (y - v.y) * k; taken.push({ x0: px - r, y0: py - r, x1: px + r, y1: py + r, alpha, of: i.id, round: true }); }
      const ls = counter(12, k, 11, 15);
      put(p.label, "transform", at(0, -ringR - 9 * ls, ls));
      taken.push({ ...boxAt(d.x, y - ringR - 18 * ls, 150 * ls * k, 20 * ls * k, alpha), of: i.id });
      continue;
    }
    if (!p || !shown) continue;
    if (opened.has(i.hub) && i.window && k * boost(hub.r) > FORM[0] * 0.7) tails = true; // asked before the windows open: their lines are there when they do
    put(p.slot, "transform", at(d.x, y, 1));
    put(p.slot, "opacity", alpha > 0.995 ? "" : num(alpha));
    // the disc travels from the middle of the node to the little one in the window's head
    const fx_ = lerp(0, -W / 2 + 17.5 * g, f), fy = lerp(0, -H / 2 + 14 * g, f), fs = lerp(discScale, (17 * g) / i.disc, f);
    put(p.face, "transform", at(fx_, fy, fs));
    fade(p.face, 1 - smooth(0.75, 1, f));
    const ls = counter(12, k, 11, 15) * d.scale;
    const under = R0 * (i.ring ? 1.33 : 1) + 4 * u * Math.min(1, k), shows = smooth(...NAME, k * boost(hub.r) * hub.early) * (1 - smooth(0, 0.3, f)) * opening;
    put(p.label, "transform", at(0, under, ls));
    // what no other name may lie on: the window, or the dot and a little round it
    if (f > 0.5) taken.push({ ...boxAt(d.x, y - H / 2, W * k, H * k, alpha * f), of: i.id });
    else { const dot = R0 * 2 * k + 4; taken.push({ ...boxAt(d.x, y - dot / 2 / k, dot, dot, alpha), of: i.id }); }
    if (p.label) {
      const name = nameSize(i.chars, 12), top = y + under, deep = name.h * ls * k, kind = smooth(...KIND, k * boost(hub.r));
      if (shows < 0.02) fade(p.label, 0);
      else names.push({ el: p.label, shows, key: i.id + "\nc", box: { ...boxAt(d.x, top, name.w * ls * k, deep, alpha * shows), of: i.id }, rank: `${ranks[i.role]}${i.id}` });
      if (kind < 0.02 || shows < 0.02) fade(p.kind, 0);
      else if (p.kind) kinds.push({ el: p.kind, shows: kind, key: i.id + "\nk", box: { ...boxAt(d.x, top + deep / k, nameSize(i.kindChars ?? 8, 12).w * ls * k, deep, alpha * shows * kind), of: i.id }, rank: `${ranks[i.role]}${i.id}` });
    }
    put(p.badge, "transform", at(0, -lerp(R0, H / 2, f) - 3 * badge, badge));
    const says = smooth(0.45, 0.8, d.bloom) * opening; // a dot says it with its ring
    if (p.badge && says >= 0.02 && (i.status === "waiting" || i.status === "ready")) badges.push({ el: p.badge, shows: says, key: i.id + "\np", box: badgeAt(d.x, y - lerp(R0, H / 2, f) - 3 * badge, alpha * says, i.id), rank: `${ranks[i.role]}${i.id}` });
    else fade(p.badge, says);
    put(p.face, "pointerEvents", d.bloom < 0.3 && !i.dot ? "none" : ""); // a tap on a dot is a tap on its project
    put(p.stk, "opacity", num(held.get(i.id) ?? 0));
    if (p.hit) { put(p.hit, "display", narrow && R0 * 2 * k < 40 && f < 0.5 ? "" : "none"); put(p.hit, "transform", at(0, 0, u)); }
    if (p.frame) {
      put(p.frame, "transform", `scale(${g})`);
      put(p.frame, "--tz", textScale(k * g).toFixed(4)); // zoomed in, a window shows more rather than larger
      fade(p.frame, smooth(0, 0.2, f));
      put(p.say, "display", f > 0.9 || input.typing === i.id ? "" : "none"); // written in only when it is a window to read
      const inX = lerp(W / 2 - R0, 0, f) / g, inY = lerp(H / 2 - R0, 0, f) / g;
      put(p.frame, "clipPath", f >= 1 ? "" : `inset(${inY.toFixed(1)}px ${inX.toFixed(1)}px round ${lerp(R0 / g, 12, f).toFixed(1)}px)`);
      // the lines come in one by one, the newest first
      if (f > 0) {
        const lines = p.lines, n = lines.length;
        for (let j = 0; j < n; j++) { const step = 0.04 * Math.min(8, n - 1 - j), a = smooth(0.12 + step, 0.45 + step, f); put(lines[j], "opacity", a > 0.995 ? "" : num(a)); }
      }
    }
  }

  const byRank = (a: Name, b: Name) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
  // what gives way does so as far as it is covered; a change of who wins takes a moment, not a frame
  const settle = (list: Name[], fixed: Box[], always = false, soft: Box[] = []): Box[] => { // always: where neither place is free it stays in the first
    list.sort(byRank);
    // a name stays on the side it went to for as long as that is free: it does not jump back and forth as things come and go
    const side = input.keep?.side;
    for (const n of list) if (n.box.alt && n.place?.length === 2 && side?.has(n.key)) { n.box = fromSecond(n.box); n.place = [n.place[1], n.place[0]]; n.swapped = true; }
    const clear = clearOf(list.map((n) => n.box), fixed, soft);
    return list.map((n, j) => {
      const share = ease.toward(n.key, always && clear[j] < 0.85 ? 1 : smooth(0.4, 0.85, clear[j]), now); // shown to be read, or not at all
      if (always && clear[j] < 0.85) { n.box.moved = false; n.box.to = undefined; }
      fade(n.el, n.shows * share);
      if (n.place) {
        let at_ = 0;
        if (n.box.moved) for (let c: Box | undefined = n.box; c && c !== n.box.to; c = c.alt) at_++;
        put(n.el, "transform", n.place[at_]);
        if (n.place.length === 2 && !!n.swapped !== !!n.box.moved) side?.add(n.key); else side?.delete(n.key);
      }
      return { ...((n.box.moved ? n.box.to : undefined) ?? n.box), alpha: n.box.alpha * share };
    });
  };
  // a machine is always named: over or under its dials, whichever is free of marks and dials
  const named_ = settle(machines, narrow ? hubPills : hubTaken, !narrow); // narrow: no name lies on another, a machine's neither
  const first = settle(urgent, [...hubTaken.filter((b) => b.round), ...(narrow ? hubPills : []), ...named_], false, narrow ? hubTaken.filter((b) => !b.round) : []), hubs = [...named_, ...first, ...hubTaken]; // no name lies on a dial; on a narrow screen on no other disc where there is a place off them all
  hubs.push(...settle(quiet, hubs));
  const pills = settle(badges, hubs);
  // #region pinned cards (map-card.ts)
  // Important first, so that it keeps its place and the lesser move. The controls along the top are kept clear.
  const controls: Obstacle = { x0: narrow ? 0 : size.w - 360, y0: -size.h, x1: size.w + 360, y1: 52 };
  const laidCards: (Box & Obstacle)[] = [], leaders: { hub: string; id: string; alpha: number }[] = [], cardCovers: Cover[] = [];
  const marked = new Map<string, { arcs: number; dots: number }>(); // the marks each project already carries
  const foot = input.foot ?? size.h;
  for (const i of cards.sort((a, b) => b.card! - a.card! || (a.id < b.id ? -1 : 1))) {
    const hub = discs.get(i.hub)!, born = Math.min(fresh.get(i.id) ?? 1, i.born), ring = round.get(i.hub)!, importance = i.card as 1 | 2 | 3;
    const open = hubOpen.get(i.hub)!, s = cardShow(importance, k * boost(hub.r), open);
    const own = drawn.get(i.id)!; // where its slot is drawn: on a narrow screen further out, as its chat is
    const hx = (ring.x - v.x) * k, hy = (ring.y - v.y) * k, discR = hub.markR * (hub.mark ? BARE_R : 1) * k;
    const inView = hx > 0 && hx < size.w && hy > 0 && hy < foot; // at least half of its project is on the screen
    let w = lerp(CARD_SMALL.w, CARD_FACE.w, s.full), h = lerp(CARD_SMALL.h, CARD_FACE.h, s.full), small = s.full < 0.5;
    let x = (own.x - v.x) * k, y = (own.y - v.y) * k, fits = false;
    const onScreen = inView || seen(own.x, own.y, (w + h) * u) || seen(ring.x, ring.y, (w + h) * u);
    // a name as large as it is really drawn: the box it was placed with is an estimate, and short of it
    const names_ = [...hubs, ...pills].filter((b) => b.alpha > 0.1).map((b) => {
      const real = b.el && drawnSize(b.el);
      if (!real) return b;
      const ls = counter(14, k, 12, 16) * k, mid = (b.x0 + b.x1) / 2, w = Math.max(b.x1 - b.x0, real.w * ls), h = Math.max(b.y1 - b.y0, real.h * ls);
      return { ...b, x0: mid - w / 2 - 1, x1: mid + w / 2 + 1, y1: b.y0 + h };
    });
    const others = [...discs].flatMap(([id, d]) => { const at = round.get(id); return id !== i.hub && at ? [{ x: (at.x - v.x) * k, y: (at.y - v.y) * k, r: d.markR * (d.mark ? BARE_R : 1) * k }] : []; });
    if (s.gate > 0.02 && onScreen) {
      // while its project is in view, no side of the screen or sheet over it cuts the card
      const edges: Obstacle[] = inView ? [{ x0: -size.w, y0: -size.h, x1: 0, y1: 2 * size.h }, { x0: size.w, y0: -size.h, x1: 2 * size.w, y1: 2 * size.h }, { x0: -size.w, y0: foot, x1: 2 * size.w, y1: 2 * size.h }] : [];
      const clear = [...names_, ...laidCards, controls];
      if (s.home > 0) {
        const by = keepOff({ x0: x - w / 2, y0: y - h / 2, x1: x + w / 2, y1: y + h / 2 }, [...clear, ...edges, ...others.map((d) => ({ x0: d.x - d.r, y0: d.y - d.r, x1: d.x + d.r, y1: d.y + d.r }))], input.keep?.off?.get(i.id));
        input.keep?.off?.set(i.id, by);
        x += by.dx; y += by.dy;
      }
      if (s.home < 1) { // touching its own project
        const b = besideDisc({ x: hx, y: hy, r: discR, reach: ring.r * k, side: i.side ?? 1, w, h, small, boxes: [...clear, ...taken.filter((t) => t.alpha > 0.2), ...edges], discs: others, was: input.keep?.beside?.get(i.id) });
        input.keep?.beside?.set(i.id, b.at);
        x = lerp(b.x, x, s.home); y = lerp(b.y, y, s.home);
        if (s.home < 0.5) ({ w, h, small } = b);
      }
      if (inView) {
        x = Math.max(w / 2 + 4, Math.min(size.w - w / 2 - 4, x));
        y = Math.max(h / 2 + 4, Math.min(foot - h / 2 - 4, y));
      }
      fits = !covered({ x0: x - w / 2, y0: y - h / 2, x1: x + w / 2, y1: y + h / 2 }, clear, others, 1);
      // beside a project that is mostly off the screen it would show as a slice at the side: its mark instead
      if (!inView && s.home < 0.5 && (x - w / 2 < 0 || x + w / 2 > size.w)) fits = false;
    }
    // it goes over between card and mark in a moment, from where it last had room
    const fit = ease.toward(i.id + "\nfit", fits ? 1 : 0, now);
    if (fits) input.keep?.held?.set(i.id, { dx: x - hx, dy: y - hy, w, h, small });
    else { const was = input.keep?.held?.get(i.id); if (was && fit > 0) ({ w, h, small } = was, x = hx + was.dx, y = hy + was.dy); }
    const show = cardOrMark(importance, s.gate, open, fit), alpha = show.card * born, mark = show.mark * born;
    const box: Obstacle = { x0: x - w / 2, y0: y - h / 2, x1: x + w / 2, y1: y + h / 2 };
    if (s.gate > 0.02 && onScreen && (box.x0 < PAN_STEP || box.x1 > size.w - PAN_STEP || box.y0 < 60 + PAN_STEP || box.y1 > foot - PAN_STEP)) follows = true; // placed again while the map is panned
    // its mark: on its project's circle; arcs one outside the other, dots and ticks side by side
    const arc = i.arc === true, n = marked.get(i.hub) ?? { arcs: 0, dots: 0 }, line = MARK_LINE[importance];
    // round its disc while its circle is shut, on the circle's outline once it is open
    const disc = discR * (hub.ring ? 1.33 : 1), want = lerp(disc, Math.max(disc, ring.r * k), open);
    let mr = disc, angle = -35, mx = ring.x, my = ring.y;
    if (mark >= 0.02) {
      const theirs = names_.filter((b) => b.of !== i.hub && discs.has(b.of ?? ""));
      // an arc goes round its disc; where something is too near for that, it is a small ring of its own beside it
      const round_ = arc ? arcRadius(disc, want, line, n.arcs, { x: hx, y: hy }, theirs, others) : null;
      const small = round_ ? ease.toward(i.id + "\ntight", round_.tight ? 1 : 0, now) : 1;
      let off_ = { x: 0, y: 0 };
      if (small > 0) {
        const dot = arc ? MINI_ARC * 2 + line : MARK_DOT[importance];
        const spot = dotSpot(discR, want, dot, n.dots, { x: hx, y: hy }, theirs, others, input.keep?.spot?.get(i.id));
        input.keep?.spot?.set(i.id, spot.a);
        if (arc) { const t = (spot.a * Math.PI) / 180; off_ = { x: Math.cos(t) * spot.r, y: Math.sin(t) * spot.r }; }
        else { mr = spot.r; angle = spot.a; }
      }
      if (round_) { mr = lerp(round_.r, MINI_ARC, small); mx += off_.x * small * u; my += off_.y * small * u; }
      marked.set(i.hub, { arcs: n.arcs + (round_ && !round_.tight ? 1 : 0), dots: n.dots + (!round_ || round_.tight ? 1 : 0) });
    }
    const shown = (alpha >= 0.02 && onScreen) || (mark >= 0.02 && seen(mx, my, (mr + 8) * u));
    const cx = v.x + x * u, cy = v.y + y * u;
    // a mark has no wire to its chat: it stands on the circle, which says enough
    const end = alpha >= mark ? { x: cx, y: cy, r: (h / 2) * u, alpha } : { x: mx, y: my, r: mr * u, alpha: 0 };
    round.set(i.id, end); border.set(i.id, end);
    if (!shown) shut.set(i.id, i.hub);
    const near = off(cx, cy, (w + h) * u) <= 0.5 && (alpha >= 0.02 || mark >= 0.02);
    need.set(i.id, { build: near ? BODY : 0, keep: near ? BODY : 0 });
    const p = els.get(i.id);
    put(p?.slot, "display", shown ? "" : "none");
    if (alpha >= 0.02 && onScreen) laidCards.push({ ...box, alpha, of: i.id });
    if (alpha >= 0.5 && onScreen) cardCovers.push({ id: i.id, x: cx - (w / 2) * u, y: cy - (h / 2) * u, w: w * u, h: h * u, form: 1 });
    if (!p || !shown) continue;
    // its chat's line says whose it is; where that chat is not out, a card away from its place gets a line to its project
    const astray = s.home * smooth(12, 60, Math.hypot(cx - own.x, cy - own.y) * k); // one beside its disc needs none
    const said = Math.max(0, ...input.links.flatMap((l) => (l.b === i.id && l.a !== i.hub ? [drawn.get(l.a)?.alpha ?? 0] : [])));
    if (alpha * astray * (1 - said) > 0.02) leaders.push({ hub: i.hub, id: i.id, alpha: 0.4 * alpha * astray * (1 - said) });
    spots.set(i.id, { x: cx, y: cy });
    put(p.face, "width", w.toFixed(1) + "px"); put(p.face, "height", h.toFixed(1) + "px");
    put(p.face, "left", (-w / 2).toFixed(1) + "px"); put(p.face, "top", (-h / 2).toFixed(1) + "px");
    put(p.face, "padding", w <= CARD_TINY.w ? "2px 5px" : small ? "4px 7px" : ""); put(p.face, "gap", small ? "2px" : "");
    p.slot.classList.toggle("cm-short", small);
    p.slot.classList.toggle("cm-tiny", w <= CARD_TINY.w);
    put(p.face, "transform", at(cx, cy, u));
    fade(p.face, alpha);
    put(p.badge, "transform", at(mx, my, u));
    put(p.badge, "--mk-r", mr.toFixed(1) + "px");
    put(p.badge, "--mk-a", `${angle}deg`);
    put(p.badge, "--mk-w", `${line}px`);
    put(p.badge, "--mk-d", `${MARK_DOT[importance]}px`);
    fade(p.badge, mark);
  }
  // #endregion
  const named = settle([...names.sort(byRank), ...kinds.sort(byRank).map((n) => ({ ...n, rank: "9" + n.rank }))], [...hubs, ...pills, ...laidCards, ...taken]);

  const stub = smooth(...STUB, k);
  const tied = new Map<string, Wire>(), linked = new Set<string>();
  // two links between one pair are one wire, the last one's: eased once, or its two strengths chase each other for ever
  const drawing = new Map<string, { wire: Wire; alpha: number; width: number }>();
  const marked_ = new Set<string>(); // pairs of ends that already have their wire, where a closed circle is one end
  for (const l of input.links) {
    const key = `${l.a}\t${l.b}\t${l.tie}`;
    linked.add(key);
    if (shut.has(l.a) || shut.has(l.b)) {
      const pair = [shut.get(l.a) ?? l.a, shut.get(l.b) ?? l.b].sort().join("\t");
      if (marked_.has(pair)) continue;
      marked_.add(pair);
    }
    const a = (l.cross ? border.get(l.a) : undefined) ?? round.get(l.a), b = (l.cross ? border.get(l.b) : undefined) ?? round.get(l.b);
    if (!a || !b || Math.hypot(a.x - b.x, a.y - b.y) < 1) continue;
    // a tie shows as far as what it holds is out; a message goes to wherever its end is drawn
    const alpha = l.alpha * (l.tie && !l.cross ? Math.min(a.alpha, b.alpha) : 1) * (l.until && !l.focused ? Math.max(0, Math.min(1, (l.until - input.now) / input.held)) : 1);
    if (alpha <= 0.005) continue;
    const q = curveBetween(a, b, a.r, b.r, l.tie ? 0.06 : 0.14);
    const curve = l.back ? { a: q.b, c: q.c, b: q.a } : q, from = l.back ? l.b : l.a, to = l.back ? l.a : l.b;
    const cut = l.cross && !l.focused ? stub : 0; // zoomed into a project, a wire to another draws back to its ends
    const dim = 1 - 0.5 * cut;
    drawing.set(key, { wire: { from, to, curve, tint: l.tint, alphaA: alpha * dim, alphaB: alpha * dim, width: l.width, stub: cut }, alpha: l.alpha, width: l.width });
  }
  for (const [key, { wire, alpha, width }] of drawing) {
    const shade = eased("sel\n" + key, alpha) / (alpha || 1);
    tied.set(key, { ...wire, alphaA: wire.alphaA * shade, alphaB: wire.alphaB * shade, width: eased("sel\nw" + key, width) });
  }
  for (const l of leaders) {
    const a = round.get(l.hub)!, b = round.get(l.id)!, key = `${l.hub}\t${l.id}\tcard`;
    linked.add(key);
    if (Math.hypot(a.x - b.x, a.y - b.y) > a.r + b.r) tied.set(key, { from: l.hub, to: l.id, curve: curveBetween(a, b, a.r, b.r, 0.06), tint: tintVar(l.hub, discs.get(l.hub)?.tint), alphaA: l.alpha, alphaB: l.alpha, width: 1.1, stub: 0 });
  }
  let trails = trailsOf.get(ease);
  if (!trails) trailsOf.set(ease, (trails = { wires: createTrail<Wire>(ease, "wire"), halos: createTrail<Halo>(ease, "halo"), lights: createTrail<Light>(ease, "light") }));
  for (const { value, share } of trails.wires(now, tied, linked)) wires.push(share >= 1 ? value : { ...value, alphaA: value.alphaA * share, alphaB: value.alphaB * share });
  // light comes and goes with what casts it
  const there = new Set<string>([...items.map((i) => i.id), ...discs.keys()]);
  const halod = new Map(halos.map((h) => [h.id, h])), lit = new Map(lights.map((l, j) => [laid.hubs[j].id, l]));
  const shownHalos = trails.halos(now, halod, there).map(({ value, share }) => (share >= 1 ? value : { ...value, power: value.power * share }));
  const shownLights = trails.lights(now, lit, there).map(({ value, share }) => (share >= 1 ? value : { ...value, power: value.power * share }));
  for (const s of input.sparks) {
    const a = round.get(s.from), b = round.get(s.to);
    if (!a || !b) continue;
    // both folded into one place, or between a project and what is in it (no wire there): a ripple on the member
    const own = s.from === s.group || s.to === s.group, one = own && s.from === s.group ? s.to : s.from, o = round.get(one)!;
    const together = own || Math.hypot(a.x - b.x, a.y - b.y) < 1;
    const curve = together ? { a: o, b: o, c: o } : curveBetween(a, b, a.r, b.r, 0.14);
    sparks.push({ key: s.key, group: s.group, from: together ? one : s.from, to: together ? one : s.to, curve, born: s.born, tint: s.tint }); // a spark lights its whole wire
  }
  // names along the wires of what is selected, and along the one pointed at, which also lights
  const hot = input.hot ? wires.find((w) => wireKey(w) === input.hot) : undefined;
  const occupied = [...hubs, ...pills, ...laidCards, ...taken, ...named].filter((b) => b.alpha > 0.2);
  // a wire name keeps off all of that, and off the controls and the pinned project name along the top
  const along: Box[] = [...occupied, { x0: controls.x0, y0: 0, x1: size.w, y1: controls.y1, alpha: 1 }, ...(here ? [{ x0: size.w / 2 - 110, y0: 0, x1: size.w / 2 + 110, y1: controls.y1, alpha: 1 }] : [])];
  const tags = alongNames(wires, [...covers, ...cardCovers], v, size, (id) => !!input.selected?.has(id), (id) => input.names?.get(id), input.hot, input.straight, along, input.keep?.tags);
  if (hot) wires[wires.indexOf(hot)] = { ...hot, alphaA: 0.9, alphaB: 0.9, width: hot.width * 2, stub: 0 };
  // what has gone is forgotten now and then: a look at every key costs more than the keys do
  if (now - (swept.get(ease) ?? -Infinity) >= SWEEP_MS) {
    swept.set(ease, now);
    ease.keep((key) => { const cut = key.indexOf("\n"), id = key.slice(0, cut); return SORTS.includes(id) ? true : need.has(id) || discs.has(id); });
  }
  return { follows: follows || tags.length > 0 || !!input.hot, occupied, inside, scene: { regions, lights: shownLights, wires, halos: shownHalos, sparks, covers, spots }, tails, here, tags, need };
}
