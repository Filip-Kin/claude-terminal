// Pinned cards on the chat map (kind "card"): how big each is at a zoom, when it is only a mark on its
// project's circle, how it keeps off what must be read, and the text on it. No React (map-pinned.tsx draws,
// map-paint.ts places).

export type CardTone = "ok" | "warn" | "bad" | "info";
export type Card = {
  id: string; chat: string; chatTitle: string; project: string; kind: "progress" | "number" | "status" | "series";
  title: string; text?: string; value?: number; max?: number; unit?: string; eta?: number; tone?: CardTone;
  importance: 1 | 2 | 3; p?: Series; at: number; until: number;
};
// A series as the map object carries it (cards.ts compactSeries): seconds from t0 (ms), or evenly dt apart.
export type Series = { t0: number; dt?: number; t?: number[]; v: number[] };

// #region size
// A card is always drawn at this scale: screen px, one to one. Its title's capitals are then about 9 px high,
// the least that reads. It never shrinks with the map; where it does not fit it is its mark instead.
export const CARD_FACE = { w: 170, h: 104 };          // the whole card, and the most it takes on screen
export const CARD_SLOT = { w: 186, h: 118 };          // the room the layout keeps for one
export const CARD_SMALL = { w: 118, h: 44 };          // the short form: title and value
export const CARD_TINY = { w: 88, h: 40 };            // the least room it reads in, the letters as large: a status on two lines
const smooth = (a: number, b: number, x: number): number => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const READ: [number, number] = [0.54, 0.66];  // where a lesser card comes in (ramp: card in, mark out)
const WHOLE_AT: [number, number] = [0.7, 1.05]; // over which the short form grows to the whole

// gate: how far the zoom and the importance allow a card. full: 0 the short form, 1 the whole. home: 0 beside
// its project's disc, 1 at its own place in the circle.
export type CardShow = { gate: number; full: number; home: number };
// ke: the zoom as the project sees it (map-zoom.ts boost); open: how far its circle is open.
export function cardShow(importance: Card["importance"], ke: number, open: number): CardShow {
  const full = smooth(...WHOLE_AT, ke);
  if (importance === 3) return { gate: 1, full, home: Math.min(smooth(0.3, 0.62, ke), open) };
  return { gate: smooth(...READ, ke) * open, full, home: 1 };
}
// fit: how far the card has room (0 or 1, eased). What is not card is its mark; the least important has one
// only while its project's circle is open.
export function cardOrMark(importance: Card["importance"], gate: number, open: number, fit: number): { card: number; mark: number } {
  const card = gate * fit;
  return { card, mark: (importance === 1 ? open : 1) * (1 - card) };
}
// The mark: line and dot in screen px.
export const MARK_LINE: Record<Card["importance"], number> = { 1: 2, 2: 2.25, 3: 3.5 };
export const MARK_DOT: Record<Card["importance"], number> = { 1: 7, 2: 7, 3: 9 };
const ARC_STEP = 4; // between two arcs of one project
// The radius of the n-th arc round a disc (screen px): just outside it, drawn in where a neighbour or a name is
// nearer than that. Tight: it would have to lie on the disc itself or on the other thing, so it is no arc round
// the disc at all but a small ring beside it (MINI_ARC, placed as a dot is).
export const MINI_ARC = 4.5;
export function arcRadius(disc: number, want: number, line: number, n: number, at: { x: number; y: number }, boxes: readonly Obstacle[], discs: readonly Round[]): { r: number; tight: boolean } {
  let room = Infinity;
  for (const t of boxes) room = Math.min(room, Math.hypot(at.x - clamp(at.x, t.x0, t.x1), at.y - clamp(at.y, t.y0, t.y1)));
  for (const d of discs) room = Math.min(room, Math.hypot(at.x - d.x, at.y - d.y) - d.r);
  room -= line / 2 + 0.5;
  const out = want + line / 2 + 1.5 + n * ARC_STEP, least = disc + line / 2 + n * ARC_STEP;
  return { r: Math.max(least, Math.min(out, room)), tight: room < least };
}
// Where a dot or a tick stands: at the first of these angles (degrees) where it lies on nothing, beside the disc,
// else within its own disc. `was` is kept while it is free.
const SPOTS = [-35, 35, -145, 145, 0, 180, -65, -115, 65, 115, 90, -90];
export function dotSpot(disc: number, want: number, size: number, taken: number, at: { x: number; y: number }, boxes: readonly Obstacle[], discs: readonly Round[], was?: number): { r: number; a: number } {
  const r = want + 1.5;
  const free = (a: number) => {
    const t = (a * Math.PI) / 180, x = at.x + Math.cos(t) * r, y = at.y + Math.sin(t) * r, h = size / 2 + 0.5;
    return !covered({ x0: x - h, y0: y - h, x1: x + h, y1: y + h }, boxes, discs, 1);
  };
  const open = SPOTS.filter(free);
  const a = was !== undefined && !taken && open.includes(was) ? was : open[taken % Math.max(1, open.length)];
  return a === undefined ? { r: Math.max(0, disc - size / 2), a: -35 - taken * 60 } : { r, a };
}
// #endregion

