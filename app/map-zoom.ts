// Semantic zoom: there is one layout, the fully open one, and everything a zoom changes is a smooth function
// of k. Nothing here has a threshold: at every k each thing is somewhere between its two ends.
import type { Curve } from "./map-fx";
import { attention, topLinks, type Point } from "./chatmap-layout";
import { kindOf, linkOf } from "./map-kinds";
import type { MapLink, MapObject } from "./map-model";

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
export const smooth = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export type Ramp = readonly [number, number];

// A project with a lot in it opens a little earlier than a small one: its k counts for more.
export const boost = (r: number): number => clamp(Math.pow(Math.max(1, r) / 900, 0.25), 0.9, 1.2);
// When what hangs in a project comes out of it: its chats first, then their workers, then theirs, then
// what surrounds them (past chats, notes, things made).
export type Role = "member" | "worker" | "deep" | "satellite";
export const BLOOM: Record<Role, Ramp> = { member: [0.09, 0.27], worker: [0.13, 0.34], deep: [0.17, 0.4], satellite: [0.19, 0.46] };
export const HUB: Ramp = [0.14, 0.44];       // the project's glowing node becomes its small one
export const FORM: Ramp = [0.62, 1.02];     // a node becomes its window
export const NAME: Ramp = [0.16, 0.32];  // the names under the members
export const KIND: Ramp = [0.45, 0.52];      // the small label under a name: read as soon as it is there
export const STUB: Ramp = [0.28, 0.55];  // a long wire between projects draws back to its two ends
export const HUB_DISC = 84;
export const READ = 0.42; // what a tap or a search zooms to at least: names and what they are can be read
export const REST_MS = 250; // this long without a zoom and a half open window goes on to the nearer end
// How far a window that is `form` open has to go to get there; 0 while the zoom moves.
export const restBy = (form: number, rest: boolean): number => (rest ? Math.round(form) - form : 0);

// x, y: its settled centre; from: the item it comes out of, else its hub. live: an open chat, which is never
// folded away: zoomed out it is a dot on a short spoke round its project.
export type Item = { id: string; hub: string; from: string | null; role: Role; x: number; y: number; live?: boolean | number; ramp?: Ramp }; // live, ramp: in between while the painter eases a change of them
export type Drawn = { x: number; y: number; bloom: number; alpha: number; scale: number; form: number };
// rim: the radius its disc is drawn at now. early: how much sooner what is in it comes out; spread: how much
// further from it that stands; centre: the y of its layout centre, where `y` is where its disc is now
export type Disc = { x: number; y: number; r: number; rim?: number; early?: number; spread?: number; centre?: number };
export const SPOKE_PX = 14, DOT_PX = 10; // how far off its project a dot stands, and how big it is, on screen

// When each object comes out and from what: its depth in the tree of folding links within its project (the
// chats, then their workers), or with the surroundings if its kind says so and nothing about it asks to be seen.
export function roles(objects: readonly (Pick<MapObject, "id" | "group" | "kind" | "status">)[], links: readonly MapLink[]): Map<string, { role: Role; from: string | null }> {
  const group = new Map(objects.map((o) => [o.id, o.group]));
  const inside = links.filter((l) => group.get(l.from) !== undefined && group.get(l.from) === group.get(l.to));
  const parent = new Map(inside.filter((l) => linkOf(l.kind).folds).map((l) => [l.to, l.from]));
  const made = topLinks(inside.filter((l) => !linkOf(l.kind).faint));
  return new Map(objects.flatMap((o) => {
    if (!o.group) return [];
    const chain = [o.id];
    for (let p = parent.get(o.id); p && !chain.includes(p); p = parent.get(p)) chain.push(p);
    const asks = o.status === "busy" || attention(o.status);
    const look = kindOf(o.kind); // a stack is part of what is in a project: out when it is gone into
    const role: Role = look.satellite && !asks && !look.full?.circle ? "satellite" : chain.length > 2 ? "deep" : chain.length > 1 ? "worker" : "member";
    return [[o.id, { role, from: parent.get(o.id) ?? made.get(o.id)?.from ?? null }] as const];
  }));
}

