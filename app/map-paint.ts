// One frame of the map: where everything is drawn at this zoom (map-zoom.ts), written straight onto the
// elements (transforms, opacity and clipping only, so a zoom lays nothing out and renders nothing), and the
// same places handed to the canvas for wires and light.
import { openness, BLOOM, DOT_PX, FORM, KIND, METERS, NAME, STUB, boost, counter, curveBetween, lerp, narrowOpen, restBy, smooth, unfold, type Disc, type Item, type Role } from "./map-zoom";
import { tintOf } from "./map-kinds";
import { clearOf, nameSize, type Box } from "./map-labels";
import { BODY, FRAME, LABEL, type Need } from "./map-built";
import { createTrail, type Ease, type Trail } from "./map-ease";
import { alongNames, wireKey, type Along, type EndName } from "./map-wires";
import type { Cover, Halo, Light, Region, Scene, Spark, Wire } from "./map-fx";
import { hubAt, type Point, type Size, type View } from "./chatmap-layout";
import type { MapStatus } from "./map-model";

// What there is to draw: fixed between two renders.
// window: one now; morph: of a kind that can be
export const WAITING = "#a78bfa", NOTICE = "#38bdf8"; // a question; a notice (styles.css has the same)
export type PaintItem = Item & { chars: number; w: number; h: number; window: boolean; morph: boolean; disc: number; ring: boolean; dot?: number; circle?: number; grow: number; weight: number; dim: boolean; status: MapStatus; role: Role; noticed?: boolean };
export type PaintHub = Disc & { far?: Point & { r: number }; lit?: number; chars: number; id: string; top: number; count: number; weight: number; status: MapStatus; noticed?: boolean; lively: boolean; ring: boolean; meters: boolean; load?: number };
export type PaintLink = { a: string; b: string; tint: string; alpha: number; width: number; back?: boolean; tie: boolean; cross: boolean; focused: boolean; until?: number }; // until: a message's wire, faded out by then
export type PaintSpark = { key: string; group: string; from: string; to: string; born: number; tint: string };
export type PaintInput = { items: PaintItem[]; hubs: PaintHub[]; links: PaintLink[]; sparks: PaintSpark[]; marked: ReadonlySet<string>; active: ReadonlySet<string>; size: Size; narrow: boolean; now: number; held: number; at: number; rest: boolean; ease: Ease; names?: ReadonlyMap<string, EndName>; hot?: string | null; selected?: ReadonlySet<string>; straight?: boolean; typing?: string | null }; // typing: the window written in, held open. // hot: the wire pointed at. now: the server's clock; at: the frame's; rest: the zoom stands
export type Painted = { scene: Scene; tails: boolean; here: Here | null; need: Map<string, Need>; spread: Map<string, number>; tags: Along[]; inside: Map<string, number> }; // inside: how many of each stack's members show. spread: by hub, for a drag. tags: names at the ends of wires
export type Here = { id: string; alpha: number }; // the project the screen is in, and how far its pinned name shows

