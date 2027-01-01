// One frame of the map: where everything is drawn at this zoom (map-zoom.ts), written straight onto the
// elements (transforms, opacity and clipping only, so a zoom lays nothing out and renders nothing), and the
// same places handed to the canvas for wires and light.
import { BLOOM, DOT_PX, FORM, HUB, HUB_DISC, KIND, METERS, NAME, STUB, boost, counter, curveBetween, farPx, hubDisc, lerp, restBy, smooth, unfold, type Disc, type Item, type Role } from "./map-zoom";
import { tintOf } from "./map-kinds";
import { clearOf, nameSize, type Box } from "./map-labels";
import { BODY, FRAME, LABEL, type Need } from "./map-built";
import type { Ease } from "./map-ease";
import type { Cover, Halo, Light, Scene, Spark, Wire } from "./map-fx";
import type { Point, Size, View } from "./chatmap-layout";
import type { MapStatus } from "./map-model";

// What there is to draw: fixed between two renders.
// window: one now; morph: of a kind that can be
export type PaintItem = Item & { chars: number; w: number; h: number; window: boolean; morph: boolean; disc: number; ring: boolean; grow: number; weight: number; dim: boolean; status: MapStatus; role: Role };
export type PaintHub = Disc & { chars: number; id: string; top: number; count: number; weight: number; status: MapStatus; lively: boolean; ring: boolean; meters: boolean };
export type PaintLink = { a: string; b: string; tint: string; alpha: number; width: number; back?: boolean; tie: boolean; cross: boolean; focused: boolean; until?: number }; // until: a message's wire, faded out by then
export type PaintSpark = { key: string; group: string; from: string; to: string; born: number; tint: string };
export type PaintInput = { items: PaintItem[]; hubs: PaintHub[]; links: PaintLink[]; sparks: PaintSpark[]; marked: ReadonlySet<string>; active: ReadonlySet<string>; size: Size; narrow: boolean; now: number; held: number; at: number; rest: boolean; ease: Ease }; // now: the server's clock; at: the frame's; rest: the zoom stands
export type Painted = { scene: Scene; tails: boolean; here: Here | null; need: Map<string, Need> };
export type Here = { id: string; alpha: number }; // the project the screen is in, and how far its pinned name shows

