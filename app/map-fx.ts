// The map's light: project glows, wires, node halos and the sparks on the wires, on one canvas under the
// DOM nodes. It also drifts the nodes, so that a wire and its ends stay together. Drawn at 60 fps while
// something travels or the view moves, else 30; not at all while the tab is hidden; still with
// prefers-reduced-motion.
import type { Point } from "./chatmap-layout";

export type Curve = { a: Point; c: Point; b: Point };
export type Wire = { from: string; to: string; curve: Curve; tint: string; alphaA: number; alphaB: number; width: number; stub?: boolean }; // stub: only its two ends when long
export type Light = { x: number; y: number; r: number; tint: string; power: number };
export type Halo = { id: string; x: number; y: number; rx: number; ry: number; tint: string; power: number; ring?: "waiting" | "ready" | "found" };
export type Spark = { key: string; from: string; to: string; curve: Curve; born: number; tint: string; stub?: boolean }; // born: performance.now()
export type Cover = { id: string; x: number; y: number; w: number; h: number }; // a window: wires pass under it
export type Scene = { lights: Light[]; wires: Wire[]; halos: Halo[]; sparks: Spark[]; covers: Cover[]; spots: ReadonlyMap<string, Point> };
export type ViewNow = { x: number; y: number; k: number };

const TRAVEL_S = 0.62, LINGER_S = 0.8, TAIL = 12, DRIFT_PX = 2.6, IDLE_MS = 33, STUB_PX = 120, UNDER = 0.9;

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
// How much of each end a long wire keeps as a stub of `len`; 0.5: all of it, it is short enough.
export function stubOf(q: Curve, len: number): number {
  const length = (Math.hypot(q.b.x - q.a.x, q.b.y - q.a.y) + Math.hypot(q.c.x - q.a.x, q.c.y - q.a.y) + Math.hypot(q.b.x - q.c.x, q.b.y - q.c.y)) / 2;
  return length > len * 2.5 ? len / length : 0.5;
}
export function hashOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) >>> 0;
  return h;
}
// Where an object floats from its place at second `t`, in screen pixels: its own slow period and phase.
export function driftOf(id: string, t: number): Point {
  const h = hashOf(id), turns = 2 + (h % 3), phase = (h % 628) / 100;
  return { x: Math.sin((t * 6.283 * turns) / 30 + phase) * DRIFT_PX, y: Math.cos((t * 6.283 * (turns + 1)) / 30 + phase * 1.7) * DRIFT_PX };
}
// A spark `age` seconds old: how far along its wire the head is (null once arrived) and how lit the wire is.
export function sparkAt(age: number): { head: number | null; glow: number } | null {
  if (age < 0 || age > TRAVEL_S + LINGER_S) return null;
  const f = age / TRAVEL_S;
  return f < 1 ? { head: f * f * (3 - 2 * f), glow: 1 } : { head: null, glow: 1 - (age - TRAVEL_S) / LINGER_S };
}
// #endregion

