// The map's light and motion, on two canvases under the DOM nodes. It also drifts the nodes, so that a wire
// and its ends stay together. Behind: dust, project light, halos and wires, drawn again only when they change
// (the drift a few times a second) and moved by CSS during a pan. In front: sparks and rings, at 60 fps while
// something travels or the view moves. When nothing moves the loop stops and the last frame stays. A machine
// that cannot keep up (or has no GPU) gets fewer pixels, no dust and at last no drift and no ripples. One whose
// idle steps run slow keeps its last frame until sparks or a zoom run fast again, and for good the second time.
// Nothing while the tab is hidden; still with prefers-reduced-motion.
import type { Point } from "./chatmap-layout";
import { BEAT_MS, createRest, toBeat } from "./map-sleep";

export type Curve = { a: Point; c: Point; b: Point };
export type Wire = { from: string; to: string; curve: Curve; tint: string; alphaA: number; alphaB: number; width: number; stub?: number }; // stub: 0 the whole wire, 1 only its two ends when long
export type Light = { x: number; y: number; r: number; tint: string; power: number };
export type Halo = { id: string; x: number; y: number; rx: number; ry: number; tint: string; power: number; ring?: "waiting" | "notice" | "ready" | "found" };
export type Spark = { key: string; from: string; to: string; curve: Curve; born: number; tint: string; group?: string }; // born: performance.now(); group: its project, else the nearest light
export type Cover = { id: string; x: number; y: number; w: number; h: number; form?: number }; // a window: wires pass under it; form: how much of one it is yet, 0 to 1 (none: all)
// A project's border: a soft circle. fill and line: their strengths. glow: what asks or how loaded it is.
export type Region = { id: string; x: number; y: number; r: number; tint: string; fill: number; line: number; glow: number; ring?: "waiting" | "notice" | "ready" | "found" };
export type Scene = { regions?: Region[]; lights: Light[]; wires: Wire[]; halos: Halo[]; sparks: Spark[]; covers: Cover[]; spots: ReadonlyMap<string, Point> };
export type ViewNow = { x: number; y: number; k: number };

const TRAVEL_S = 0.6, LINGER_S = 1.2, COMET = 0.34, BLOOM_S = 0.55, DRIFT_PX = 2.6, WINDOW_DRIFT = 0.35, SLOW_STEP_MS = BEAT_MS, MARGIN_PX = 96, UNDER = 0.9, DUST = 150;
export const STUB_PX = 120; // how long an end of a stubbed wire is on screen
const STEPS = 5, SLOW_STEPS = 3, FREEZES = 2, THAW_FRAMES = 20; // idle steps looked at, how many slow ones freeze
const EARLY_MS = 20; // how long before its beat a timed redraw asks for frames
const GROUND = 0.25; // the light is soft: it is drawn at this share of the pixels
const SLOW_MS = 24, WARMUP_MS = 3000, GOOD_SPELLS = 10, CLIMBS = 2;
// what each level of quality draws: 0 all, 2 the least. layer: how often the back canvas follows the drift
// (it moves under 3 px a second, so a step is under half a pixel)
const LEVELS = [{ dpr: 2, layer: 125, dirty: 0 }, { dpr: 1, layer: 250, dirty: 200 }, { dpr: 0.75, layer: Infinity, dirty: 500 }];
const LIT_FULL = 4, LIT_MAX = 8; // lit wires in one project: this many at full strength, never more than the second
const VIOLET = "#a78bfa", SKY = "#38bdf8"; // a question; a notice