// #region keeping off
export type Obstacle = { x0: number; y0: number; x1: number; y1: number };
export type Move = { dx: number; dy: number };
const STEP = 12, REACH = 420; // how finely free places are tried, and how far from its own a card goes
// How far a box (screen px) moves to lie on none of these: not at all where its own place is free, else as it
// moved last (`was`) while that is still free and about as near, so that it does not jump about as the map is
// zoomed, else the nearest free place. Nowhere free: it stays.
export function keepOff(box: Obstacle, there: readonly Obstacle[], was?: Move, gap = 4): Move {
  const near = there.filter((t) => t.x0 < box.x1 + REACH && box.x0 - REACH < t.x1 && t.y0 < box.y1 + REACH && box.y0 - REACH < t.y1);
  const free = (dx: number, dy: number) => near.every((t) => box.x0 + dx >= t.x1 + gap || t.x0 - gap >= box.x1 + dx || box.y0 + dy >= t.y1 + gap || t.y0 - gap >= box.y1 + dy);
  if (free(0, 0)) return { dx: 0, dy: 0 };
  for (let d = STEP; d <= REACH; d += STEP) {
    if (was && Math.hypot(was.dx, was.dy) <= d + 3 * STEP && free(was.dx, was.dy)) return was;
    const n = Math.max(8, Math.ceil((2 * Math.PI * d) / STEP));
    for (let i = 0; i < n; i++) {
      const t = -Math.PI / 2 + (2 * Math.PI * i) / n, dx = Math.cos(t) * d, dy = Math.sin(t) * d; // upwards first
      if (free(dx, dy)) return { dx, dy };
    }
  }
  return { dx: 0, dy: 0 };
}
// #endregion

// #region beside the disc
// A card of a circle that is not open touches its own project: on the side of its disc chosen once
// (map-shared.ts), turned up or down round that side, or on the other one, to lie on no name, no disc and no
// edge. Where the whole card does not fit, its short form does. Where neither does, it is a mark (clear).
export type Round = { x: number; y: number; r: number };
export type Beside = { f: number; s: 1 | -1; o: number; g: number }; // which form, side, angle and distance
export const BESIDE_GAP = 8;
const ANGLES = Array.from({ length: 19 }, (_, i) => (i % 2 ? -5 : 5) * (i + (i % 2))); // degrees off level, every 10, level first, then upwards and downwards in turn
export type BesideAt = { x: number; y: number; w: number; h: number; small: boolean; at: Beside };
// How much of a box lies on names or discs; `pad`: the room kept round each.
export function covered(b: Obstacle, boxes: readonly Obstacle[], discs: readonly Round[], pad = 0): number {
  let sum = 0;
  for (const t of boxes) sum += Math.max(0, Math.min(b.x1, t.x1 + pad) - Math.max(b.x0, t.x0 - pad)) * Math.max(0, Math.min(b.y1, t.y1 + pad) - Math.max(b.y0, t.y0 - pad));
  for (const d of discs) {
    const into = d.r + pad / 2 - Math.hypot(d.x - clamp(d.x, b.x0, b.x1), d.y - clamp(d.y, b.y0, b.y1));
    if (into > 0) sum += into * d.r * 2;
  }
  return sum;
}
export function besideDisc(a: { x: number; y: number; r: number; reach: number; side: 1 | -1; w: number; h: number; small: boolean; boxes: readonly Obstacle[]; discs: readonly Round[]; was?: Beside }): BesideAt {
  const forms = [{ w: a.w, h: a.h, small: a.small }, ...(a.w > CARD_SMALL.w ? [{ ...CARD_SMALL, small: true }] : []), { ...CARD_TINY, small: true }];
  const gaps = [BESIDE_GAP, Math.max(BESIDE_GAP, a.reach - a.r + BESIDE_GAP), 3, 14]; // at its disc, else past its own dots, else nearer or a little further
  const sides = [a.side, a.side === 1 ? -1 : 1] as const;
  const place = ({ f, s, o, g }: Beside) => {
    const { w, h } = forms[f] ?? forms[0], t = (ANGLES[o] * Math.PI) / 180, far = a.r + gaps[g];
    const x = a.x + s * (Math.cos(t) * far + (w / 2) * Math.min(1, Math.cos(t) * 2)), y = a.y + Math.sin(t) * far + (h / 2) * clamp(Math.sin(t) * 2, -1, 1);
    return { x, y, box: { x0: x - w / 2, y0: y - h / 2, x1: x + w / 2, y1: y + h / 2 } };
  };
  const done = (at: Beside): BesideAt => { const p = place(at), f = forms[at.f] ?? forms[0]; return { x: p.x, y: p.y, w: f.w, h: f.h, small: f.small, at }; };
  // only what is near enough to be under any of the places is looked at
  const far = Math.max(...gaps) + a.r + a.w + 4;
  const boxes = a.boxes.filter((t) => t.x0 < a.x + far && t.x1 > a.x - far && t.y0 < a.y + far && t.y1 > a.y - far), discs = a.discs.filter((d) => Math.abs(d.x - a.x) < far + d.r && Math.abs(d.y - a.y) < far + d.r);
  const over = (at: Beside) => covered(place(at).box, boxes, discs, 2);
  let found: Beside | null = null, least: Beside = { f: forms.length - 1, s: a.side, o: 0, g: 0 }, most = Infinity;
  search: for (let f = 0; f < forms.length; f++) for (const s of sides) for (let g = 0; g < gaps.length; g++) for (let o = 0; o < ANGLES.length; o++) {
    const c = over({ f, s, o, g });
    if (!c) { found = { f, s, o, g }; break search; }
    if (f === forms.length - 1 && c < most) { most = c; least = { f, s, o, g }; }
  }
  // where it stood is kept while that is free and no smaller form is all there is, so that it does not jump about with the zoom
  if (a.was && found && a.was.f <= found.f && !over(a.was)) return done(a.was);
  return done(found ?? least);
}
// #endregion

