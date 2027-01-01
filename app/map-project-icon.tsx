// Monochrome project icon renderer: loads the project's icon lazily, builds a 128px alpha silhouette
// mask once per URL (cached in memory), and tints it with `currentColor` (`var(--tint)`).
// Until there is a mask (loading, no usable silhouette, load failed) the generic glyph is drawn.
// The server cannot tell whether an image has a silhouette: each verdict is reported to it once.
import React, { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { Glyph } from "./map-icons";
import { buildMonochromeMask, MASK_SIZE } from "./map-icon-mask";

const CACHE_MAX = 250;
export const RETRY_MS = 30_000;

// #region how an image is read (a test gives its own)
export type Loaded = { maskUrl: string } | { unusable: string };
// Rejects where the bytes did not arrive: nothing is known about the image then, and it is asked again.
export type IconLoader = (url: string) => Promise<Loaded>;

function rasterize(img: HTMLImageElement): string | null {
  const nw = img.naturalWidth || MASK_SIZE;
  const nh = img.naturalHeight || MASK_SIZE;
  const canvas = document.createElement("canvas");
  canvas.width = MASK_SIZE;
  canvas.height = MASK_SIZE;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no canvas");

  // Aspect-preserving contain draw centered in MASK_SIZE x MASK_SIZE
  const scale = Math.min(MASK_SIZE / nw, MASK_SIZE / nh);
  const dw = nw * scale;
  const dh = nh * scale;
  ctx.drawImage(img, (MASK_SIZE - dw) / 2, (MASK_SIZE - dh) / 2, dw, dh);
  const masked = buildMonochromeMask(ctx.getImageData(0, 0, MASK_SIZE, MASK_SIZE).data, MASK_SIZE, MASK_SIZE);
  if (!masked) return null;
  ctx.putImageData(new ImageData(masked.rgba, masked.width, masked.height), 0, 0);
  return canvas.toDataURL("image/png");
}

const fromImage: IconLoader = async (url) => {
  const img = new Image();
  img.decoding = "async";
  try {
    await new Promise<void>((done, fail) => { img.onload = () => done(); img.onerror = () => fail(new Error("image failed")); img.src = url; });
    await img.decode().catch(() => {}); // some SVGs refuse decode() and draw all the same
  } catch (e) {
    // bytes that arrive and are no picture are a verdict; bytes that do not arrive are not
    const r = await fetch(url, { cache: "force-cache" });
    if (r.ok) return { unusable: "not decodable" };
    throw e;
  }
  const maskUrl = rasterize(img);
  return maskUrl ? { maskUrl } : { unusable: "no usable silhouette" };
};

export type Verdict = { project: string; v: string; ok: boolean; reason?: string };
export type IconReporter = (verdict: Verdict) => Promise<void>;
const toServer: IconReporter = async (verdict) => {
  const r = await fetch("/app/api/project-icon/result", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(verdict) });
  if (!r.ok && r.status >= 500) throw new Error(`HTTP ${r.status}`);
};

export type IconIo = { load: IconLoader; report: IconReporter; now: () => number; later: (run: () => void, ms: number) => void };
const browser = (): IconIo => ({ load: fromImage, report: toServer, now: Date.now, later: (run, ms) => { setTimeout(run, ms); } });
let io = browser();
export function setIconIo(over: Partial<IconIo> | null): void { io = { ...browser(), ...over }; }
// #endregion

// #region decode-and-mask-once URL cache
type Status = "loading" | "ready" | "unusable" | "failed";
export type IconState = { status: Status; maskUrl?: string };
type Entry = { state: IconState; busy: boolean; tries: number; at: number; listeners: Set<() => void> };
const maskCache = new Map<string, Entry>();
const reported = new Set<string>();
const unsent = new Map<string, Verdict>();
const LOADING: IconState = { status: "loading" };

export const iconState = (url: string): IconState => maskCache.get(url)?.state ?? LOADING;
export function clearIconCache(): void {
  maskCache.clear();
  reported.clear();
  unsent.clear();
}

