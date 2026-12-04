// Claude Wrapped effects: a generated soundtrack (Web Audio, no audio files), confetti on a canvas, and
// the 1080x1920 share card. No dependencies. Nothing here reads prompt text or project names: the card
// takes only the `share` block of the wrapped JSON.
import type { WrappedData } from "../wrapped-build";

export type Share = WrappedData["share"];

// #region soundtrack
// A slow pad in A minor chords plus an arpeggio, scheduled a little ahead of the clock. `setLevel(0..1)`
// is the story's progress: more layers join as it grows (arpeggio, bass, pulse, sparkle).
const CHORDS: number[][] = [
  [57, 60, 64, 67], // Am7
  [53, 57, 60, 64], // Fmaj7
  [48, 52, 55, 59], // Cmaj7
  [55, 59, 62, 65], // G7
];
const mtof = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

export class Soundtrack {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private padGain!: GainNode;
  private arpGain!: GainNode;
  private bassGain!: GainNode;
  private pulseGain!: GainNode;
  private noise!: AudioBuffer;
  private timer: ReturnType<typeof setInterval> | null = null;
  private step = 0;
  private nextT = 0;
  private level = 0;
  private muted: boolean;
  private paused = false;
  private padOscs: OscillatorNode[] = [];
  private chordIdx = -1;
  private padFilter!: BiquadFilterNode;

  constructor(muted: boolean) { this.muted = muted; }

  get started() { return !!this.ctx; }

  // Must be called from a user gesture. Safe to call again.
  async start(): Promise<void> {
    if (this.ctx) { if (this.ctx.state === "suspended" && !this.paused) await this.ctx.resume(); return; }
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    this.ctx = ctx;
    const comp = ctx.createDynamicsCompressor();
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 0.8;
    this.master.connect(comp); comp.connect(ctx.destination);
    this.padGain = ctx.createGain(); this.padGain.gain.value = 0.22;
    this.arpGain = ctx.createGain(); this.arpGain.gain.value = 0;
    this.bassGain = ctx.createGain(); this.bassGain.gain.value = 0;
    this.pulseGain = ctx.createGain(); this.pulseGain.gain.value = 0;
    this.padFilter = ctx.createBiquadFilter(); this.padFilter.type = "lowpass"; this.padFilter.frequency.value = 900; this.padFilter.Q.value = 0.7;
    this.padGain.connect(this.padFilter); this.padFilter.connect(this.master);
    for (const g of [this.arpGain, this.bassGain, this.pulseGain]) g.connect(this.master);
    // a second of white noise for hats and whooshes
    this.noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    this.setPad(0);
    this.nextT = ctx.currentTime + 0.1;
    this.timer = setInterval(() => this.schedule(), 90);
    if (ctx.state === "suspended") await ctx.resume();
  }