// #region text
const num = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
export const share = (c: Pick<Card, "value" | "max">): number => {
  const max = c.max ?? 100;
  return max > 0 ? clamp((c.value ?? 0) / max, 0, 1) : 0;
};
export const percentText = (c: Pick<Card, "value" | "max">): string => `${Math.floor(share(c) * 100)}%`;
// A count of things reads as "4 / 9 steps"; a share of a hundred or of bytes as its percent.
export const progressText = (c: Pick<Card, "value" | "max" | "unit">): string =>
  (c.unit && c.unit !== "%" && c.max !== undefined ? `${num(c.value ?? 0)} / ${num(c.max)} ${c.unit}` : percentText(c));
export const valueText = (v: number | undefined): string => (v === undefined ? "–" : num(v));
export const lastValue = (c: Pick<Card, "value" | "p">): number | undefined => c.value ?? c.p?.v[c.p.v.length - 1];
export const clockText = (at: number): string => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function etaText(eta: number, now: number): { at: string; left: string } {
  const min = Math.ceil((eta - now) / 60_000);
  const left = min <= 0 ? "due" : min < 60 ? `in ${min} min` : min < 48 * 60 ? `in ${Math.floor(min / 60)} h ${min % 60} min` : `in ${Math.floor(min / 1440)} d`;
  return { at: clockText(eta), left };
}
const seconds = (p: Series, i: number): number => p.t?.[i] ?? i * (p.dt ?? 0);
// How long the series spans: "6 d", "5 h", "12 min"; nothing under a minute.
export function spanText(p: Series | undefined): string {
  if (!p || p.v.length < 2) return "";
  const min = (seconds(p, p.v.length - 1) - seconds(p, 0)) / 60;
  return min >= 1440 ? `${Math.round(min / 1440)} d` : min >= 60 ? `${Math.round(min / 60)} h` : min >= 1 ? `${Math.round(min)} min` : "";
}
// A series as the points of an SVG polyline in a w by h box: time across, value up.
export function sparkline(p: Series | undefined, w: number, h: number): string {
  if (!p || p.v.length < 2) return "";
  const first = seconds(p, 0), span = seconds(p, p.v.length - 1) - first || 1;
  let v0 = Infinity, v1 = -Infinity;
  for (const v of p.v) { v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
  return p.v.map((v, i) => `${(((seconds(p, i) - first) / span) * w).toFixed(1)},${(v1 === v0 ? h / 2 : h - 1 - ((v - v0) / (v1 - v0)) * (h - 2)).toFixed(1)}`).join(" ");
}
// #endregion