function entryOf(url: string): Entry {
  let entry = maskCache.get(url);
  if (entry) return entry;
  if (maskCache.size >= CACHE_MAX) {
    const oldest = [...maskCache].find(([, e]) => !e.listeners.size)?.[0];
    if (oldest) maskCache.delete(oldest);
  }
  maskCache.set(url, (entry = { state: LOADING, busy: false, tries: 0, at: 0, listeners: new Set() }));
  return entry;
}

function send(url: string, verdict: Verdict): void {
  reported.add(url);
  unsent.delete(url);
  io.report(verdict).catch((e: unknown) => {
    console.warn("[project-icons] result not sent:", verdict.project, e);
    reported.delete(url);
    unsent.set(url, verdict);
  });
}
function report(url: string, loaded: Loaded): void {
  if (reported.has(url)) return;
  const q = new URL(url, "http://map").searchParams, project = q.get("project"), v = q.get("v");
  if (!project || !v) return;
  send(url, "maskUrl" in loaded ? { project, v, ok: true } : { project, v, ok: false, reason: loaded.unusable });
}

const set = (entry: Entry, state: IconState): void => {
  entry.state = state;
  for (const fn of [...entry.listeners]) fn();
};

// Asks for the image unless it is on its way or already judged.
export async function loadIcon(url: string): Promise<void> {
  const entry = entryOf(url);
  if (entry.busy || entry.state.status === "ready" || entry.state.status === "unusable") return;
  entry.busy = true;
  entry.tries++;
  entry.at = io.now();
  try {
    const loaded = await io.load(url);
    set(entry, "maskUrl" in loaded ? { status: "ready", maskUrl: loaded.maskUrl } : { status: "unusable" });
    report(url, loaded);
  } catch (e) {
    console.warn("[project-icons] image not loaded:", url, e);
    set(entry, { status: "failed" });
    if (entry.tries === 1) io.later(() => { void loadIcon(url); }, RETRY_MS);
  } finally {
    entry.busy = false;
  }
}

// The map's data changed: what failed twice is asked again, then at most every RETRY_MS; what could not be
// reported is sent again.
export function retryIcons(): void {
  for (const [url, entry] of maskCache) {
    if (entry.state.status !== "failed" || entry.tries < 2) continue;
    if (entry.tries === 2 || io.now() - entry.at >= RETRY_MS) void loadIcon(url);
  }
  for (const [url, verdict] of [...unsent]) send(url, verdict);
}
// #endregion

// #region components
function useIcon(image: string | undefined): IconState {
  const subscribe = useCallback((changed: () => void) => {
    if (!image) return () => {};
    const entry = entryOf(image);
    entry.listeners.add(changed);
    return () => { entry.listeners.delete(changed); };
  }, [image]);
  const read = () => (image ? iconState(image) : LOADING);
  return useSyncExternalStore(subscribe, read, read);
}
const maskStyle = (maskUrl: string): React.CSSProperties => ({ WebkitMaskImage: `url("${maskUrl}")`, maskImage: `url("${maskUrl}")` });

export function ProjectIcon({ image, fallback }: { image?: string; fallback: string }) {
  const state = useIcon(image);
  const probe = useRef<HTMLSpanElement>(null);

  // loaded when it comes near the screen
  useEffect(() => {
    if (!image || iconState(image).status !== "loading") return;
    const el = probe.current;
    if (typeof IntersectionObserver === "undefined" || !el) { void loadIcon(image); return; }
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      void loadIcon(image);
    }, { rootMargin: "160px" });
    seen.observe(el);
    return () => seen.disconnect();
  }, [image]);

  if (image && state.status === "ready" && state.maskUrl) return <span className="cm-icon-mask" style={maskStyle(state.maskUrl)} aria-hidden="true" />;
  if (image && state.status === "loading") return <span ref={probe} className="cm-icon-probe"><Glyph name={fallback} /></span>;
  return <Glyph name={fallback} />;
}

// The silhouette beside a project's name, once the map has it; nothing otherwise. The node's ProjectIcon loads it.
export function ProjectMark({ image }: { image?: string }) {
  const state = useIcon(image);
  return image && state.status === "ready" && state.maskUrl ? <span className="cm-name-mark" style={maskStyle(state.maskUrl)} aria-hidden="true" /> : null;
}
// #endregion