  private setPad(ci: number) {
    const ctx = this.ctx!;
    if (ci === this.chordIdx) return;
    this.chordIdx = ci;
    const chord = CHORDS[ci % CHORDS.length];
    const now = ctx.currentTime;
    for (const o of this.padOscs) { try { o.stop(now + 1.6); } catch { /* already stopped */ } }
    this.padOscs = [];
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, now);
    env.gain.linearRampToValueAtTime(1, now + 1.2);
    env.gain.linearRampToValueAtTime(0.0001, now + 5.4);
    env.connect(this.padGain);
    for (const note of chord) {
      for (const det of [-7, 7]) {
        const o = ctx.createOscillator();
        o.type = "sawtooth"; o.frequency.value = mtof(note); o.detune.value = det;
        o.connect(env); o.start(now); o.stop(now + 5.6);
        this.padOscs.push(o);
      }
    }
  }

  private tone(t: number, midi: number, dur: number, type: OscillatorType, vol: number, dest: AudioNode) {
    const ctx = this.ctx!;
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.value = mtof(midi);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(dest);
    o.start(t); o.stop(t + dur + 0.05);
  }

  private hat(t: number, vol: number) {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource(); src.buffer = this.noise;
    const hp = ctx.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 7000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    src.connect(hp); hp.connect(g); g.connect(this.pulseGain);
    src.start(t, Math.random() * 0.5, 0.06);
  }

  private schedule() {
    const ctx = this.ctx;
    if (!ctx || this.paused) return;
    const spb = 60 / (92 + this.level * 28); // tempo rises from 92 to 120 bpm
    const eighth = spb / 2;
    while (this.nextT < ctx.currentTime + 0.35) {
      const bar = Math.floor(this.step / 8);
      const ci = bar % CHORDS.length;
      if (this.step % 8 === 0) this.setPad(ci);
      const chord = CHORDS[ci];
      const pos = this.step % 8;
      // arpeggio: notes of the chord, up an octave as the story builds
      const oct = this.level > 0.6 ? 24 : 12;
      const pattern = [0, 1, 2, 3, 2, 1, 2, 3];
      this.tone(this.nextT, chord[pattern[pos]] + oct, eighth * 1.8, "triangle", 0.12, this.arpGain);
      if (pos === 0 || pos === 4) this.tone(this.nextT, chord[0] - 12, spb * 1.6, "sine", 0.3, this.bassGain);
      if (this.level > 0.45) this.hat(this.nextT, pos % 2 ? 0.1 : 0.05);
      if (this.level > 0.75 && pos === 6) this.tone(this.nextT, chord[3] + 24, eighth * 3, "sine", 0.06, this.arpGain);
      this.nextT += eighth;
      this.step++;
    }
  }

  // 0 at the first slide, 1 at the last: brings the layers in.
  setLevel(p: number) {
    this.level = Math.max(0, Math.min(1, p));
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const ramp = (g: GainNode, v: number) => g.gain.linearRampToValueAtTime(v, t + 1.5);
    ramp(this.arpGain, this.level < 0.08 ? 0 : 0.5);
    ramp(this.bassGain, this.level < 0.25 ? 0 : 0.7);
    ramp(this.pulseGain, this.level < 0.45 ? 0 : 0.6);
    this.padFilter.frequency.linearRampToValueAtTime(700 + this.level * 2600, t + 1.5);
  }

  setMuted(m: boolean) {
    this.muted = m;
    if (this.ctx) this.master.gain.linearRampToValueAtTime(m ? 0 : 0.8, this.ctx.currentTime + 0.15);
  }

  // Hold and hidden tab: stop sound without losing the position.
  pause(p: boolean) {
    this.paused = p;
    const ctx = this.ctx;
    if (!ctx) return;
    if (p) { this.master.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.1); setTimeout(() => { if (this.paused) void ctx.suspend(); }, 160); }
    else {
      void ctx.resume().then(() => {
        this.nextT = Math.max(this.nextT, ctx.currentTime + 0.05);
        this.master.gain.linearRampToValueAtTime(this.muted ? 0 : 0.8, ctx.currentTime + 0.2);
      });
    }
  }

  stinger(kind: "reveal" | "right" | "wrong" | "flip" | "tick" | "win") {
    const ctx = this.ctx;
    if (!ctx || this.paused) return;
    const t = ctx.currentTime + 0.01;
    const d = this.master;
    if (kind === "reveal") { [69, 76, 81, 88].forEach((m, i) => this.tone(t + i * 0.07, m, 0.9, "triangle", 0.2, d)); }
    else if (kind === "right" || kind === "win") { [72, 76, 79, 84].forEach((m, i) => this.tone(t + i * 0.08, m, 0.7, "square", 0.08, d)); if (kind === "win") [60, 64, 67].forEach((m) => this.tone(t + 0.35, m, 1.4, "sawtooth", 0.07, d)); }
    else if (kind === "wrong") { [62, 58, 53].forEach((m, i) => this.tone(t + i * 0.1, m, 0.5, "sawtooth", 0.1, d)); }
    else if (kind === "tick") { this.tone(t, 96, 0.06, "sine", 0.1, d); }
    else {
      const src = ctx.createBufferSource(); src.buffer = this.noise;
      const bp = ctx.createBiquadFilter(); bp.type = "bandpass"; bp.Q.value = 1.2;
      bp.frequency.setValueAtTime(400, t); bp.frequency.exponentialRampToValueAtTime(5000, t + 0.35);
      const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.35, t + 0.1); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
      src.connect(bp); bp.connect(g); g.connect(d); src.start(t, 0, 0.45);
    }
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) void ctx.close().catch(() => undefined);
  }
}
// #endregion