export function createFx(canvas: HTMLCanvasElement, world: HTMLElement, view: () => ViewNow) {
  const g = canvas.getContext("2d")!;
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  let scene: Scene = { lights: [], wires: [], halos: [], sparks: [], covers: [], spots: new Map() };
  let moving: { el: HTMLElement; id: string }[] = [];
  let size = { w: 0, h: 0, dpr: 1 }, frame = 0, last = 0, dirty = true, seenView = "", themeAt = -1e9, dark = true;
  const colors = new Map<string, string>(), sprites = new Map<string, HTMLCanvasElement>();

  // a theme's colour as rgb "r,g,b"; `tint` is a CSS variable or a colour
  const rgb = (tint: string): string => {
    let out = colors.get(tint);
    if (out) return out;
    const raw = tint.startsWith("--") ? getComputedStyle(world).getPropertyValue(tint).trim() : tint;
    g.fillStyle = "#888888"; g.fillStyle = raw;
    const s = String(g.fillStyle);
    out = s.startsWith("#") ? [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16)).join(",") : s.slice(s.indexOf("(") + 1).split(",").slice(0, 3).join(",");
    colors.set(tint, out);
    return out;
  };
  const rgba = (tint: string, a: number) => `rgba(${rgb(tint)},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
  // one soft round patch per colour, drawn once: cheap to stamp hundreds of times
  const sprite = (tint: string): HTMLCanvasElement => {
    let s = sprites.get(tint);
    if (s) return s;
    s = document.createElement("canvas"); s.width = s.height = 128;
    const c = s.getContext("2d")!, gr = c.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, rgba(tint, 1)); gr.addColorStop(0.35, rgba(tint, 0.55)); gr.addColorStop(0.65, rgba(tint, 0.18)); gr.addColorStop(1, rgba(tint, 0));
    c.fillStyle = gr; c.fillRect(0, 0, 128, 128);
    sprites.set(tint, s);
    return s;
  };
  const stamp = (tint: string, x: number, y: number, rx: number, ry: number, alpha: number) => {
    if (alpha <= 0.004) return;
    g.globalAlpha = Math.min(1, alpha); g.drawImage(sprite(tint), x - rx, y - ry, rx * 2, ry * 2); g.globalAlpha = 1;
  };
  const stroke = (q: Curve, style: string | CanvasGradient, width: number) => {
    g.beginPath(); g.moveTo(q.a.x, q.a.y); g.quadraticCurveTo(q.c.x, q.c.y, q.b.x, q.b.y);
    g.strokeStyle = style; g.lineWidth = width; g.stroke();
  };

  const draw = (now: number) => {
    const v = view(), t = now / 1000, still = calm.matches;
    if (now - themeAt > 1000) { // the theme can change under the map
      themeAt = now;
      const bg = getComputedStyle(world).getPropertyValue("--bg").trim();
      if (bg) { colors.delete("--bg"); const [r, gr, b] = rgb("--bg").split(",").map(Number); const next = r + gr + b < 384; if (next !== dark) { dark = next; colors.clear(); sprites.clear(); } }
    }
    const px = 1 / v.k; // one screen pixel, in world units
    const off = (id: string): Point => { if (still || !id) return { x: 0, y: 0 }; const d = driftOf(id, t); return { x: d.x * px, y: d.y * px }; };
    const box = { x0: v.x - 60 * px, y0: v.y - 60 * px, x1: v.x + (size.w + 60) * px, y1: v.y + (size.h + 60) * px };
    const seen = (x: number, y: number, rx: number, ry: number) => x + rx >= box.x0 && x - rx <= box.x1 && y + ry >= box.y0 && y - ry <= box.y1;
    const moved = (q: Curve, from: string, to: string): Curve => {
      const a = off(from), b = off(to);
      return { a: { x: q.a.x + a.x, y: q.a.y + a.y }, b: { x: q.b.x + b.x, y: q.b.y + b.y }, c: { x: q.c.x + (a.x + b.x) / 2, y: q.c.y + (a.y + b.y) / 2 } };
    };
    const onScreen = (q: Curve) => seen((Math.min(q.a.x, q.b.x, q.c.x) + Math.max(q.a.x, q.b.x, q.c.x)) / 2, (Math.min(q.a.y, q.b.y, q.c.y) + Math.max(q.a.y, q.b.y, q.c.y)) / 2,
      (Math.max(q.a.x, q.b.x, q.c.x) - Math.min(q.a.x, q.b.x, q.c.x)) / 2, (Math.max(q.a.y, q.b.y, q.c.y) - Math.min(q.a.y, q.b.y, q.c.y)) / 2);
    const breath = (id: string, speed: number) => (still ? 1 : 1 + 0.18 * Math.sin(t * speed + (hashOf(id) % 628) / 100));

    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, canvas.width, canvas.height);
    g.setTransform(size.dpr * v.k, 0, 0, size.dpr * v.k, -v.x * v.k * size.dpr, -v.y * v.k * size.dpr);
    g.globalCompositeOperation = dark ? "lighter" : "source-over"; // on a light ground added light is invisible
    g.lineCap = "round";
    const ink = dark ? 1 : 1.5;
    for (const l of scene.lights) if (seen(l.x, l.y, l.r, l.r)) stamp(l.tint, l.x, l.y, l.r * 1.15, l.r * 1.15, l.power * breath(l.tint + l.x, 0.5));
    for (const w of scene.wires) {
      const q = moved(w.curve, w.from, w.to);
      if (!onScreen(q)) continue;
      const cut = w.stub ? stubOf(q, STUB_PX * px) : 0.5;
      if (cut < 0.5) { // each end points off towards the other, fading out
        for (const [u0, u1, alpha, near] of [[0, cut, w.alphaA, q.a], [1 - cut, 1, w.alphaB, q.b]] as const) {
          const part = segment(q, u0, u1), far = near === q.a ? part.b : part.a;
          const gr = g.createLinearGradient(near.x, near.y, far.x, far.y);
          gr.addColorStop(0, rgba(w.tint, alpha * ink)); gr.addColorStop(1, rgba(w.tint, 0));
          stroke(part, gr, w.width * px);
        }
        continue;
      }
      let style: string | CanvasGradient = rgba(w.tint, w.alphaA * ink);
      if (Math.abs(w.alphaA - w.alphaB) > 0.03) {
        const gr = g.createLinearGradient(q.a.x, q.a.y, q.b.x, q.b.y);
        gr.addColorStop(0, rgba(w.tint, w.alphaA * ink)); gr.addColorStop(1, rgba(w.tint, w.alphaB * ink));
        style = gr;
      }
      const top = Math.max(w.alphaA, w.alphaB);
      if (top > 0.1) stroke(q, rgba(w.tint, top * 0.16), w.width * 4 * px); // its glow
      stroke(q, style, w.width * px);
    }
    const scale = Math.min(1.2, 0.7 + v.k * 0.4);
    for (const s of scene.sparks) {
      const at = sparkAt((now - s.born) / 1000);
      if (!at || s.from === s.to) continue;
      const q = moved(s.curve, s.from, s.to);
      if (!onScreen(q)) continue;
      const cut = s.stub ? stubOf(q, STUB_PX * px) : 0.5;
      for (const part of cut < 0.5 ? [segment(q, 0, cut), segment(q, 1 - cut, 1)] : [q]) {
        stroke(part, rgba(s.tint, 0.12 * at.glow), 6 * px);
        stroke(part, rgba(s.tint, 0.75 * at.glow), 1.8 * px);
      }
      if (at.head === null || still) continue;
      const seenAt = (u: number) => cut >= 0.5 || u <= cut || u >= 1 - cut;
      for (let i = TAIL; i >= 1; i--) { // the tail: smaller and fainter the further back
        const u = Math.max(0, at.head - i * 0.022);
        if (!seenAt(u)) continue;
        const p = along(q, u);
        g.beginPath(); g.arc(p.x, p.y, (2.6 - i * 0.18) * scale * px, 0, 6.2832); g.fillStyle = rgba(s.tint, (1 - i / (TAIL + 1)) * 0.85); g.fill();
      }
      if (!seenAt(at.head)) continue;
      const head = along(q, at.head);
      stamp(s.tint, head.x, head.y, 13 * scale * px, 13 * scale * px, 0.9);
      g.beginPath(); g.arc(head.x, head.y, 2.6 * scale * px, 0, 6.2832); g.fillStyle = dark ? "#fff4ee" : rgba(s.tint, 1); g.fill();
    }
    // wires pass under windows: what runs below one is all but wiped, whatever the window's own opacity
    g.globalCompositeOperation = "destination-out";
    g.fillStyle = `rgba(0,0,0,${UNDER})`;
    for (const c of scene.covers) {
      const d = off(c.id);
      if (seen(c.x + c.w / 2, c.y + c.h / 2, c.w / 2, c.h / 2)) { g.beginPath(); g.roundRect(c.x + d.x, c.y + d.y, c.w, c.h, 12); g.fill(); }
    }
    g.globalCompositeOperation = dark ? "lighter" : "source-over";
    for (const h of scene.halos) {
      const d = off(h.id), x = h.x + d.x, y = h.y + d.y;
      if (!seen(x, y, h.rx * 2, h.ry * 2)) continue;
      stamp(h.tint, x, y, h.rx * breath(h.id, 0.9), h.ry * breath(h.id, 0.9), h.power);
      if (h.ring) {
        for (let i = 0; i < 2; i++) { // two rings that ease outward
          const f = still ? 0.3 : (t / 1.6 + i / 2) % 1, e = 1 - (1 - f) * (1 - f);
          g.beginPath(); g.ellipse(x, y, h.rx * 0.55 + e * 30 * px, h.ry * 0.55 + e * 30 * px, 0, 0, 6.2832);
          g.strokeStyle = rgba(h.ring === "waiting" ? "#a78bfa" : h.ring === "ready" ? "--accent" : "--text", (1 - f) * 0.8); g.lineWidth = 2.5 * px; g.stroke();
          if (still) break;
        }
      }
    }
    for (const s of scene.sparks) {
      const at = sparkAt((now - s.born) / 1000), spot = scene.spots.get(s.from);
      if (!at || s.from !== s.to || !spot) continue; // work inside what one node stands for: a ripple round it
      const d = off(s.from), r = (26 + (1 - at.glow) * 30) * px;
      stamp(s.tint, spot.x + d.x, spot.y + d.y, r * 1.6, r * 1.6, at.glow * 0.45);
    }
    g.globalCompositeOperation = "source-over";
    // the nodes float with their wires; only those on screen are touched
    for (const m of moving) {
      const spot = scene.spots.get(m.id);
      if (!spot || !seen(spot.x, spot.y, 200, 150)) continue;
      const d = off(m.id);
      m.el.style.translate = `${d.x.toFixed(2)}px ${d.y.toFixed(2)}px`;
    }
  };

  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    const v = view(), key = `${v.x} ${v.y} ${v.k}`, live = scene.sparks.some((s) => sparkAt((now - s.born) / 1000));
    const busy = dirty || live || key !== seenView;
    if (!busy && (calm.matches || now - last < IDLE_MS)) return;
    last = now; seenView = key; dirty = false;
    draw(now);
  };
  const run = () => { cancelAnimationFrame(frame); if (!document.hidden) frame = requestAnimationFrame(tick); };
  document.addEventListener("visibilitychange", run);
  run();

  return {
    scene(next: Scene) {
      scene = next;
      moving = [...world.querySelectorAll<HTMLElement>("[data-drift]")].map((el) => ({ el, id: el.dataset.drift! }));
      dirty = true;
    },
    resize(w: number, h: number) {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      size = { w, h, dpr };
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      dirty = true;
    },
    stop() { cancelAnimationFrame(frame); document.removeEventListener("visibilitychange", run); },
  };
}