// How many of a stack's members there is room for at this zoom: a handful, then dozens.
export const stackShown = (ke: number): number => (ke < 0.27 ? 0 : [6, 12, 24, 48, 96].filter((n) => ke >= 0.34 * Math.cbrt(n / 6)).pop() ?? 3);
// #region elements
type Parts = { slot: HTMLElement; face?: HTMLElement; disc?: HTMLElement; label?: HTMLElement; kind?: HTMLElement; frame?: HTMLElement; say?: HTMLElement; region?: HTMLElement; badge?: HTMLElement; hit?: HTMLElement; stk?: HTMLElement; rows?: HTMLElement; lines: HTMLElement[] };
export type Elements = Map<string, Parts>;
export function partsOf(slot: HTMLElement): Parts {
  const parts: Parts = { slot, lines: [...slot.querySelectorAll<HTMLElement>(".cm-line")] };
  for (const el of slot.querySelectorAll<HTMLElement>("[data-el]")) parts[el.dataset.el as Exclude<keyof Parts, "slot" | "lines">] = el;
  return parts;
}
const pictured = new WeakSet<Ease>(); // those that have had a first picture: after it, what is new comes up
type Trails = { wires: Trail<Wire>; halos: Trail<Halo>; lights: Trail<Light> };
const trailsOf = new WeakMap<Ease, Trails>();
const SORTS = ["wire", "halo", "light", "sel"];
// The parts of an object the view needs (map-built.ts): built a little before they show (`early` times the zoom,
// `rim` of a screen round it), kept a while after.
function needOf(i: PaintItem, ke: number, sooner: number, f: number, off: number): Need {
  const at = (early: number, rim: number): number => {
    if (off > rim || (!i.live && ke * sooner * early <= BLOOM[i.role][0])) return 0;
    return BODY | (ke * sooner * early > NAME[0] && f < 0.5 ? LABEL : 0) | (i.morph && ke * early > FORM[0] ? FRAME : 0);
  };
  return { build: at(1.2, 0.35), keep: at(1.5, 0.9) };
}
// A style is written only when it changes.
const written = new WeakMap<HTMLElement, Record<string, string>>();
function put(el: HTMLElement | undefined, prop: "transform" | "opacity" | "display" | "clipPath" | "pointerEvents", value: string): void {
  if (!el) return;
  let had = written.get(el);
  if (!had) written.set(el, (had = {}));
  if (had[prop] !== value) { had[prop] = value; el.style[prop] = value; }
}
const num = (v: number) => v.toFixed(3);
const at = (x: number, y: number, scale: number) => `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) scale(${scale.toFixed(4)})`;
// faded away entirely: taken out, so it takes no tap and costs no paint
function fade(el: HTMLElement | undefined, alpha: number): void {
  put(el, "display", alpha < 0.02 ? "none" : "");
  if (alpha >= 0.02) put(el, "opacity", alpha > 0.995 ? "" : num(alpha));
}
// #endregion

const tintVar = (hub: string) => `--cm-p${tintOf(hub)}`;

// Each project, and what is in it, where this zoom has it: between its far place and its open one. `lit`:
// the radius of its light there; `r` stays the open one, which says when things come out.
export function placed(input: Pick<PaintInput, "items" | "hubs">, k: number): Pick<PaintInput, "items" | "hubs"> {
  const t = openness(k);
  if (t >= 1) return input;
  const by = new Map<string, Point>();
  const hubs = input.hubs.map((h) => {
    const at = hubAt(h, t), dx = at.x - h.x, dy = at.y - h.y;
    by.set(h.id, { x: dx, y: dy });
    return { ...h, x: at.x, y: at.y, top: h.top + dy, lit: at.r };
  });
  return { hubs, items: input.items.map((i) => { const d = by.get(i.hub); return d ? { ...i, x: i.x + d.x, y: i.y + d.y } : i; }) };
}

