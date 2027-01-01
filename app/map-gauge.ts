// The map's dials: what a machine, a container, a process and a held device show as arcs. Pure: the numbers,
// the arcs and the sizes. map-dial.tsx draws them, map-paint.ts sizes a machine's by the zoom.
import { DIAL_R } from "./map-kinds";
import type { MapObject } from "./map-model";

// #region arcs
export const SWEEP = 270, START = 225; // degrees clockwise from the top: open at the bottom
export const AMBER = 0.6, RED = 0.85;
export type Level = "calm" | "warm" | "hot";
export const levelOf = (v: number): Level => (v >= RED ? "hot" : v >= AMBER ? "warm" : "calm");
export const share = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
// How far round the dial a value goes, in degrees.
export const angleOf = (v: number, sweep = SWEEP): number => share(v) * sweep;
const on = (r: number, deg: number): string => { const t = ((deg - 90) * Math.PI) / 180; return `${(r * Math.cos(t)).toFixed(2)} ${(r * Math.sin(t)).toFixed(2)}`; };
// The track of a dial round 0,0. A whole turn is two halves.
export function arcPath(r: number, start = START, sweep = SWEEP): string {
  const s = Math.min(360, sweep);
  return s >= 360 ? `M${on(r, start)}A${r} ${r} 0 1 1 ${on(r, start + 180)}A${r} ${r} 0 1 1 ${on(r, start + 360)}` : `M${on(r, start)}A${r} ${r} 0 ${s > 180 ? 1 : 0} 1 ${on(r, start + s)}`;
}
// #endregion

// #region numbers
export type Use = { cpu?: number; mem?: number; disk?: number; net?: number }; // cpu, mem: shares (cpu of a container may pass 1); disk, net: bytes/s
const UNIT: Record<string, number> = { "kB/s": 1e3, "MB/s": 1e6, "GB/s": 1e9 };
const KEY: Record<string, keyof Use> = { CPU: "cpu", Memory: "mem", Disk: "disk", Network: "net" };
const value = (text: string): number | undefined => {
  const m = /^\s*([\d.]+)\s*(%|kB\/s|MB\/s|GB\/s)\s*$/.exec(text);
  return m ? Number(m[1]) * (m[2] === "%" ? 0.01 : UNIT[m[2]]) : undefined;
};
// What the server says an object uses. It sends text only: a machine's `detail.rows`, and "CPU 61%" at the
// end of a container's or process's `sub`. This is the one place that reads it.
export function useOf(o: Pick<MapObject, "kind" | "sub" | "detail">): Use {
  const out: Use = {};
  if (o.kind === "machine") {
    for (const r of o.detail?.rows ?? []) { const key = KEY[r.label], v = value(r.value); if (key && v !== undefined) out[key] = v; }
  } else if (o.kind === "container" || o.kind === "process") {
    const cpu = /(?:^|· )CPU (\d+%)$/.exec(o.sub ?? "")?.[1];
    if (cpu) out.cpu = value(cpu);
  }
  return out;
}
export const LEAST_PEAK = 1e6; // a quiet link does not read as full
// A rate has no fixed most: its dial is full at the most this machine has done since the page opened.
export function peakOf(peaks: Map<string, number>, key: string, now: number): number {
  const peak = Math.max(LEAST_PEAK, peaks.get(key) ?? 0, now);
  peaks.set(key, peak);
  return peak;
}
export function rateParts(bytes: number): { n: string; unit: string } {
  const [by, unit] = bytes >= 1e9 ? [1e9, "GB/s"] : bytes >= 1e6 ? [1e6, "MB/s"] : [1e3, "kB/s"], n = bytes / by;
  return { n: unit === "kB/s" || n >= 100 ? String(Math.round(n)) : n.toFixed(1), unit };
}
export const percent = (v: number): string => `${Math.round(v * 100)}%`;
// #endregion

// What a machine's dials show. One that does not answer (dimmed) has its tracks, all empty. `fill` is the
// share of the dial; a rate's is of the most this machine has done since the page opened.
export type Shown = { off: boolean; cpu?: number; mem?: number; io: { name: "Disk" | "Network"; side: -1 | 1; fill?: number; text?: { n: string; unit: string } }[] };
export function dialsOf(o: Pick<MapObject, "id" | "kind" | "sub" | "detail" | "dim">, peaks: Map<string, number>): Shown {
  const off = !!o.dim, use = off ? {} : useOf(o); // the server dims a machine that does not answer (its status is "off" either way)
  const io = ([["Disk", use.disk, -1], ["Network", use.net, 1]] as const).flatMap(([name, v, side]): Shown["io"] =>
    (off ? [{ name, side }] : v === undefined ? [] : [{ name, side, fill: v / peakOf(peaks, `${o.id} ${name}`, v), text: rateParts(v) }]));
  return { off, cpu: use.cpu, mem: use.mem, io };
}
// #endregion

// #region a machine's size
// The two main dials are DIAL_R round in the scene, the two small ones stand just outside them, low down.
export const IO_X = 143, IO_Y = 128, IO_R = 38, DIALS_R = Math.round(Math.hypot(IO_X, IO_Y) + IO_R);
export const DIAL_PX = 76, DIAL_PX_NARROW = 46; // across, on screen, at least: readable as dials from far out
const DIAL_MOST = 540; // and never larger in the scene than this, or two machines would meet
export const dialScale = (k: number, narrow: boolean): number => Math.max(1, Math.min(DIAL_MOST, (narrow ? DIAL_PX_NARROW : DIAL_PX) / 2 / k) / DIAL_R);
// What comes out as the dials grow on screen (`d`: the main ones' width in px): numbers, then their names,
// then disk and network.
export const SHOW = { numbers: [84, 108], names: [108, 140], io: [140, 184] } as const;
// #endregion