// #region pure
export function parseCurve(d: string): Curve | null {
  const n = d.match(/-?\d+(\.\d+)?(e-?\d+)?/g)?.map(Number);
  return n?.length === 6 ? { a: { x: n[0], y: n[1] }, c: { x: n[2], y: n[3] }, b: { x: n[4], y: n[5] } } : null;
}
export function along(q: Curve, u: number): Point {
  const v = 1 - u;
  return { x: v * v * q.a.x + 2 * v * u * q.c.x + u * u * q.b.x, y: v * v * q.a.y + 2 * v * u * q.c.y + u * u * q.b.y };
}
const mix = (a: Point, b: Point, u: number): Point => ({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u });
// The part of a wire between `u0` and `u1`, itself a curve.
export function segment(q: Curve, u0: number, u1: number): Curve {
  const a = along(q, u0), b = along(q, u1);
  return { a, b, c: mix(mix(q.a, q.c, u0), mix(q.c, q.b, u0), u1) };
}
const lengthOf = (q: Curve) => (Math.hypot(q.b.x - q.a.x, q.b.y - q.a.y) + Math.hypot(q.c.x - q.a.x, q.c.y - q.a.y) + Math.hypot(q.b.x - q.c.x, q.b.y - q.c.y)) / 2;
// How much of each end a long wire keeps as a stub of `len`; 0.5: all of it.
export const stubOf = (q: Curve, len: number): number => Math.min(0.5, len / lengthOf(q));
// A wire `stub` of the way (0 to 1) to being two stubs, `lenA` and `lenB` long: the opacity along it, from `a` at
// one end to `b` at the other, and how much of its glow is left. Its middle fades and its ends draw back. A wire
// under two stubs long stays whole, one over three goes all the way.
export function stubStops(q: Curve, lenA: number, lenB: number, stub: number, a: number, b: number): { stops: [number, number][]; glow: number } {
  const s = Math.max(0, Math.min(1, stub)) * Math.max(0, Math.min(1, lengthOf(q) / Math.max(lenA, lenB) - 2));
  const lerp = (from: number, to: number) => from + (to - from) * s, mid = (a + b) * 0.38 * (1 - s);
  return { stops: [[0, lerp(a * 1.15, a * 0.45)], [lerp(0.5, stubOf(q, lenA)), mid], [1 - lerp(0.5, stubOf(q, lenB)), mid], [1, lerp(b * 1.15, b * 0.45)]], glow: 1 - s };
}
// 0 below `from`, 1 above `to`, eased between.
const ramp = (from: number, to: number, x: number) => { const t = Math.max(0, Math.min(1, (x - from) / (to - from))); return t * t * (3 - 2 * t); };
export function hashOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) >>> 0;
  return h;
}
// Where an object floats from its place at second `t`, in screen pixels: its own slow period and phase.
export function driftOf(id: string, t: number, amp = DRIFT_PX): Point {
  const h = hashOf(id), turns = 2 + (h % 3), phase = (h % 628) / 100;
  return { x: Math.sin((t * 6.283 * turns) / 30 + phase) * amp, y: Math.cos((t * 6.283 * (turns + 1)) / 30 + phase * 1.7) * amp };
}
// A halo's breath at second `t`, -1 to 1: 4 to 6 seconds a breath, each object at its own point in it.
export function breathOf(id: string, t: number): number {
  const h = hashOf(id);
  return Math.sin((t * 6.283) / (4 + (h % 201) / 100) + (h % 628) / 100);
}
// A spark `age` seconds old: how far along its wire the head is (null once arrived) and how lit the wire is.
export function sparkAt(age: number, linger = LINGER_S): { head: number | null; glow: number } | null {
  if (age < 0 || age > TRAVEL_S + linger) return null;
  const f = age / TRAVEL_S;
  if (f < 1) return { head: f < 0.5 ? 2 * f * f : 1 - 2 * (1 - f) * (1 - f), glow: 1 };
  return { head: null, glow: (1 - (age - TRAVEL_S) / linger) ** 1.6 };
}
// Which wires of one project stay lit after their sparks arrived. `born` in seconds, `key` names the wire.
// A wire lit twice counts once; the more are lit, the faster they go dark, and only the newest are kept.
export function litOf(sparks: readonly { key: string; group: string; born: number }[], now: number): { key: string; glow: number }[] {
  const groups = new Map<string, Map<string, number>>();
  for (const s of sparks) {
    const age = now - s.born;
    if (age < TRAVEL_S || age > TRAVEL_S + LINGER_S) continue;
    let wires = groups.get(s.group);
    if (!wires) groups.set(s.group, (wires = new Map()));
    wires.set(s.key, Math.max(s.born, wires.get(s.key) ?? -Infinity));
  }
  return [...groups.values()].flatMap((wires) => {
    const share = Math.min(1, LIT_FULL / wires.size);
    return [...wires].sort((a, b) => b[1] - a[1]).slice(0, LIT_MAX).flatMap(([key, born]) => {
      const at = sparkAt(now - born, LINGER_S * Math.max(0.4, share));
      return at && at.glow > 0.01 ? [{ key, glow: at.glow * (0.5 + share / 2) }] : [];
    });
  });
}
// The light a point stands in: the nearest of the lights whose circle holds it, by name.
export function groupOf(p: Point, lights: readonly { x: number; y: number; r: number }[]): string {
  let best = "", near = 1;
  lights.forEach((l, i) => {
    const d = Math.hypot(p.x - l.x, p.y - l.y) / l.r;
    if (d < near) { near = d; best = String(i); }
  });
  return best;
}
// The quality after a second or so of frames (milliseconds between them): a level down when most ran slow. A
// spell of fast ones brings a level back, `climbs` times at most, so that it does not swing for ever. A machine
// without a GPU stays where it is put.
export type Pace = { level: number; good: number; climbs: number };
const middleOf = (values: readonly number[]) => [...values].sort((a, b) => a - b)[values.length >> 1];
export function paceAfter(p: Pace, frames: readonly number[]): Pace {
  if (!frames.length) return p;
  const middle = middleOf(frames);
  if (middle > SLOW_MS) return { ...p, level: Math.min(LEVELS.length - 1, p.level + 1), good: 0 };
  const good = middle < 18 ? p.good + 1 : 0;
  return good >= GOOD_SPELLS && p.level > 0 && p.climbs > 0 ? { level: p.level - 1, good: 0, climbs: p.climbs - 1 } : { ...p, good };
}
// When the loop runs next: 0 the next frame, else after that many ms, null not before something new arrives.
// `ages`: seconds since each spark was born (under 0: not begun), `drift` and `wait`: ms to the next drift
// step and to a redraw that was put off, Infinity for none.
export function nextWake(b: { shifting: boolean; ages: readonly number[]; ripples: boolean; drift: number; wait: number }): number | null {
  if (b.shifting || b.ages.some((a) => a < TRAVEL_S + BLOOM_S)) return 0;
  const glowing = b.ages.some((a) => a <= TRAVEL_S + LINGER_S);
  const ms = Math.min(glowing || b.ripples ? SLOW_STEP_MS : Infinity, b.drift, b.wait);
  return ms === Infinity ? null : ms;
}
// A colour for strokes on paper: more saturated and darker than the one that glows on a dark ground.
export function inkOf(r: number, g: number, b: number): [number, number, number] {
  const mean = (r + g + b) / 3, to = (c: number) => Math.round(Math.max(0, Math.min(255, (mean + (c - mean) * 1.35) * 0.78)));
  return [to(r), to(g), to(b)];
}
// Speck `i` of the dust on a `w` by `h` screen at second `t`, the view centred on world point (cx, cy). The
// nearer of its three depths moves more with a pan and drifts faster; all of it slower than the objects.
export function dustAt(i: number, t: number, cx: number, cy: number, w: number, h: number): { x: number; y: number; size: number; alpha: number } {
  let n = Math.imul(hashOf("dust" + i) ^ 0x5bd1e995, 2654435761) >>> 0; n = (Math.imul(n ^ (n >>> 15), 2246822519) >>> 0);
  const depth = 1 + (i % 3), wrap = (v: number, m: number) => ((v % m) + m) % m;
  return {
    x: wrap((n % 9973) / 9973 * w - cx * 0.05 * depth + t * 0.6 * depth * (n % 2 ? 1 : -1), w),
    y: wrap(((n >>> 13) % 9967) / 9967 * h - cy * 0.05 * depth - t * 0.35 * depth, h),
    size: 0.45 + depth * 0.28 + (n % 7) * 0.05,
    alpha: (0.07 + depth * 0.055) * (1 + 0.45 * Math.sin(t * (0.4 + (n % 9) / 12) + (n % 628) / 100)),
  };
}
// #endregion

