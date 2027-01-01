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
export const CARD_FACE = { w: 170, h: 104 };           // world units; on screen no bigger than this many px
export const CARD_SLOT = { w: 186, h: 118 };          // the room the layout keeps for one
export const MARK_PX = 16;
const smooth = (a: number, b: number, x: number): number => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
// the smallest an important card is drawn; where a lesser one can be read (ramp: card in, mark out)
const FLOOR = { wide: 0.8, narrow: 0.68 };
const READ: Record<"wide" | "narrow", [number, number]> = { wide: [0.54, 0.66], narrow: [0.38, 0.5] };

// scale: of CARD_FACE, in screen px. card, mark: how far each shows. home: 0 beside its project's mark,
// 1 at its own place in the circle.
export type CardShow = { scale: number; card: number; mark: number; home: number };
// ke: the zoom as the project sees it (map-zoom.ts boost); open: how far its circle is open.
export function cardShow(importance: Card["importance"], ke: number, open: number, narrow: boolean): CardShow {
  const w = narrow ? "narrow" : "wide";
  if (importance === 3) return { scale: clamp(ke, FLOOR[w], 1), card: 1, mark: 0, home: Math.min(smooth(0.3, 0.62, ke), open) };
  // a lesser card shrinks with the map, to where it is left as its mark
  const scale = clamp(ke, READ[w][0], 1), card = smooth(...READ[w], ke) * open;
  return { scale, card, mark: importance === 2 ? 1 - card : 0, home: 1 };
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
// An important card of a circle that is not open touches its own project: on the side of its disc chosen once
// (map-shared.ts), turned up or down round that side to lie on no name and no disc. Where the whole card does
// not fit, its short form (title and value) does, which keeps its letters readable at a smaller size.
export type Round = { x: number; y: number; r: number };
export type Beside = { f: number; o: number; g: number }; // which form, angle and distance
export const BESIDE_GAP = 8;
export const CARD_SMALL = { w: 118, h: 44 }; // px of the short form at its own size
const WHOLE = [1, 0.9, 0.8], SMALL = [1, 0.85, 0.72, 0.6, 0.5];
const ANGLES = [0, -20, 20, -40, 40, -60, 60, -75, 75, -90, 90]; // degrees off level, negative upwards
export type BesideAt = { x: number; y: number; scale: number; small: boolean; at: Beside };
export function besideDisc(a: { x: number; y: number; r: number; reach: number; side: 1 | -1; scale: number; boxes: readonly Obstacle[]; discs: readonly Round[]; was?: Beside }): BesideAt {
  const forms = [...WHOLE.map((m) => ({ small: false, scale: a.scale * m, ...CARD_FACE })), ...SMALL.map((m) => ({ small: true, scale: m, ...CARD_SMALL }))];
  const gaps = [BESIDE_GAP, Math.max(BESIDE_GAP, a.reach - a.r + BESIDE_GAP)]; // at its disc, else past its own dots
  const place = ({ f, o, g }: Beside) => {
    const w = forms[f].w * forms[f].scale, h = forms[f].h * forms[f].scale, t = (ANGLES[o] * Math.PI) / 180, far = a.r + gaps[g];
    const x = a.x + a.side * (Math.cos(t) * far + (w / 2) * Math.min(1, Math.cos(t) * 2)), y = a.y + Math.sin(t) * far + (h / 2) * clamp(Math.sin(t) * 2, -1, 1);
    return { x, y, box: { x0: x - w / 2, y0: y - h / 2, x1: x + w / 2, y1: y + h / 2 } };
  };
  const covered = (b: Obstacle): number => {
    let sum = 0;
    for (const t of a.boxes) sum += Math.max(0, Math.min(b.x1, t.x1 + 5) - Math.max(b.x0, t.x0 - 5)) * Math.max(0, Math.min(b.y1, t.y1 + 4) - Math.max(b.y0, t.y0 - 4)); // a name's box is an estimate of its size
    for (const d of a.discs) {
      const into = d.r + 2 - Math.hypot(d.x - clamp(d.x, b.x0, b.x1), d.y - clamp(d.y, b.y0, b.y1));
      if (into > 0) sum += into * d.r * 2;
    }
    return sum;
  };
  const done = (at: Beside): BesideAt => { const p = place(at); return { x: p.x, y: p.y, scale: forms[at.f].scale, small: forms[at.f].small, at }; };
  let found: Beside | null = null, least: Beside = { f: forms.length - 1, o: 0, g: 0 }, over = Infinity;
  search: for (let f = 0; f < forms.length; f++) for (let g = 0; g < gaps.length; g++) for (let o = 0; o < ANGLES.length; o++) {
    const c = covered(place({ f, o, g }).box);
    if (!c) { found = { f, o, g }; break search; }
    if (f === forms.length - 1 && c < over) { over = c; least = { f, o, g }; }
  }
  // where it stood is kept while that is free and hardly smaller, so that it does not jump about with the zoom
  if (a.was && found && a.was.f <= found.f + 1 && forms[a.was.f].small === forms[found.f].small && !covered(place(a.was).box)) return done(a.was);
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