export function paint(input: PaintInput, v: View, els: Elements, fresh: ReadonlyMap<string, number>): Painted {
  const k = v.k, u = 1 / k, { size, narrow, ease, at: now } = input;
  // a change of what an object is goes over in a moment; one that was not there comes up
  const seenBefore = pictured.has(ease);
  if (input.items.length) pictured.add(ease);
  const eased = (key: string, to: number) => ease.to(key, to, now);
  const here_ = placed(input, k);
  const items = here_.items.map((i) => {
    const ramp = BLOOM[i.role];
    return { ...i, live: eased(i.id + "\nl", i.live ? 1 : 0), ramp: [eased(i.id + "\na", ramp[0]), eased(i.id + "\nb", ramp[1])] as const,
      grow: eased(i.id + "\ng", i.grow), win: eased(i.id + "\nw", i.window ? 1 : 0), born: ease.to(i.id + "\nn", 1, now, seenBefore ? 0 : 1) };
  });
  // a project's circle: far out as big as it matters, on the way in its own room
  const t = openness(k);
  const discs = new Map(here_.hubs.map((h) => {
    const calls = h.lively || h.status === "waiting" || h.status === "ready";
    const far = eased(h.id + "\nf", Math.min(1.05, 0.62 + 0.3 * h.weight + (calls ? 0.22 : 0)));
    const R = (h.lit ?? h.r) * lerp(far, 1, t);
    const open = narrow ? narrowOpen((h.r * k) / size.w) : { early: 1, spread: 1 };
    return [h.id, { ...h, early: open.early, spread: 1, R, rim: 6 / k, centre: h.y }];
  })), drawn = unfold(items, discs, k);
  const badge = counter(11, k, 10, 16); // a status badge stays readable at every zoom
  const regions: Region[] = [], spots = new Map<string, Point>(), lights: Light[] = [], halos: Halo[] = [], wires: Wire[] = [], sparks: Spark[] = [], covers: Cover[] = [];
  const round = new Map<string, { x: number; y: number; r: number; alpha: number }>(); // where a wire ends on each
  const seen = (x: number, y: number, reach: number) => (x + reach - v.x) * k > -80 && (x - reach - v.x) * k < size.w + 80 && (y + reach - v.y) * k > -80 && (y - reach - v.y) * k < size.h + 80;
  // how far off the screen, in screens
  const off = (x: number, y: number, reach: number) => Math.max(0, (v.x - x - reach) * k / size.w, (x - reach - v.x) * k / size.w - 1, (v.y - y - reach) * k / size.h, (y - reach - v.y) * k / size.h - 1);
  const need = new Map<string, Need>(), inside = new Map<string, number>(), border = new Map<string, { x: number; y: number; r: number; alpha: number }>();
  const held = new Map<string, number>(); // what is still inside the one it comes out of
  for (const i of items) if (i.from && (i.role === "worker" || i.role === "deep")) held.set(i.from, Math.max(held.get(i.from) ?? 0, 1 - (drawn.get(i.id)?.bloom ?? 1)));
  // Names wait for all places. A project that asks or works is named first; then the other projects, where
  // there is room beside the discs and badges; a member's badge stays off all of those; then the names of the
  // members, off every window and every other dot, and last the small lines under them.
  type Name = { el: HTMLElement; shows: number; box: Box; rank: string; key: string };
  const urgent: Name[] = [], quiet: Name[] = [], badges: Name[] = [], names: Name[] = [], kinds: Name[] = [];
  const hubTaken: Box[] = [], taken: Box[] = [];
  // a badge keeps its size on screen
  const badgeAt = (x: number, foot: number, alpha: number, of: string): Box => { const s = badge * k, px = (x - v.x) * k, py = (foot - v.y) * k; return { x0: px - 32 * s, y0: py - 18 * s, x1: px + 32 * s, y1: py, alpha, of }; };
  const boxAt = (x: number, top: number, w: number, h: number, alpha: number): Box => ({ x0: (x - v.x) * k - w / 2, y0: (top - v.y) * k, x1: (x - v.x) * k + w / 2, y1: (top - v.y) * k + h, alpha });
  const ranks: Record<Role, number> = { member: 0, worker: 1, deep: 2, satellite: 3 };
  const ringOf = (id: string, status: MapStatus, noticed?: boolean) => (input.marked.has(id) ? "found" as const : status === "waiting" && noticed ? "notice" as const : status === "waiting" || status === "ready" ? status : undefined);
  const asking = (o: { noticed?: boolean }) => (o.noticed ? NOTICE : WAITING);
  let tails = false;
  const pinned: Here[] = [];

  for (const h of here_.hubs) {
    const ke = k * boost(h.r), R = discs.get(h.id)!.R, y = h.y;
    const born = ease.to(h.id + "\nn", 1, now, seenBefore ? 0 : 1);
    round.set(h.id, { x: h.x, y, r: R, alpha: born });
    const tint = h.status === "waiting" ? asking(h) : tintVar(h.id), ring = ringOf(h.id, h.status, h.noticed);
    // the border and the fill go as the circle grows past the screen: inside it is the project's own space
    const past = smooth(0.55, 1.5, (R * k) / Math.min(size.w, size.h));
    lights.push({ x: h.x, y, r: R, tint: tintVar(h.id), power: (h.status === "off" ? 0.05 : h.lively ? 0.2 : 0.1) * (1 - 0.6 * past) });
    regions.push({ id: h.id, x: h.x, y, r: R, tint, fill: born * lerp(0.07, 0.015, past), line: born * lerp(h.status === "off" ? 0.22 : 0.5, 0.12, past), glow: born * Math.max(ring ? 0.8 : h.lively ? 0.4 : 0, 0.9 * (h.load ?? 0)) * (1 - 0.7 * past), ...(ring ? { ring } : {}) });
    // the name is on the border, at the top: once that is off the screen it is pinned there
    const topY = (y - R - v.y) * k, inside = 1 - smooth(0.85, 1.1, Math.hypot(h.x - v.x - size.w / 2 / k, y - v.y - size.h / 2 / k) / R);
    const alpha = inside * smooth(-15, 15, 20 - topY);
    if (alpha > 0) pinned.push({ id: h.id, alpha });
    const p = els.get(h.id), shown = seen(h.x, y, R + 60 / k);
    put(p?.slot, "display", shown ? "" : "none");
    if (!p || !shown) continue;
    const ls = counter(14, k, 12, 16), name = nameSize(h.chars, 14), top = y - R - (name.h * ls) / 2;
    put(p.slot, "transform", at(h.x, y, 1));
    put(p.slot, "opacity", born > 0.995 ? "" : num(born));
    put(p.label, "transform", at(0, -R - (name.h * ls) / 2, ls));
    const pill = top - y - 2 * badge;
    if (h.status === "waiting" || h.status === "ready") hubTaken.push(badgeAt(h.x, y + pill, born, h.id));
    if (p.label) {
      const asks = h.status === "waiting" || h.status === "ready" || h.status === "busy";
      const box = { ...boxAt(h.x, top, name.w * 1.08 * ls * k, name.h * ls * k, born), of: h.id };
      // of two quiet ones the fuller wins
      (asks ? urgent : quiet).push({ el: p.label, shows: 1 - alpha, box, key: h.id + "\nc", rank: `${h.status === "waiting" ? 0 : h.status === "ready" ? 1 : h.lively ? 2 : 3}${String(1e6 - h.count).padStart(7, "0")}${h.id}` });
    }
    put(p.badge, "transform", at(0, pill, badge));
    const meters = smooth(...METERS, ke);
    fade(p.rows, meters);
    if (h.meters && meters > 0.02) hubTaken.push({ ...boxAt(h.x, top + name.h * ls, 160 * ls * k, 34 * ls * k, born * meters), of: h.id });
    if (p.hit) { put(p.hit, "display", narrow ? "" : "none"); put(p.hit, "transform", at(0, -R - (name.h * ls) / 2, u)); }
  }
  // two projects at once: the one further in, fading through nothing where they are even
  pinned.sort((a, b) => b.alpha - a.alpha);
  const here = pinned.length ? { id: pinned[0].id, alpha: pinned[0].alpha - (pinned[1]?.alpha ?? 0) } : null;

  for (const i of items) {
    const d = drawn.get(i.id)!, born = Math.min(fresh.get(i.id) ?? 1, i.born), hub = discs.get(i.hub);
    if (!hub) continue;
    const alpha = d.alpha * born, g = i.grow, W = i.w * g, H = i.h * g, f = i.morph ? Math.min(1, Math.max(0, d.form + eased(i.id + "\ns", restBy(d.form, input.rest)))) * i.win : 0, y = d.y - 10 * (1 - i.win) * d.bloom; // a node stands a little above the middle of its window
    const full = g * counter(i.disc * g, k, 18, 96), discScale = lerp(full * d.scale, lerp((i.dot ?? DOT_PX) / (i.disc * k), full, d.bloom), i.live), R0 = (i.disc * discScale) / 2;
    const own = i.circle ?? lerp(R0, Math.min(W, H) / 2, f), outer = round.get(i.hub)!;
    const inW = Math.min(1, d.alpha);
    round.set(i.id, { x: lerp(outer.x, d.x, inW), y: lerp(outer.y, y, inW), r: lerp(outer.r, own, inW), alpha });
    // a wire from outside reaches what is not yet out at its project's border
    border.set(i.id, { x: lerp(outer.x, d.x, d.bloom), y: lerp(outer.y, y, d.bloom), r: lerp(outer.r, own, d.bloom), alpha });
    need.set(i.id, needOf(i, k * boost(hub.r), hub.early, f, input.typing === i.id ? 0 : off(d.x, y, Math.max(W, H) / 2)));
    const p = els.get(i.id), shown = input.typing === i.id || (alpha >= 0.02 && seen(d.x, y, Math.max(W, H) / 2));
    if (shown) spots.set(i.id, { x: d.x, y: y }); // the canvas drifts only what is drawn
    put(p?.slot, "display", shown ? "" : "none");
    const ring = ringOf(i.id, i.status, i.noticed);
    if (alpha >= 0.02) {
      if (f > 0) { const w = lerp(2 * R0, W, f), h = lerp(2 * R0, H, f); covers.push({ id: i.id, x: d.x - w / 2, y: y - h / 2, w, h, form: f }); } // form: how far open, for the light round it
      if (!i.dim || ring) {
        const power = (input.active.has(i.id) ? 0.55 : 0.12 + i.weight * 0.25) * lerp(1, 0.6, f) * alpha;
        halos.push({ id: i.id, x: d.x, y: y, rx: lerp(R0 * 2.3, i.w * 0.75, f), ry: lerp(R0 * 2.3, i.h * 0.8, f), tint: i.status === "waiting" ? asking(i) : tintVar(i.hub), power, ...(ring ? { ring } : {}) });
      }
    }
    if (i.circle) { // a stack: its ring, and as many of its members as there is room for
      const out = alpha >= 0.02 && seen(d.x, y, i.circle);
      if (out) spots.set(i.id, { x: d.x, y });
      put(p?.slot, "display", out ? "" : "none");
      need.set(i.id, { build: out && d.bloom > 0.02 ? BODY : 0, keep: out ? BODY : 0 });
      inside.set(i.id, out ? stackShown(k * boost(hub.r)) : 0);
      if (!p || !out) continue;
      put(p.slot, "transform", at(d.x, y, Math.max(0.05, d.scale)));
      put(p.slot, "opacity", alpha > 0.995 ? "" : num(alpha));
      put(p.label, "transform", at(0, -i.circle - 9 * counter(12, k, 11, 15), counter(12, k, 11, 15)));
      taken.push({ ...boxAt(d.x, y - i.circle - 18 * counter(12, k, 11, 15), 150 * counter(12, k, 11, 15) * k, 20 * counter(12, k, 11, 15) * k, alpha), of: i.id });
      continue;
    }
    if (!p || !shown) continue;
    if (i.window && k * boost(hub.r) > FORM[0] * 0.7) tails = true; // asked before the windows open: their lines are there when they do
    put(p.slot, "transform", at(d.x, y, 1));
    put(p.slot, "opacity", alpha > 0.995 ? "" : num(alpha));
    // the disc travels from the middle of the node to the little one in the window's head
    const fx_ = lerp(0, -W / 2 + 17.5 * g, f), fy = lerp(0, -H / 2 + 14 * g, f), fs = lerp(discScale, (17 * g) / i.disc, f);
    put(p.face, "transform", at(fx_, fy, fs));
    fade(p.face, 1 - smooth(0.75, 1, f));
    const ls = counter(12, k, 11, 15) * d.scale;
    const under = R0 * (i.ring ? 1.33 : 1) + 4 * u * Math.min(1, k), shows = smooth(...NAME, k * boost(hub.r) * hub.early) * (1 - smooth(0, 0.3, f));
    put(p.label, "transform", at(0, under, ls));
    // what no other name may lie on: the window, or the dot and a little round it
    if (f > 0.5) taken.push({ ...boxAt(d.x, y - H / 2, W * k, H * k, alpha * f), of: i.id });
    else { const dot = R0 * 2 * k + 4; taken.push({ ...boxAt(d.x, y - dot / 2 / k, dot, dot, alpha), of: i.id }); }
    if (p.label) {
      const name = nameSize(i.chars, 12), top = y + under, deep = name.h * ls * k, kind = smooth(...KIND, k * boost(hub.r));
      if (shows < 0.02) fade(p.label, 0);
      else names.push({ el: p.label, shows, key: i.id + "\nc", box: { ...boxAt(d.x, top, name.w * ls * k, deep, alpha * shows), of: i.id }, rank: `${ranks[i.role]}${i.id}` });
      if (kind < 0.02 || shows < 0.02) fade(p.kind, 0);
      else if (p.kind) kinds.push({ el: p.kind, shows: kind, key: i.id + "\nk", box: { ...boxAt(d.x, top + deep / k, 48 * ls * k, deep, alpha * shows * kind), of: i.id }, rank: `${ranks[i.role]}${i.id}` });
    }
    put(p.badge, "transform", at(0, -lerp(R0, H / 2, f) - 3 * badge, badge));
    const says = smooth(0.45, 0.8, d.bloom); // a dot says it with its ring
    if (p.badge && says >= 0.02 && (i.status === "waiting" || i.status === "ready")) badges.push({ el: p.badge, shows: says, key: i.id + "\np", box: badgeAt(d.x, y - lerp(R0, H / 2, f) - 3 * badge, alpha * says, i.id), rank: `${ranks[i.role]}${i.id}` });
    else fade(p.badge, says);
    put(p.face, "pointerEvents", d.bloom < 0.3 && !i.dot ? "none" : ""); // a tap on a dot is a tap on its project
    put(p.stk, "opacity", num(held.get(i.id) ?? 0));
    if (p.hit) { put(p.hit, "display", narrow && R0 * 2 * k < 40 && f < 0.5 ? "" : "none"); put(p.hit, "transform", at(0, 0, u)); }
    if (p.frame) {
      put(p.frame, "transform", `scale(${g})`);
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
  const settle = (list: Name[], fixed: Box[]): Box[] => {
    list.sort(byRank);
    const clear = clearOf(list.map((n) => n.box), fixed);
    return list.map((n, j) => {
      const share = ease.toward(n.key, clear[j], now);
      fade(n.el, n.shows * share);
      return { ...n.box, alpha: n.box.alpha * share };
    });
  };
  const first = settle(urgent, []), hubs = [...first, ...hubTaken];
  hubs.push(...settle(quiet, hubs));
  const pills = settle(badges, hubs);
  const named = settle([...names.sort(byRank), ...kinds.sort(byRank).map((n) => ({ ...n, rank: "9" + n.rank }))], [...hubs, ...pills, ...taken]);

  const stub = smooth(...STUB, k);
  const tied = new Map<string, Wire>(), linked = new Set<string>();
  for (const l of input.links) {
    const key = `${l.a}\t${l.b}\t${l.tie}`;
    linked.add(key);
    const a = (l.cross ? border.get(l.a) : undefined) ?? round.get(l.a), b = (l.cross ? border.get(l.b) : undefined) ?? round.get(l.b);
    if (!a || !b || Math.hypot(a.x - b.x, a.y - b.y) < 1) continue;
    // a tie shows as far as what it holds is out; a message goes to wherever its end is drawn
    const alpha = l.alpha * (l.tie && !l.cross ? Math.min(a.alpha, b.alpha) : 1) * (l.until && !l.focused ? Math.max(0, Math.min(1, (l.until - input.now) / input.held)) : 1);
    if (alpha <= 0.005) continue;
    const q = curveBetween(a, b, a.r, b.r, l.tie ? 0.06 : 0.14);
    const curve = l.back ? { a: q.b, c: q.c, b: q.a } : q, from = l.back ? l.b : l.a, to = l.back ? l.a : l.b;
    const cut = l.cross && !l.focused ? stub : 0; // zoomed into a project, a wire to another draws back to its ends
    const dim = 1 - 0.5 * cut;
    const shade = eased("sel\n" + key, l.alpha) / (l.alpha || 1), wide = eased("sel\nw" + key, l.width);
    tied.set(key, { from, to, curve, tint: l.tint, alphaA: alpha * dim * shade, alphaB: alpha * dim * shade, width: wide, stub: cut });
  }
  let trails = trailsOf.get(ease);
  if (!trails) trailsOf.set(ease, (trails = { wires: createTrail<Wire>(ease, "wire"), halos: createTrail<Halo>(ease, "halo"), lights: createTrail<Light>(ease, "light") }));
  for (const { value, share } of trails.wires(now, tied, linked)) wires.push(share >= 1 ? value : { ...value, alphaA: value.alphaA * share, alphaB: value.alphaB * share });
  // light comes and goes with what casts it
  const there = new Set<string>([...items.map((i) => i.id), ...discs.keys()]);
  const halod = new Map(halos.map((h) => [h.id, h])), lit = new Map(lights.map((l, j) => [here_.hubs[j].id, l]));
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
  const tags = alongNames(wires, covers, v, size, (id) => !!input.selected?.has(id), (id) => input.names?.get(id), input.hot, input.straight);
  if (hot) wires[wires.indexOf(hot)] = { ...hot, alphaA: 0.9, alphaB: 0.9, width: hot.width * 2, stub: 0 };
  ease.keep((key) => { const cut = key.indexOf("\n"), id = key.slice(0, cut); return SORTS.includes(id) ? true : need.has(id) || discs.has(id); });
  return { inside, scene: { regions, lights: shownLights, wires, halos: shownHalos, sparks, covers, spots }, tails, here, tags, need, spread: new Map([...discs].map(([id, d]) => [id, d.spread])) };
}