// Canvas drawn by the processor: there is no GPU to fill the pixels.
function noGpu(): boolean {
  const gl = document.createElement("canvas").getContext("webgl");
  if (!gl) return true;
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return /swiftshader|llvmpipe|software/i.test(name);
}

// `before`: what places the nodes, run ahead of each frame drawn here, so that both show the same view.
export function createFx(canvas: HTMLCanvasElement, world: HTMLElement, view: () => ViewNow, before: (now: number) => void = () => {}) {
  const main = canvas.getContext("2d")!, under = document.createElement("canvas"), back = under.getContext("2d")!;
  const ground = document.createElement("canvas"), floor = ground.getContext("2d")!;
  under.className = canvas.className; under.setAttribute("aria-hidden", "true");
  Object.assign(under.style, { position: "absolute", left: "0", top: "0", right: "auto", bottom: "auto", transformOrigin: "0 0", pointerEvents: "none" });
  canvas.before(under);
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  let scene: Scene = { lights: [], wires: [], halos: [], sparks: [], covers: [], spots: new Map() };
  let moving: { el: HTMLElement; id: string; at?: string }[] = [];
  let covers = new Map<string, Cover>();
  let beat = 0; // a timed redraw waits for the first frame of this beat: the CSS rings step in that one
  let size = { w: 0, h: 0, dpr: 1 }, frame = 0, timer: ReturnType<typeof setTimeout> | undefined, painted = false, dirty = true, shifted = false, seenView = "", themeAt = -1e9, dark = true;
  let layer: { at: number; x: number; y: number; k: number } | null = null; // when and for which view `under` was drawn
  const bare = noGpu();
  let level = bare ? 2 : 0, speed = { level, good: 0, climbs: bare ? 0 : CLIMBS }, built = 0, stale = false, places = "", looks = ""; // stale: `under` shows an older look
  let pace: number[] = [], paced = 0, prev = 0;
  // the drift's clock: it stands at `frozen` while idle steps are too dear, and goes on from there (`lag` behind)
  let frozen: number | null = null, lag = 0, freezes = 0, timed = false, probe = 0, thaw: number[] = [];
  let steps: { from: number; to: number; slow: boolean }[] = [];
  const rest = createRest(performance.now()); // the float stands while nobody touches anything
  const began = performance.now();
  const colors = new Map<string, string>(), sprites = new Map<string, HTMLCanvasElement>();

  // a theme's colour as rgb "r,g,b"; `tint` is a CSS variable or a colour
  const rgb = (tint: string): string => {
    let out = colors.get(tint);
    if (out) return out;
    const raw = tint.startsWith("--") ? getComputedStyle(world).getPropertyValue(tint).trim() : tint;
    main.fillStyle = "#888888"; main.fillStyle = raw;
    const s = String(main.fillStyle);
    out = s.startsWith("#") ? [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16)).join(",") : s.slice(s.indexOf("(") + 1).split(",").slice(0, 3).join(",");
    if (!dark && tint !== "--bg" && tint !== "--text") { const [r, gr, b] = out.split(",").map(Number); out = inkOf(r, gr, b).join(","); }
    colors.set(tint, out);
    return out;
  };
  const rgba = (tint: string, a: number) => `rgba(${rgb(tint)},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
  const pale = (tint: string, by: number) => `rgb(${rgb(tint).split(",").map((c) => Math.round(Number(c) + (255 - Number(c)) * by)).join(",")})`;
  // one soft round patch per colour, drawn once: cheap to stamp hundreds of times
  const sprite = (tint: string): HTMLCanvasElement => {
    let s = sprites.get(tint);
    if (s) return s;
    s = document.createElement("canvas"); s.width = s.height = 128;
    const c = s.getContext("2d")!, gr = c.createRadialGradient(64, 64, 0, 64, 64, 64);
    for (let i = 0; i <= 10; i++) { const r = i / 10; gr.addColorStop(r, rgba(tint, (Math.exp(-4.2 * r * r) - Math.exp(-4.2)) / (1 - Math.exp(-4.2)))); }
    c.fillStyle = gr; c.fillRect(0, 0, 128, 128);
    sprites.set(tint, s);
    return s;
  };
  const formOf = (id: string) => { const c = covers.get(id); return c ? c.form ?? 1 : 0; };
  const mixed = (from: number, to: number, u: number) => from + (to - from) * u;
  // the outline `out` pixels off a window, as round as a node while it is barely one
  const frameOf = (g: CanvasRenderingContext2D, c: Cover, d: Point, out: number, px: number) => {
    const form = c.form ?? 1;
    g.roundRect(c.x + d.x - out * px, c.y + d.y - out * px, c.w + 2 * out * px, c.h + 2 * out * px, mixed(Math.min(c.w, c.h) / 2, 12, form) + out * px);
  };
  const stamp = (g: CanvasRenderingContext2D, tint: string, x: number, y: number, rx: number, ry: number, alpha: number) => {
    if (alpha <= 0.004) return;
    g.globalAlpha = Math.min(1, alpha); g.drawImage(sprite(tint), x - rx, y - ry, rx * 2, ry * 2); g.globalAlpha = 1;
  };
  const stroke = (g: CanvasRenderingContext2D, q: Curve, style: string | CanvasGradient, width: number) => {
    g.beginPath(); g.moveTo(q.a.x, q.a.y); g.quadraticCurveTo(q.c.x, q.c.y, q.b.x, q.b.y);
    g.strokeStyle = style; g.lineWidth = width; g.stroke();
  };
  const fade = (g: CanvasRenderingContext2D, a: Point, b: Point, stops: [number, string][]) => {
    const gr = g.createLinearGradient(a.x, a.y, b.x, b.y);
    for (const [u, c] of stops) gr.addColorStop(u, c);
    return gr;
  };
  // the tail of a spark: a filled sliver along the wire, thin and clear at its end, `half` wide at the head
  const comet = (g: CanvasRenderingContext2D, q: Curve, u0: number, u1: number, half: number, style: string | CanvasGradient) => {
    const N = 10, left: Point[] = [], right: Point[] = [];
    for (let i = 0; i <= N; i++) {
      const u = u0 + ((u1 - u0) * i) / N, p = along(q, u);
      const dx = (1 - u) * (q.c.x - q.a.x) + u * (q.b.x - q.c.x), dy = (1 - u) * (q.c.y - q.a.y) + u * (q.b.y - q.c.y), l = Math.hypot(dx, dy) || 1;
      const wide = half * (i / N) ** 1.4;
      left.push({ x: p.x - (dy / l) * wide, y: p.y + (dx / l) * wide }); right.push({ x: p.x + (dy / l) * wide, y: p.y - (dx / l) * wide });
    }
    g.beginPath(); g.moveTo(left[0].x, left[0].y);
    for (const p of left) g.lineTo(p.x, p.y);
    for (let i = N; i >= 0; i--) g.lineTo(right[i].x, right[i].y);
    g.fillStyle = style; g.fill();
  };

  // what a frame and the layer both need for the view they are drawn for
  const sight = (v: ViewNow, t: number) => {
    const px = 1 / v.k, still = calm.matches, fixed = still || level > 1; // px: one screen pixel, in world units
    const off = (id: string): Point => {
      if (fixed || !id) return { x: 0, y: 0 };
      const d = driftOf(id, t, DRIFT_PX * mixed(1, WINDOW_DRIFT, formOf(id))); // a window's text stays readable
      return { x: d.x * px, y: d.y * px };
    };
    const m = MARGIN_PX * px;
    const box = { x0: v.x - m, y0: v.y - m, x1: v.x + size.w * px + m, y1: v.y + size.h * px + m };
    const seen = (x: number, y: number, rx: number, ry: number) => x + rx >= box.x0 && x - rx <= box.x1 && y + ry >= box.y0 && y - ry <= box.y1;
    const moved = (q: Curve, from: string, to: string): Curve => {
      const a = off(from), b = off(to);
      return { a: { x: q.a.x + a.x, y: q.a.y + a.y }, b: { x: q.b.x + b.x, y: q.b.y + b.y }, c: { x: q.c.x + (a.x + b.x) / 2, y: q.c.y + (a.y + b.y) / 2 } };
    };
    const onScreen = (q: Curve) => seen((Math.min(q.a.x, q.b.x, q.c.x) + Math.max(q.a.x, q.b.x, q.c.x)) / 2, (Math.min(q.a.y, q.b.y, q.c.y) + Math.max(q.a.y, q.b.y, q.c.y)) / 2,
      (Math.max(q.a.x, q.b.x, q.c.x) - Math.min(q.a.x, q.b.x, q.c.x)) / 2, (Math.max(q.a.y, q.b.y, q.c.y) - Math.min(q.a.y, q.b.y, q.c.y)) / 2);
    return { px, still, fixed, off, seen, moved, onScreen };
  };
  const toWorld = (g: CanvasRenderingContext2D, v: ViewNow, margin: number, res = size.dpr) =>
    g.setTransform(res * v.k, 0, 0, res * v.k, (margin - v.x * v.k) * res, (margin - v.y * v.k) * res);

  // wires pass under windows: they fade out towards one, and what runs below is all but wiped
  const wipe = (g: CanvasRenderingContext2D, v: ViewNow, off: (id: string) => Point, seen: (x: number, y: number, rx: number, ry: number) => boolean) => {
    const px = 1 / v.k;
    g.globalCompositeOperation = "destination-out";
    for (const c of scene.covers) {
      const d = off(c.id), solid = ramp(0, 0.2, c.form ?? 1); // as soon as the window itself is solid
      if (!seen(c.x + c.w / 2, c.y + c.h / 2, c.w / 2, c.h / 2)) continue;
      for (const [out, alpha] of level ? [[0, UNDER]] : [[13, 0.3], [6, 0.45], [0, UNDER]]) { // the soft edge costs two fills more a window
        g.fillStyle = `rgba(0,0,0,${(alpha * solid).toFixed(3)})`; g.beginPath(); frameOf(g, c, d, out, px); g.fill();
      }
    }
  };

  // how long an end of a stubbed wire is: what a window hides of it is added, or a loose piece is left
  const stubLength = (id: string, px: number) => {
    const c = covers.get(id);
    return STUB_PX * px + (c ? (Math.min(c.w, c.h) / 2) * (c.form ?? 1) : 0);
  };

  // #region layer: dust, project light and the wires at rest
  const drawUnder = (v: ViewNow, t: number) => {
    const g = back, { px, fixed, off, seen, moved, onScreen } = sight(v, t), res = under.width / (size.w + 2 * MARGIN_PX);
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, under.width, under.height);
    g.globalCompositeOperation = dark ? "lighter" : "source-over"; // on a light ground added light is invisible
    g.lineCap = "round";
    toWorld(g, v, MARGIN_PX, res);
    for (const w of scene.wires) {
      const q = moved(w.curve, w.from, w.to);
      if (!onScreen(q)) continue;
      const ink = (a: number) => Math.min(dark ? 0.72 : 0.82, a * (dark ? 2.3 : 3.2)), a = ink(w.alphaA), b = ink(w.alphaB);
      const wide = w.width * (dark ? 1.35 : 1.45) * px;
      const { stops, glow } = stubStops(q, stubLength(w.from, px), stubLength(w.to, px), w.stub ?? 0, a, b);
      if (level < 2 && glow > 0.01) stroke(g, q, rgba(w.tint, Math.max(a, b) * (dark ? 0.17 : 0.12) * glow), wide * 4.5); // its glow
      // bright where it leaves its ends, faint in between, or gone there
      stroke(g, q, fade(g, q.a, q.b, stops.map(([u, alpha]) => [u, rgba(w.tint, alpha)])), wide);
    }
    wipe(g, v, off, seen);
    // the light goes behind them, from its own small canvas: a screen full of soft pools costs little there
    const f = floor;
    f.setTransform(1, 0, 0, 1, 0, 0); f.clearRect(0, 0, ground.width, ground.height);
    f.globalCompositeOperation = dark ? "lighter" : "source-over";
    toWorld(f, v, MARGIN_PX, res * GROUND);
    // a project's light: a pool at its heart and three lobes that wander, so two projects run into one another
    const lamp = dark ? 1 : 0.42;
    for (const l of scene.lights) {
      if (!seen(l.x, l.y, l.r * 1.6, l.r * 1.6)) continue;
      const id = l.tint + l.x, pulse = 1 + (fixed ? 0 : 0.1 * breathOf(id, t));
      const soft = lamp * Math.max(0.4, Math.min(1, 320 / (l.r * v.k))); // a light that fills the screen is a wash
      stamp(f, l.tint, l.x, l.y, l.r * 1.35, l.r * 1.35, l.power * pulse * soft);
      for (let i = 0; i < (level < 2 ? 3 : 1); i++) {
        const turn = (hashOf(id) % 628) / 100 + i * 2.094 + (fixed ? 0 : Math.sin(t / 9 + i) * 0.35), far = l.r * (0.42 + 0.1 * i);
        stamp(f, l.tint, l.x + Math.cos(turn) * far, l.y + Math.sin(turn) * far, l.r * 0.8, l.r * 0.8, l.power * 0.55 * soft);
      }
    }
    // and one under every object in it
    for (const h of scene.halos) {
      const d = off(h.id), form = formOf(h.id), rx = mixed(Math.max(h.rx * 2.1, 46 * px), h.rx * 1.25, form), ry = mixed(Math.max(h.ry * 2.1, 46 * px), h.ry * 1.3, form);
      if (seen(h.x, h.y, rx, ry)) stamp(f, h.tint, h.x + d.x, h.y + d.y, rx, ry, (0.05 + h.power * mixed(0.14, 0.06, form)) * lamp * mixed(1, 0.6, ramp(0.65, 0.95, v.k)));
    }
    for (const h of scene.halos) { // the glow of each node, close round it
      const d = off(h.id), x = h.x + d.x, y = h.y + d.y;
      if (!seen(x, y, h.rx * 2, h.ry * 2)) continue;
      const breath = fixed ? 0 : breathOf(h.id, t), swell = 1 + 0.12 * breath, soft = lamp * (dark ? 1 : 1.35);
      stamp(f, h.tint, x, y, h.rx * swell, h.ry * swell, h.power * (1 + 0.22 * breath) * soft);
      stamp(f, h.tint, x, y, h.rx * 0.68 * swell, h.ry * 0.68 * swell, h.power * 0.5 * soft * (1 - formOf(h.id)));
    }
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = "destination-over"; // each thing goes behind what is drawn
    g.drawImage(ground, 0, 0, under.width, under.height);
    // the regions behind all of it (drawn under: what is drawn first is on top)
    toWorld(g, v, MARGIN_PX, res);
    for (const o of scene.regions ?? []) {
      if (!seen(o.x, o.y, o.r, o.r)) continue;
      const mark = o.ring === "waiting" ? VIOLET : o.ring === "notice" ? SKY : o.ring === "ready" ? "--accent" : o.ring === "found" ? "--text" : o.tint;
      const circle = () => { g.beginPath(); g.arc(o.x, o.y, o.r, 0, 6.2832); };
      circle(); g.strokeStyle = rgba(mark, o.line); g.lineWidth = (o.ring ? 2.4 : 1.4) * px; g.stroke();
      if (o.glow > 0.01) { circle(); g.strokeStyle = rgba(mark, o.glow * 0.45); g.lineWidth = 9 * px; g.stroke(); }
      circle(); g.fillStyle = rgba(o.tint, o.fill); g.fill();
    }
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (dark && level === 0) {
      g.setTransform(res, 0, 0, res, 0, 0);
      const cx = v.x + size.w / 2 / v.k, cy = v.y + size.h / 2 / v.k, w = size.w + 2 * MARGIN_PX, h = size.h + 2 * MARGIN_PX;
      const count = Math.round(DUST * Math.min(1, (size.w * size.h) / 1_300_000 + 0.25));
      for (let i = 0; i < count; i++) {
        const d = dustAt(i, fixed ? 0 : t, cx, cy, w, h);
        if (i % 11 === 0) stamp(g, "#c9b8a8", d.x, d.y, d.size * 5, d.size * 5, d.alpha * 0.7);
        g.fillStyle = `rgba(226,214,204,${d.alpha.toFixed(3)})`; g.fillRect(d.x, d.y, d.size, d.size);
      }
    }
    layer = { at: t, x: v.x, y: v.y, k: v.k };
    built = performance.now(); stale = false;
    // the nodes float with their wires, in the same step; only those on screen are touched
    for (const m of moving) {
      const spot = scene.spots.get(m.id);
      if (!spot || !seen(spot.x, spot.y, 200, 150)) continue;
      const d = off(m.id);
      if (fixed) { if (m.el.style.translate) m.el.style.translate = ""; continue; }
      const step = 0.5 * px, to = `${(Math.round(d.x / step) * step).toFixed(2)}px ${(Math.round(d.y / step) * step).toFixed(2)}px`;
      if (to !== m.at) m.el.style.translate = m.at = to;
    }
  };
  // #endregion

  // #region frame: the layer, then sparks, then what stands round the nodes
  const theme = (now: number) => {
    if (now - themeAt <= 1000) return; // the theme can change under the map
    themeAt = now;
    if (!getComputedStyle(world).getPropertyValue("--bg").trim()) return;
    colors.delete("--bg");
    const [r, gr, b] = rgb("--bg").split(",").map(Number), next = r + gr + b < 384;
    if (next !== dark) { dark = next; colors.clear(); sprites.clear(); layer = null; }
  };

  const draw = (now: number, fresh: boolean) => {
    theme(now);
    const v = view(), q_ = LEVELS[level], fixed = calm.matches || level > 1;
    stale ||= fresh;
    const shoved = shifted;
    shifted = false;
    const gone = !layer || Math.abs(v.k / layer.k - 1) > (level ? 0.3 : 0.12) || Math.abs(v.x - layer.x) * v.k > MARGIN_PX || Math.abs(v.y - layer.y) * v.k > MARGIN_PX;
    const settled = !!layer && level > 0 && !shifting && (layer.x !== v.x || layer.y !== v.y || layer.k !== v.k); // redrawn sharp once a pan ends
    if (gone || settled || shoved || (stale && now - built >= q_.dirty) || (!fixed && frozen === null && !rest.resting() && now - built >= q_.layer - 4)) drawUnder(v, (frozen ?? rest.time(now) - lag) / 1000);
    // the back canvas was drawn for the view of a moment ago: it is moved to this one
    const l = layer!, zoom = v.k / l.k;
    const shift = `translate(${((l.x - v.x) * v.k - MARGIN_PX * zoom).toFixed(2)}px, ${((l.y - v.y) * v.k - MARGIN_PX * zoom).toFixed(2)}px) scale(${zoom})`;
    if (shift !== under.style.transform) under.style.transform = shift;
    // in front, everything stands where the layer has it
    const g = main, t = now / 1000, { px, still, off, seen, moved, onScreen } = sight(v, l.at), quiet = still || level > 1 || frozen !== null;
    const ringed = scene.halos.some((h) => h.ring && seen(h.x, h.y, h.rx * 2, h.ry * 2));
    const content = ringed || scene.sparks.some((s) => sparkAt((now - s.born) / 1000));
    if (!content && !painted) return false; // nothing in front, and nothing to take away
    painted = content;
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = "source-over"; g.clearRect(0, 0, canvas.width, canvas.height);
    toWorld(g, v, 0);
    g.globalCompositeOperation = dark ? "lighter" : "source-over";
    g.lineCap = "round";

    const scale = Math.max(1, Math.min(1.45, 0.9 + v.k * 0.35));
    const live: { s: Spark; key: string; group: string; born: number; q: Curve }[] = [];
    for (const s of scene.sparks) {
      const age = (now - s.born) / 1000;
      if (s.from === s.to || age < 0 || age > TRAVEL_S + LINGER_S) continue;
      const q = moved(s.curve, s.from, s.to);
      live.push({ s, q, key: s.from < s.to ? `${s.from} ${s.to}` : `${s.to} ${s.from}`, group: s.group ?? groupOf(s.curve.b, scene.lights), born: s.born / 1000 });
    }
    const afterglow = new Map(litOf(live, t).map((w) => [w.key, w.glow]));
    for (const { s, q, key } of live) { // the wire a spark ran on glows on for a while
      const glow = afterglow.get(key);
      if (glow === undefined) continue;
      afterglow.delete(key); // once, however many ran on it
      if (!onScreen(q)) continue;
      stroke(g, q, rgba(s.tint, (dark ? 0.14 : 0.16) * glow), 9 * px);
      stroke(g, q, rgba(s.tint, (dark ? 0.6 : 0.8) * glow), 2.2 * px);
    }
    for (const { s, q } of live) {
      const at = sparkAt((now - s.born) / 1000)!;
      if (at.head === null || !onScreen(q)) continue;
      if (still) { stroke(g, q, rgba(s.tint, 0.6), 1.8 * px); continue; }
      const head = at.head;
      const from = Math.max(0, head - COMET), tip = along(q, head);
      if (head > 0.01) { // the wire lights from its start to the head
        const lit = segment(q, 0, head);
        stroke(g, lit, fade(g, lit.a, lit.b, [[0, rgba(s.tint, dark ? 0.1 : 0.25)], [1, rgba(s.tint, dark ? 0.7 : 0.95)]]), 2.4 * px);
      }
      if (head - from > 0.005) {
        const tail = along(q, from);
        if (level < 2) comet(g, q, from, head, 8.5 * scale * px, fade(g, tail, tip, [[0, rgba(s.tint, 0)], [1, rgba(s.tint, 0.32)]]));
        comet(g, q, from, head, 4 * scale * px, fade(g, tail, tip, [[0, rgba(s.tint, 0)], [0.55, rgba(s.tint, dark ? 0.7 : 0.9)], [1, dark ? pale(s.tint, 0.55) : rgba(s.tint, 1)]]));
      }
      stamp(g, s.tint, tip.x, tip.y, 26 * scale * px, 26 * scale * px, dark ? 1 : 0.7);
      g.beginPath(); g.arc(tip.x, tip.y, 4 * scale * px, 0, 6.2832); g.fillStyle = dark ? pale(s.tint, 0.88) : rgba(s.tint, 1); g.fill();
    }
    if (live.length) wipe(g, v, off, seen); // only the sparks are here to be wiped, and a window is a lot of pixels
    g.globalCompositeOperation = dark ? "lighter" : "source-over";
    for (const h of scene.halos) {
      const d = off(h.id), x = h.x + d.x, y = h.y + d.y;
      if (!h.ring || !seen(x, y, h.rx * 2, h.ry * 2)) continue;
      const box = covers.get(h.id);
      // the outline `out` pixels off the node or the window
      const around = (out: number) => {
        g.beginPath();
        if (box) frameOf(g, box, d, out, px);
        else g.ellipse(x, y, h.rx / 2.2 + out * px, h.ry / 2.2 + out * px, 0, 0, 6.2832);
      };
      if (h.ring === "ready") { // a steady warm ring, a soft light going round it
        for (const [width, alpha] of [[11, 0.1], [6, 0.18], [2.2, 0.85]]) { around(6); g.strokeStyle = rgba("--accent", alpha); g.lineWidth = width * px; g.stroke(); }
        if (quiet) continue;
        const turn = ((t / 4.5 + (hashOf(h.id) % 100) / 100) % 1) * 6.2832, reach = box ? Math.hypot(box.w, box.h) / 2 : h.rx / 2.2 + 6 * px;
        g.save(); around(6);
        const sheen = g.createRadialGradient(x + Math.cos(turn) * reach, y + Math.sin(turn) * reach, 0, x + Math.cos(turn) * reach, y + Math.sin(turn) * reach, reach * 0.9);
        sheen.addColorStop(0, dark ? "rgba(255,222,204,.55)" : "rgba(255,255,255,.9)"); sheen.addColorStop(1, "rgba(255,236,224,0)");
        g.strokeStyle = sheen; g.lineWidth = 2.6 * px; g.stroke(); g.restore();
        continue;
      }
      const tint = h.ring === "waiting" ? VIOLET : h.ring === "notice" ? SKY : "--text", rings = quiet ? 1 : 3;
      for (let i = 0; i < rings; i++) { // ripples that ease outward
        const f = quiet ? 0.25 : (t / 2.4 + i / rings + (hashOf(h.id) % 100) / 100) % 1, out = 3 + (1 - (1 - f) * (1 - f)) * 36, a = (1 - f) ** 1.4 * Math.min(1, f * 8);
        around(out); g.strokeStyle = rgba(tint, a * 0.16); g.lineWidth = 8 * px; g.stroke();
        g.strokeStyle = rgba(tint, a * 0.85); g.lineWidth = 2 * px; g.stroke();
      }
    }
    for (const { s, q } of live) { // arrival: a small bloom on what received it
      const since = (now - s.born) / 1000 - TRAVEL_S;
      if (still || since < 0 || since > BLOOM_S) continue;
      const f = since / BLOOM_S, e = 1 - (1 - f) ** 3, box = covers.get(s.to), d = off(s.to), r = (10 + e * 20) * scale * px;
      const form = formOf(s.to); // a window takes the bloom as a frame, a node as a ring, and in between some of both
      if (box) {
        g.beginPath(); frameOf(g, box, d, 2 + e * 12, px);
        g.strokeStyle = rgba(s.tint, 0.16 * (1 - f) * form); g.lineWidth = 10 * px; g.stroke();
        g.strokeStyle = rgba(s.tint, 0.7 * (1 - f) * form); g.lineWidth = 1.6 * px; g.stroke();
      }
      if (form < 1 && seen(q.b.x, q.b.y, r * 2, r * 2)) {
        const fade_ = (1 - f) ** 2 * (1 - form);
        stamp(g, s.tint, q.b.x, q.b.y, r * 1.7, r * 1.7, 0.75 * fade_);
        g.beginPath(); g.arc(q.b.x, q.b.y, r, 0, 6.2832); g.strokeStyle = rgba(s.tint, 0.6 * fade_); g.lineWidth = 1.5 * px; g.stroke();
      }
    }
    for (const s of scene.sparks) {
      const at = sparkAt((now - s.born) / 1000), spot = scene.spots.get(s.from);
      if (!at || s.from !== s.to || !spot) continue; // work inside what one node stands for: a ripple round it
      const d = off(s.from), r = (26 + (1 - at.glow) * 30) * px;
      stamp(g, s.tint, spot.x + d.x, spot.y + d.y, r * 1.6, r * 1.6, at.glow * 0.45);
    }
    g.globalCompositeOperation = "source-over";
    return ringed && !quiet; // the ripples go on
  };
  // #endregion

  const fit = () => {
    const dpr = Math.min(LEVELS[level].dpr, window.devicePixelRatio || 1);
    size.dpr = dpr;
    canvas.width = Math.round(size.w * dpr); canvas.height = Math.round(size.h * dpr);
    under.width = Math.round((size.w + 2 * MARGIN_PX) * dpr); under.height = Math.round((size.h + 2 * MARGIN_PX) * dpr);
    under.style.width = `${size.w + 2 * MARGIN_PX}px`; under.style.height = `${size.h + 2 * MARGIN_PX}px`;
    ground.width = Math.ceil(under.width * GROUND); ground.height = Math.ceil(under.height * GROUND);
    layer = null; dirty = true; painted = false;
    wake();
  };
  let shifting = false, spent: number[] = [];

  // #region idle steps: what one costs is the time to the frame after it, or a long task over it
  const judge = () => {
    if (frozen !== null || steps.filter((s) => s.slow).length < SLOW_STEPS) return;
    frozen = rest.time(performance.now()) - lag; freezes++; steps = []; thaw = [];
    canvas.dataset.drift = "frozen";
  };
  const measure = (from: number) => {
    const step = { from, to: Infinity, slow: false };
    steps = [...steps.slice(1 - STEPS), step];
    cancelAnimationFrame(probe);
    probe = requestAnimationFrame((next) => { step.to = next; step.slow ||= next - from > SLOW_MS; judge(); });
  };
  const longTasks = typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("longtask")
    ? new PerformanceObserver((list) => {
      for (const e of list.getEntries()) for (const s of steps) if (e.startTime < s.to && e.startTime + e.duration > s.from) s.slow = true;
      judge();
    }) : null;
  longTasks?.observe({ type: "longtask" });
  // sparks or a zoom that run fast bring a frozen drift back, once
  const warmer = (gap: number, now: number) => {
    if (frozen === null || freezes >= FREEZES || thaw.push(gap) < THAW_FRAMES) return;
    if (middleOf(thaw) <= SLOW_MS) { lag = rest.time(now) - frozen; frozen = null; delete canvas.dataset.drift; }
    thaw = [];
  };
  // #endregion

  const tick = (now: number) => {
    frame = 0;
    if (now < beat - 1) { frame = requestAnimationFrame(tick); return; } // woken early: nothing is drawn yet
    beat = 0;
    rest.check(now);
    before(now);
    // only frames that follow one another say how fast the machine is: a loop that slept says nothing
    const gap = now - prev, idled = timed;
    timed = false;
    if (prev && gap < 1000) {
      warmer(gap, now);
      if (now - began > WARMUP_MS) { pace.push(gap); paced += gap; }
    }
    if (paced >= 1000) {
      speed = paceAfter(speed, pace);
      pace = []; paced = 0;
      if (speed.level !== level) { level = speed.level; fit(); }
      // what it costs, for whoever looks: the level and the middle time of a draw
      if (spent.length) canvas.dataset.fx = `level ${level} draw ${[...spent].sort((a, b) => a - b)[spent.length >> 1].toFixed(2)} ms`;
      spent = [];
    }
    const v = view(), key = `${v.x} ${v.y} ${v.k}`;
    shifting = key !== seenView;
    const fresh = dirty;
    seenView = key; dirty = false;
    const t0 = performance.now();
    const ripples = draw(now, fresh);
    spent.push(performance.now() - t0);
    if (spent.length > 240) spent.shift();
    const ages = scene.sparks.map((s) => (now - s.born) / 1000);
    // woken by its own timer with nothing new: an idle step, and its cost is what the drift costs
    if (idled && !fresh && !shifting && now - began > WARMUP_MS && frozen === null && !rest.resting() && !ages.some((a) => a <= TRAVEL_S + LINGER_S)) measure(now);
    const next = nextWake({
      shifting, ripples, ages,
      drift: calm.matches || level > 1 || frozen !== null || rest.resting() ? Infinity : LEVELS[level].layer, wait: stale ? Math.max(0, built + LEVELS[level].dirty - now) : Infinity,
    });
    cancelAnimationFrame(frame); clearTimeout(timer); // fit() above may have asked for a frame already
    frame = 0; timer = undefined; prev = 0;
    if (next === 0) { prev = now; frame = requestAnimationFrame(tick); }
    else if (next !== null) {
      // a little before its beat: a timer late by less than a frame still draws with the rings
      // (the beat at least `next` less half a beat away: every beat for ripples, every second one for the float)
      const wait = toBeat(now, next - BEAT_MS / 2 - EARLY_MS, EARLY_MS), at = now + wait + EARLY_MS;
      timer = setTimeout(() => { timed = true; wake(at); }, wait);
    }
    const state = next === null ? "asleep" : next === 0 ? "running" : "waiting";
    if (state !== canvas.dataset.loop) canvas.dataset.loop = state;
  };
  function wake(at = 0) {
    if (!at) beat = 0; // something new: the next frame
    if (frame || document.hidden) return;
    beat = at;
    clearTimeout(timer); timer = undefined;
    frame = requestAnimationFrame(tick);
  }
  const halt = () => { cancelAnimationFrame(frame); cancelAnimationFrame(probe); clearTimeout(timer); frame = 0; timer = undefined; prev = 0; timed = false; steps = []; };
  const run = () => { halt(); rest.input(performance.now()); wake(); };
  // any touch of the page brings the float back
  const TOUCHES = ["pointermove", "pointerdown", "wheel", "keydown"] as const, heard = { capture: true, passive: true } as const;
  const touched = () => { if (rest.input(performance.now())) wake(); };
  for (const type of TOUCHES) window.addEventListener(type, touched, heard);
  // what can change the look while the loop sleeps and no new scene comes
  const restyle = () => { themeAt = -1e9; dirty = true; wake(); };
  const paper = window.matchMedia("(prefers-color-scheme: light)"), themed = new MutationObserver(restyle);
  themed.observe(document.documentElement, { attributes: true });
  paper.addEventListener("change", restyle); calm.addEventListener("change", restyle);
  document.addEventListener("visibilitychange", run);
  run();

  // a load ring eases to its new value (it is the node's CSS that draws it)
  try { CSS.registerProperty({ name: "--load", syntax: "<number>", inherits: false, initialValue: "0" }); }
  catch (e) { if ((e as DOMException).name !== "InvalidModificationError") console.error("[map-fx] load rings not eased:", e); } // registered by an earlier map

  return {
    scene(next: Scene) {
      scene = next;
      covers = new Map(next.covers.map((c) => [c.id, c]));
      moving = [...world.querySelectorAll<HTMLElement>("[data-drift]")].map((el) => ({ el, id: el.dataset.drift! }));
      if (!calm.matches) for (const el of world.querySelectorAll<HTMLElement>(".cm-load")) el.style.transition = "--load .9s ease-in-out";
      // the back canvas follows at once when something on it moved (a zoom), in its own time when only its light did
      const at = (n: number) => Math.round(n);
      const where = `${(next.regions ?? []).map((o) => [at(o.x), at(o.y), at(o.r)])};${next.wires.map((w) => [at(w.curve.a.x), at(w.curve.a.y), at(w.curve.b.x), at(w.curve.b.y)])};${next.halos.map((h) => [at(h.x), at(h.y)])};${next.covers.map((c) => [at(c.x), at(c.y), at(c.w), at(c.h)])};${next.lights.map((l) => [at(l.x), at(l.y), at(l.r)])}`;
      const how = `${(next.regions ?? []).map((o) => [o.tint, o.ring, at(o.fill * 100), at(o.line * 25), at(o.glow * 25)])};${next.lights.map((l) => [l.tint, l.power])};${next.wires.map((w) => [w.tint, at(w.alphaA * 25), at(w.alphaB * 25), w.width, at((w.stub ?? 0) * 100)])};${next.halos.map((h) => [h.tint, at(h.power * 25), h.ring])};${next.covers.map((c) => at((c.form ?? 1) * 100))}`;
      if (where !== places) { places = where; shifted = true; }
      if (how !== looks) { looks = how; dirty = true; }
      const v = view(), now = performance.now();
      if (dirty || shifted || `${v.x} ${v.y} ${v.k}` !== seenView || next.sparks.some((s) => (now - s.born) / 1000 <= TRAVEL_S + LINGER_S)) wake();
      else if (now - themeAt > 1000) { const was = dark; theme(now); if (dark !== was) { dirty = true; wake(); } }
    },
    follow() { wake(); }, // the view moved and no new scene comes: a pan
    resize(w: number, h: number) {
      size = { ...size, w, h };
      fit();
    },
    stop() {
      halt(); themed.disconnect(); longTasks?.disconnect();
      paper.removeEventListener("change", restyle); calm.removeEventListener("change", restyle);
      document.removeEventListener("visibilitychange", run); under.remove();
      for (const type of TOUCHES) window.removeEventListener(type, touched, heard);
    },
  };
}
