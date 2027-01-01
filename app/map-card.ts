// Pinned cards on the chat map (kind "card"): how big each is at a zoom, when it is only a mark on its
// project's circle, how it keeps off what must be read, and the text on it. No React (map-pinned.tsx draws,
// map-paint.ts places).

export type CardTone = "ok" | "warn" | "bad" | "info";
export type Card = {
  id: string; chat: string; chatTitle: string; project: string; kind: "progress" | "number" | "status" | "series";
  title: string; text?: string; value?: number; max?: number; unit?: string; eta?: number; tone?: CardTone;
  importance: 1 | 2 | 3; points?: { t: number; v: number }[]; at: number; until: number;
};

// A card's line runs from its chat to the card, whichever way the server sent it: the other way round the
// chat would count as coming out of the card.
export const cardLinks = <L extends { from: string; to: string }>(links: L[]): L[] =>
  (links.some((l) => l.from.startsWith("card:")) ? links.map((l) => (l.from.startsWith("card:") ? { ...l, from: l.to, to: l.from } : l)) : links);

// #region size
export const CARD_FACE = { w: 170, h: 96 };           // world units; on screen no bigger than this many px
export const CARD_SLOT = { w: 186, h: 110 };          // the room the layout keeps for one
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
export const lastValue = (c: Pick<Card, "value" | "points">): number | undefined => c.points?.[c.points.length - 1]?.v ?? c.value;
export const clockText = (at: number): string => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function etaText(eta: number, now: number): { at: string; left: string } {
  const min = Math.ceil((eta - now) / 60_000);
  const left = min <= 0 ? "due" : min < 60 ? `in ${min} min` : min < 48 * 60 ? `in ${Math.floor(min / 60)} h ${min % 60} min` : `in ${Math.floor(min / 1440)} d`;
  return { at: clockText(eta), left };
}
// A series as the points of an SVG polyline in a w by h box: time across, value up.
export function sparkline(points: readonly { t: number; v: number }[], w: number, h: number): string {
  if (points.length < 2) return "";
  let t0 = Infinity, t1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const p of points) { t0 = Math.min(t0, p.t); t1 = Math.max(t1, p.t); v0 = Math.min(v0, p.v); v1 = Math.max(v1, p.v); }
  return points.map((p) => `${(((p.t - t0) / (t1 - t0 || 1)) * w).toFixed(1)},${(v1 === v0 ? h / 2 : h - 1 - ((p.v - v0) / (v1 - v0)) * (h - 2)).toFixed(1)}`).join(" ");
}
// #endregion