// Where everything is drawn at `k`: on the way from where it comes out of to its own place.
export function unfold(items: readonly Item[], hubs: ReadonlyMap<string, Disc>, k: number): Map<string, Drawn> {
  const byId = new Map(items.map((i) => [i.id, i])), out = new Map<string, Drawn>();
  const place = (i: Item, seen: Set<string>): Drawn => {
    const had = out.get(i.id);
    if (had) return had;
    const hub = hubs.get(i.hub) ?? { x: 0, y: 0, r: 0 }, up = i.from ? byId.get(i.from) : undefined;
    seen.add(i.id);
    const source = up && !seen.has(up.id) ? place(up, seen) : null;
    const at = source ?? hub, ke = k * boost(hub.r), bloom = smooth(...(i.ramp ?? BLOOM[i.role]), ke * (hub.early ?? 1)), live = Number(i.live ?? 0);
    const wide = hub.spread ?? 1, cy = hub.centre ?? hub.y, tx = hub.x + (i.x - hub.x) * wide, ty = cy + (i.y - cy) * wide;
    let start: { x: number; y: number } = at;
    if (live) { // just outside the disc, on the side it will be: above and below are the badge and the name
      const dx = i.x - hub.x, turn = Math.atan2(i.y - hub.y, Math.abs(dx)) * 0.3, out = (hub.rim ?? 0) + SPOKE_PX / k;
      start = { x: lerp(at.x, hub.x + (dx < 0 ? -1 : 1) * Math.cos(turn) * out, live), y: lerp(at.y, hub.y + Math.sin(turn) * out, live) };
    }
    const d: Drawn = {
      x: lerp(start.x, tx, bloom), y: lerp(start.y, ty, bloom), bloom,
      alpha: lerp(smooth(0.04, 0.5, bloom), 1, live), scale: lerp(0.3, 1, bloom), form: smooth(...FORM, ke),
    };
    out.set(i.id, d);
    return d;
  };
  for (const i of items) place(i, new Set());
  return out;
}

// On a narrow screen a project fills the width long before its members stand apart: they come out sooner and
// stand further out, by how much of the width the project's radius takes (`share`). Both are gone by the zoom
// at which names are read, so places there are the layout's.
export const narrowOpen = (share: number): { early: number; spread: number } =>
  ({ early: 1 + 0.6 * smooth(0.2, 0.45, share), spread: 1 + 0.6 * smooth(0.2, 0.5, share) * (1 - smooth(0.7, 1.9, share)) });

// The world width of a project's disc: `farPx` on screen while it stands for the whole project, then HUB_DISC.
// `close`: the width it comes to (a machine's dials are wider than a project's node).
export const hubDisc = (farPx: number, grow: number, k: number, r: number, close = HUB_DISC): number => lerp(farPx / k, close * grow, smooth(...HUB, k * boost(r)));
export const farPx = (count: number): number => clamp(14 + 6 * Math.sqrt(count), 14, 56);
// A closed project's mark: `px` on screen from far out, and from CLOSED_K on as large as the map draws it, so that
// it grows with the zoom and its silhouette can be made out. Never narrower on screen than from far out.
export const CLOSED_K = 0.1, CLOSED_MOST = 220; // the widest it gets, in world px
export const closedDisc = (px: number, k: number): number => Math.max(px / k, Math.min(px / CLOSED_K, CLOSED_MOST));

// A project with its own silhouette, by how wide its disc is on screen: while it is small the silhouette is
// the mark (1: fills the disc, no ring, no plate); a large disc has it inside the ring (0).
export const BARE: Ramp = [24, 80];
export const bareness = (across: number): number => 1 - smooth(...BARE, across);

// The scale that keeps a `font` px label between `min` and `max` px on screen.
export const counter = (font: number, k: number, min: number, max: number): number => clamp(font * k, min, max) / (font * k);

// A wire between two round places, rim to rim, bowed to one side by `bow` of its length.
export function curveBetween(a: Point, b: Point, ra: number, rb: number, bow: number): Curve {
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
  const c = { x: (a.x + b.x) / 2 - dy * bow, y: (a.y + b.y) / 2 + dx * bow };
  const rim = (p: Point, r: number): Point => {
    const d = Math.hypot(c.x - p.x, c.y - p.y) || 1, t = Math.min(r, len * 0.45) / d;
    return { x: p.x + (c.x - p.x) * t, y: p.y + (c.y - p.y) * t };
  };
  return { a: rim(a, ra), c, b: rim(b, rb) };
}