// #region elements
type Parts = { slot: HTMLElement; face?: HTMLElement; disc?: HTMLElement; label?: HTMLElement; kind?: HTMLElement; frame?: HTMLElement; badge?: HTMLElement; hit?: HTMLElement; stk?: HTMLElement; rows?: HTMLElement; lines: HTMLElement[] };
export type Elements = Map<string, Parts>;
export function partsOf(slot: HTMLElement): Parts {
  const parts: Parts = { slot, lines: [...slot.querySelectorAll<HTMLElement>(".cm-line")] };
  for (const el of slot.querySelectorAll<HTMLElement>("[data-el]")) parts[el.dataset.el as Exclude<keyof Parts, "slot" | "lines">] = el;
  return parts;
}
const pictured = new WeakSet<Ease>(); // those that have had a first picture: after it, what is new comes up
// The parts of an object the view needs (map-built.ts): built a little before they show (`early` times the zoom,
// `rim` of a screen round it), kept a while after.
function needOf(i: PaintItem, ke: number, f: number, off: number): Need {
  const at = (early: number, rim: number): number => {
    if (off > rim || (!i.live && ke * early <= BLOOM[i.role][0])) return 0;
    return BODY | (ke * early > NAME[0] && f < 0.5 ? LABEL : 0) | (i.morph && ke * early > FORM[0] ? FRAME : 0);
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

export function paint(input: PaintInput, v: View, els: Elements, fresh: ReadonlyMap<string, number>): Painted {
  const k = v.k, u = 1 / k, { size, narrow, ease, at: now } = input;
  // a change of what an object is goes over in a moment; one that was not there comes up
  const seenBefore = pictured.has(ease);
  if (input.items.length) pictured.add(ease);
  const eased = (key: string, to: number) => ease.to(key, to, now);
  const items = input.items.map((i) => {
    const ramp = BLOOM[i.role];
    return { ...i, live: eased(i.id + "\nl", i.live ? 1 : 0), ramp: [eased(i.id + "\na", ramp[0]), eased(i.id + "\nb", ramp[1])] as const,
      grow: eased(i.id + "\ng", i.grow), win: eased(i.id + "\nw", i.window ? 1 : 0), born: ease.to(i.id + "\nn", 1, now, seenBefore ? 0 : 1) };
  });
  const discs = new Map(input.hubs.map((h) => {
    const d = hubDisc(eased(h.id + "\nf", farPx(h.count) * (0.7 + 0.3 * h.weight)), eased(h.id + "\ng", 0.85 + 0.15 * h.weight), k, h.r);
    return [h.id, { ...h, y: lerp(h.y, h.top, smooth(...HUB, k * boost(h.r))), rim: d / 2, centre: h.y }];
  })), drawn = unfold(items, discs, k);
  const badge = counter(11, k, 10, 16); // a status badge stays readable at every zoom
  const spots = new Map<string, Point>(), lights: Light[] = [], halos: Halo[] = [], wires: Wire[] = [], sparks: Spark[] = [], covers: Cover[] = [];
  const round = new Map<string, { x: number; y: number; r: number; alpha: number }>(); // where a wire ends on each
  const seen = (x: number, y: number, reach: number) => (x + reach - v.x) * k > -80 && (x - reach - v.x) * k < size.w + 80 && (y + reach - v.y) * k > -80 && (y - reach - v.y) * k < size.h + 80;
  // how far off the screen, in screens
  const off = (x: number, y: number, reach: number) => Math.max(0, (v.x - x - reach) * k / size.w, (x - reach - v.x) * k / size.w - 1, (v.y - y - reach) * k / size.h, (y - reach - v.y) * k / size.h - 1);
  const need = new Map<string, Need>();
  const held = new Map<string, number>(); // what is still inside the one it comes out of
  for (const i of items) if (i.from && (i.role === "worker" || i.role === "deep")) held.set(i.from, Math.max(held.get(i.from) ?? 0, 1 - (drawn.get(i.id)?.bloom ?? 1)));
  // names wait for all places: the projects and the windows are there first, then chats, then the rest
  type Name = { el: HTMLElement; shows: number; box: Box; rank: string };
  const taken: Box[] = [], names: Name[] = [], kinds: Name[] = [];
  // a badge keeps its size on screen
  const badgeAt = (x: number, foot: number, alpha: number): Box => { const s = badge * k, px = (x - v.x) * k, py = (foot - v.y) * k; return { x0: px - 32 * s, y0: py - 18 * s, x1: px + 32 * s, y1: py, alpha }; };
  const boxAt = (x: number, top: number, w: number, h: number, alpha: number): Box => ({ x0: (x - v.x) * k - w / 2, y0: (top - v.y) * k, x1: (x - v.x) * k + w / 2, y1: (top - v.y) * k + h, alpha });
  const ranks: Record<Role, number> = { member: 0, worker: 1, deep: 2, satellite: 3 };
  const ringOf = (id: string, status: MapStatus) => (input.marked.has(id) ? "found" as const : status === "waiting" || status === "ready" ? status : undefined);
  let tails = false;
  const pinned: Here[] = [];

  for (const h of input.hubs) {
    const ke = k * boost(h.r), s = smooth(...HUB, ke), { y, rim } = discs.get(h.id)!, d = rim * 2;
    round.set(h.id, { x: h.x, y, r: d / 2, alpha: 1 });
    spots.set(h.id, { x: h.x, y });
    const tint = h.status === "waiting" ? "#a78bfa" : tintVar(h.id), ring = ringOf(h.id, h.status);
    lights.push({ x: h.x, y: h.y, r: h.r, tint: tintVar(h.id), power: h.status === "off" ? 0.07 : h.lively ? 0.24 : 0.14 });
    halos.push({ id: h.id, x: h.x, y, rx: d * 1.05, ry: d * 1.05, tint, power: h.status === "off" ? 0.12 : h.lively ? 0.6 : 0.36, ...(ring ? { ring } : {}) });
    // the project's name stays at the top of the screen while its own is off it: it comes with the hub's
    // opening, with the middle of the screen going into the hub, and with its own name leaving the screen
    const sx = (h.x - v.x) * k, sy = (y - v.y) * k, gone = Math.max(-sx, sx - size.w, 30 - sy, sy - size.h);
    const inside = 1 - smooth(0.8, 1.1, Math.hypot(h.x - v.x - size.w / 2 / k, h.y - v.y - size.h / 2 / k) / h.r);
    const alpha = s * inside * smooth(-30, 30, gone);
    if (alpha > 0) pinned.push({ id: h.id, alpha });
    const p = els.get(h.id), shown = seen(h.x, h.y, h.r);
    put(p?.slot, "display", shown ? "" : "none");
    if (!p || !shown) continue;
    const ls = counter(14, k, 12, 16);
    put(p.slot, "transform", at(h.x, y, 1));
    put(p.face, "transform", at(0, 0, d / HUB_DISC));
    const under = (d / 2) * (h.ring ? 1.33 : 1) + 5 * ls, name = nameSize(h.chars, 14);
    put(p.label, "transform", at(0, under, ls));
    taken.push(boxAt(h.x, y - d / 2, d * k, d * k, 1), boxAt(h.x, y + under, name.w * ls * k, name.h * ls * k, 1));
    if (h.status === "waiting" || h.status === "ready") taken.push(badgeAt(h.x, y - d / 2 - 4 * badge, 1));
    put(p.badge, "transform", at(0, -d / 2 - 4 * badge, badge));
    const meters = smooth(...METERS, ke);
    fade(p.rows, meters);
    if (p.hit) { put(p.hit, "display", narrow && d * k < 40 ? "" : "none"); put(p.hit, "transform", at(0, 0, u)); }
  }
  // two projects at once: the one further in, fading through nothing where they are even
  pinned.sort((a, b) => b.alpha - a.alpha);
  const here = pinned.length ? { id: pinned[0].id, alpha: pinned[0].alpha - (pinned[1]?.alpha ?? 0) } : null;

  for (const i of items) {
    const d = drawn.get(i.id)!, born = Math.min(fresh.get(i.id) ?? 1, i.born), hub = discs.get(i.hub);
    if (!hub) continue;
    const alpha = d.alpha * born, g = i.grow, W = i.w * g, H = i.h * g, f = i.morph ? Math.min(1, Math.max(0, d.form + eased(i.id + "\ns", restBy(d.form, input.rest)))) * i.win : 0, y = d.y - 10 * (1 - i.win) * d.bloom; // a node stands a little above the middle of its window
    const full = g * counter(i.disc * g, k, 18, 96), discScale = lerp(full * d.scale, lerp(DOT_PX / (i.disc * k), full, d.bloom), i.live), R0 = (i.disc * discScale) / 2;
    const own = lerp(R0, Math.min(W, H) / 2, f), rim = round.get(i.hub)!.r;
    round.set(i.id, { x: d.x, y: y, r: lerp(rim, own, d.alpha), alpha });
    need.set(i.id, needOf(i, k * boost(hub.r), f, off(d.x, y, Math.max(W, H) / 2)));
    const p = els.get(i.id), shown = alpha >= 0.02 && seen(d.x, y, Math.max(W, H) / 2);
    if (shown) spots.set(i.id, { x: d.x, y: y }); // the canvas drifts only what is drawn
    put(p?.slot, "display", shown ? "" : "none");
    const ring = ringOf(i.id, i.status);
    if (alpha >= 0.02) {
      if (f > 0) { const w = lerp(2 * R0, W, f), h = lerp(2 * R0, H, f); covers.push({ id: i.id, x: d.x - w / 2, y: y - h / 2, w, h, form: f } as Cover); } // form: how far open, for the light round it
      if (!i.dim || ring) {
        const power = (input.active.has(i.id) ? 0.55 : 0.12 + i.weight * 0.25) * lerp(1, 0.6, f) * alpha;
        halos.push({ id: i.id, x: d.x, y: y, rx: lerp(R0 * 2.3, i.w * 0.75, f), ry: lerp(R0 * 2.3, i.h * 0.8, f), tint: i.status === "waiting" ? "#a78bfa" : tintVar(i.hub), power, ...(ring ? { ring } : {}) });
      }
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
    const under = R0 * (i.ring ? 1.33 : 1) + 4 * u * Math.min(1, k), shows = smooth(...NAME, k * boost(hub.r)) * (1 - smooth(0, 0.3, f));
    put(p.label, "transform", at(0, under, ls));
    if (f > 0.5) taken.push(boxAt(d.x, y - H / 2, W * k, H * k, alpha * f));
    if (p.label) {
      const name = nameSize(i.chars, 12), top = y + under, deep = name.h * ls * k, kind = smooth(...KIND, k * boost(hub.r));
      if (shows < 0.02) fade(p.label, 0);
      else names.push({ el: p.label, shows, box: { ...boxAt(d.x, top, name.w * ls * k, deep, alpha * shows), of: i.id }, rank: `${ranks[i.role]}${i.id}` });
      if (kind < 0.02 || shows < 0.02) fade(p.kind, 0);
      else if (p.kind) kinds.push({ el: p.kind, shows: kind, box: { ...boxAt(d.x, top + deep / k, 48 * ls * k, deep, alpha * shows * kind), of: i.id }, rank: `${ranks[i.role]}${i.id}` });
    }
    if (i.status === "waiting" || i.status === "ready") taken.push(badgeAt(d.x, y - lerp(R0, H / 2, f) - 3 * badge, alpha * smooth(0.45, 0.8, d.bloom)));
    put(p.badge, "transform", at(0, -lerp(R0, H / 2, f) - 3 * badge, badge));
    fade(p.badge, smooth(0.45, 0.8, d.bloom)); // a dot says it with its ring
    put(p.face, "pointerEvents", d.bloom < 0.3 ? "none" : ""); // a tap on a dot is a tap on its project
    put(p.stk, "opacity", num(held.get(i.id) ?? 0));
    if (p.hit) { put(p.hit, "display", narrow && R0 * 2 * k < 40 && f < 0.5 ? "" : "none"); put(p.hit, "transform", at(0, 0, u)); }
    if (p.frame) {
      put(p.frame, "transform", `scale(${g})`);
      fade(p.frame, smooth(0, 0.2, f));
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
  const all = [...names.sort(byRank), ...kinds.sort(byRank)];
  const clear = clearOf(all.map((n) => n.box), taken);
  all.forEach((n, j) => fade(n.el, n.shows * clear[j]));

  const stub = smooth(...STUB, k);
  for (const l of input.links) {
    const a = round.get(l.a), b = round.get(l.b);
    if (!a || !b || Math.hypot(a.x - b.x, a.y - b.y) < 1) continue;
    // a tie shows as far as what it holds is out; a message goes to wherever its end is drawn
    const alpha = l.alpha * (l.tie ? Math.min(a.alpha, b.alpha) : 1) * (l.until && !l.focused ? Math.max(0, Math.min(1, (l.until - input.now) / input.held)) : 1);
    if (alpha <= 0.005) continue;
    const q = curveBetween(a, b, a.r, b.r, l.tie ? 0.06 : 0.14);
    const curve = l.back ? { a: q.b, c: q.c, b: q.a } : q, from = l.back ? l.b : l.a, to = l.back ? l.a : l.b;
    const cut = l.cross && !l.focused ? stub : 0; // zoomed into a project, a wire to another draws back to its ends
    const dim = 1 - 0.5 * cut;
    for (const [share, short] of [[1 - cut, false], [cut, true]] as const)
      if (share > 0.01) wires.push({ from, to, curve, tint: l.tint, alphaA: alpha * share * dim, alphaB: alpha * share * dim, width: l.width, stub: short });
  }
  for (const s of input.sparks) {
    const a = round.get(s.from), b = round.get(s.to);
    if (!a || !b) continue;
    const together = Math.hypot(a.x - b.x, a.y - b.y) < 1; // both folded into one place: a ripple round it
    const curve = together ? { a, b: a, c: a } : curveBetween(a, b, a.r, b.r, 0.14);
    sparks.push({ key: s.key, group: s.group, from: s.from, to: together ? s.from : s.to, curve, born: s.born, tint: s.tint }); // a spark lights its whole wire
  }
  ease.keep((key) => { const id = key.slice(0, key.lastIndexOf("\n")); return need.has(id) || discs.has(id); });
  return { scene: { lights, wires, halos, sparks, covers, spots }, tails, here, need };
}