// #region confetti
// Fire-and-forget burst on its own canvas; removes itself when done.
export function confetti(host: HTMLElement, colors: string[], reduced: boolean): void {
  if (reduced) return;
  const c = document.createElement("canvas");
  c.className = "wr-confetti";
  const r = host.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  c.width = r.width * dpr; c.height = r.height * dpr;
  host.appendChild(c);
  const g = c.getContext("2d");
  if (!g) { c.remove(); return; }
  g.scale(dpr, dpr);
  type P = { x: number; y: number; vx: number; vy: number; w: number; h: number; a: number; va: number; col: string; life: number };
  const ps: P[] = [];
  for (let i = 0; i < 160; i++) {
    const ang = -Math.PI / 2 + (Math.random() - 0.5) * 1.6;
    const sp = 9 + Math.random() * 12;
    ps.push({ x: r.width / 2, y: r.height * 0.55, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, w: 6 + Math.random() * 7, h: 3 + Math.random() * 5, a: Math.random() * 6, va: (Math.random() - 0.5) * 0.4, col: colors[i % colors.length], life: 0 });
  }
  let last = performance.now();
  const frame = (now: number) => {
    const dt = Math.min(2, (now - last) / 16.7);
    last = now;
    g.clearRect(0, 0, r.width, r.height);
    let alive = 0;
    for (const p of ps) {
      p.life += dt;
      p.vy += 0.42 * dt; p.vx *= 0.992; p.x += p.vx * dt; p.y += p.vy * dt; p.a += p.va * dt;
      if (p.y < r.height + 20 && p.life < 170) {
        alive++;
        g.save(); g.translate(p.x, p.y); g.rotate(p.a); g.globalAlpha = Math.max(0, 1 - p.life / 170);
        g.fillStyle = p.col; g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); g.restore();
      }
    }
    if (alive) requestAnimationFrame(frame); else c.remove();
  };
  requestAnimationFrame(frame);
}
// #endregion

// #region share card
export interface CardTheme { id: string; name: string; bg: [string, string]; ink: string; accent: string; soft: string }
export const CARD_THEMES: CardTheme[] = [
  { id: "ember", name: "Ember", bg: ["#2b0f08", "#d9532f"], ink: "#fff4ec", accent: "#ffd2a8", soft: "rgba(255,244,236,.14)" },
  { id: "neon", name: "Neon", bg: ["#160a3a", "#6d28d9"], ink: "#f3ffe9", accent: "#b6ff3c", soft: "rgba(243,255,233,.14)" },
  { id: "ocean", name: "Ocean", bg: ["#04142e", "#0e7490"], ink: "#eafcff", accent: "#7dfcf0", soft: "rgba(234,252,255,.15)" },
  { id: "paper", name: "Paper", bg: ["#f6efe2", "#e7d8bd"], ink: "#231c15", accent: "#c4491f", soft: "rgba(35,28,21,.10)" },
];
export const CARD_W = 1080;
export const CARD_H = 1920;

const fmtBig = (n: number): string => (n >= 1e9 ? (n / 1e9).toFixed(n >= 1e11 ? 0 : 1) + " billion" : n >= 1e6 ? (n / 1e6).toFixed(1) + " million" : n.toLocaleString("en-US"));
const hourLabel = (h: number) => String(h).padStart(2, "0") + ":00";

export function renderCard(canvas: HTMLCanvasElement, s: Share, year: number, theme: CardTheme): void {
  canvas.width = CARD_W; canvas.height = CARD_H;
  const g = canvas.getContext("2d");
  if (!g) return;
  const font = (w: number, px: number) => `${w} ${px}px Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  const grad = g.createLinearGradient(0, 0, CARD_W * 0.6, CARD_H);
  grad.addColorStop(0, theme.bg[0]); grad.addColorStop(1, theme.bg[1]);
  g.fillStyle = grad; g.fillRect(0, 0, CARD_W, CARD_H);
  // soft shapes
  g.fillStyle = theme.soft;
  g.beginPath(); g.arc(CARD_W * 0.92, CARD_H * 0.1, 360, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.arc(CARD_W * 0.05, CARD_H * 0.62, 280, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.arc(CARD_W * 0.8, CARD_H * 0.96, 340, 0, Math.PI * 2); g.fill();

  const L = 90;
  g.textBaseline = "alphabetic"; g.textAlign = "left";
  g.fillStyle = theme.accent; g.font = font(800, 40);
  g.fillText("CLAUDE WRAPPED", L, 150);
  g.fillStyle = theme.ink; g.font = font(900, 250);
  g.fillText(String(year), L - 8, 400);

  // archetype
  if (s.archetype) {
    g.fillStyle = theme.accent; g.font = font(700, 36);
    g.fillText("MY CLAUDE TYPE", L, 510);
    g.fillStyle = theme.ink; g.font = font(900, 92);
    wrap(g, s.archetype, L, 610, CARD_W - L * 2, 100);
  }

  // stat grid
  const stats: [string, string][] = [];
  if (s.prompts) stats.push([s.prompts.toLocaleString("en-US"), "prompts"]);
  if (s.hours) stats.push([Math.round(s.hours).toLocaleString("en-US"), "hours with Claude"]);
  if (s.days) stats.push([String(s.days), "active days"]);
  if (s.streak > 1) stats.push([String(s.streak), "day streak"]);
  if (s.tokens) stats.push([fmtBig(s.tokens), "tokens"]);
  if (s.subagents) stats.push([s.subagents.toLocaleString("en-US"), "subagents sent off"]);
  const gx = L, gy = 790, cw = (CARD_W - L * 2 - 40) / 2, ch = 190;
  stats.slice(0, 6).forEach(([v, l], i) => {
    const x = gx + (i % 2) * (cw + 40), y = gy + Math.floor(i / 2) * (ch + 30);
    g.fillStyle = theme.soft; roundRect(g, x, y, cw, ch, 36); g.fill();
    g.fillStyle = theme.ink; g.font = font(900, v.length > 9 ? 56 : 78);
    g.fillText(v, x + 36, y + 100);
    g.fillStyle = theme.accent; g.font = font(600, 34);
    g.fillText(l, x + 36, y + 152);
  });

  // clock: 24 bars
  const clock = s.clock;
  const cy = 1690;
  if (clock && clock.some((n) => n > 0)) {
    const mx = Math.max(...clock);
    const bw = (CARD_W - L * 2) / 24;
    g.fillStyle = theme.accent; g.font = font(700, 34);
    g.fillText(s.clockLabel ? `${s.clockLabel.toUpperCase()}` + (s.peakHour !== null ? `  ·  PEAK ${hourLabel(s.peakHour)}` : "") : "MY CLOCK", L, cy - 140);
    clock.forEach((n, h) => {
      const bh = Math.max(6, (n / mx) * 170);
      g.fillStyle = h === s.peakHour ? theme.accent : theme.ink;
      g.globalAlpha = h === s.peakHour ? 1 : 0.55;
      roundRect(g, L + h * bw + 3, cy + 40 - bh, bw - 6, bh, 6); g.fill();
    });
    g.globalAlpha = 1;
  }
  g.fillStyle = theme.ink; g.font = font(600, 34); g.globalAlpha = 0.75;
  g.fillText(s.topModel ? `Top model: ${s.topModel}` : "", L, 1800);
  g.globalAlpha = 1;
  g.fillStyle = theme.accent; g.font = font(800, 38);
  g.fillText("claude wrapped", L, 1860);
  if (s.since) { g.fillStyle = theme.ink; g.globalAlpha = 0.6; g.font = font(500, 30); g.fillText(`since ${new Date(s.since + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })}`, L, 1900); g.globalAlpha = 1; }
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
function wrap(g: CanvasRenderingContext2D, text: string, x: number, y: number, maxW: number, lh: number) {
  let line = "";
  let yy = y;
  for (const w of text.split(" ")) {
    const t = line ? line + " " + w : w;
    if (g.measureText(t).width > maxW && line) { g.fillText(line, x, yy); line = w; yy += lh; } else line = t;
  }
  if (line) g.fillText(line, x, yy);
}
export function canvasBlob(c: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((res) => c.toBlob((b) => res(b), "image/png"));
}
// #endregion
