// Claude Wrapped, server side: where the result lives, whether a scan is running, and how to start one.
// The scan itself is wrapped-scan.ts, a separate process: it never runs inside the server's event loop.
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
// Type-only on purpose: wrapped-scan.ts is spawned by path, so nothing imports it, and the guest packager
// (ct-modules.py) follows imports to decide which files a guest gets. Bun erases this import; it runs nothing.
import type { ScanOutput } from "./wrapped-scan.ts";

export interface WrappedCfg { owner: string; db?: string; stateDir?: string; wrappedDir?: string; timezone?: string; historyHide?: string[]; dataDir: string }
export interface WrappedProgress {
  phase: "listing" | "scanning" | "merging" | "done" | "error";
  filesDone: number; filesTotal: number; bytesDone: number; bytesTotal: number; startedAt: number; updatedAt: number; error?: string;
}
export type WrappedReply =
  | { status: "ready"; data: ScanOutput; refreshing: boolean }
  | { status: "scanning"; progress: WrappedProgress | null }
  | { status: "none" }
  | { status: "error"; error: string };

const STALE_MS = 24 * 3600_000;
const RETRY_AFTER_ERROR_MS = 10 * 60_000;

// State dir: next to the usage db (e.g. /var/lib/claude-terminal), or where this install's other state
// lives (cfg.stateDir, else ~/.claude) when that directory is not writable, as on a guest.
export function wrappedDir(cfg: WrappedCfg, home = process.env.HOME || "/tmp"): string {
  const writable = (d: string) => { try { mkdirSync(d, { recursive: true }); accessSync(d, constants.W_OK); return true; } catch { return false; } };
  const cands = [cfg.wrappedDir, cfg.db ? dirname(cfg.db) : undefined, cfg.stateDir, join(home, ".claude")].filter((x): x is string => !!x);
  return cands.find(writable) || cands[cands.length - 1];
}
export const wrappedFiles = (dir: string, user: string, year: number) => {
  const base = join(dir, `wrapped-${user}-${year}`);
  return { json: base + ".json", progress: base + ".progress.json", cache: base + ".cache.json", lock: base + ".lock", log: base + ".log", seen: base + ".seen.json" };
};

function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A scan is running when its lock names a live pid. In-process guard covers the gap between spawn and
// the scanner writing its own lock.
const spawning = new Set<string>();
export function isScanning(dir: string, user: string, year: number): boolean {
  const f = wrappedFiles(dir, user, year);
  if (spawning.has(f.lock)) return true;
  const l = readJson<{ pid: number }>(f.lock);
  return !!(l && typeof l.pid === "number" && alive(l.pid));
}

export interface StartOpts { configPath: string; dir: string; user: string; year: number }
export function startScan(o: StartOpts): boolean {
  const f = wrappedFiles(o.dir, o.user, o.year);
  if (isScanning(o.dir, o.user, o.year)) return false;
  spawning.add(f.lock);
  try {
    const script = join(import.meta.dir, "wrapped-scan.ts");
    const args = [process.execPath, script, "--config", o.configPath, "--user", o.user, "--year", String(o.year), "--state-dir", o.dir];
    // nice: a full scan reads every transcript and must not compete with the live app
    const cmd = existsSync("/usr/bin/nice") ? ["/usr/bin/nice", "-n", "10", ...args] : args;
    const logFd = Bun.file(f.log);
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: logFd, stderr: logFd, detached: true, cwd: import.meta.dir });
    proc.unref();
    // the scanner writes the lock itself; hold the in-process guard until it has, or it exits early
    setTimeout(() => spawning.delete(f.lock), 5000);
    return true;
  } catch (e) {
    spawning.delete(f.lock);
    console.error("[wrapped] spawn failed:", e);
    return false;
  }
}

export function currentYear(tz?: string): number {
  return parseInt(new Intl.DateTimeFormat("en-US", { timeZone: tz || Intl.DateTimeFormat().resolvedOptions().timeZone, year: "numeric" }).format(new Date()), 10);
}

// #region season and seen state
// The prompt to open Wrapped runs from Dec 1 to Jan 31 in the configured timezone. In January the recap is for the
// year that just ended. Outside the season the year is the current one.
export function wrappedSeason(now: number | Date, tz?: string): { year: number; inSeason: boolean } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz || Intl.DateTimeFormat().resolvedOptions().timeZone, year: "numeric", month: "numeric" }).formatToParts(now);
  const y = parseInt(parts.find((p) => p.type === "year")!.value, 10);
  const m = parseInt(parts.find((p) => p.type === "month")!.value, 10);
  return m === 1 ? { year: y - 1, inSeason: true } : { year: y, inSeason: m === 12 };
}

// Per user and year, next to the result, so the state follows the person across devices.
export interface WrappedSeen { openedAt: number | null; dismissedAt: number | null }
export function readSeen(file: string): WrappedSeen {
  const j = readJson<Partial<WrappedSeen>>(file);
  return { openedAt: typeof j?.openedAt === "number" ? j.openedAt : null, dismissedAt: typeof j?.dismissedAt === "number" ? j.dismissedAt : null };
}
export function writeSeen(file: string, action: "opened" | "dismissed", now = Date.now()): WrappedSeen {
  const s = readSeen(file);
  if (action === "opened") s.openedAt = s.openedAt ?? now; else s.dismissedAt = s.dismissedAt ?? now;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o644 });
  renameSync(tmp, file);
  return s;
}
// #endregion

export function wrappedReply(o: StartOpts & { tz?: string }, opts: { start: boolean }): WrappedReply {
  const f = wrappedFiles(o.dir, o.user, o.year);
  const running = isScanning(o.dir, o.user, o.year);
  const progress = readJson<WrappedProgress>(f.progress);
  let mtime = 0;
  try { mtime = statSync(f.json).mtimeMs; } catch { /* none yet */ }
  const data = mtime ? readJson<ScanOutput>(f.json) : null;
  const isCurrent = o.year === currentYear(o.tz);
  const started = () => opts.start && startScan(o);

  if (data) {
    const stale = isCurrent && Date.now() - mtime > STALE_MS;
    const refreshing = running || (stale && started());
    return { status: "ready", data, refreshing };
  }
  if (running) return { status: "scanning", progress };
  if (progress?.phase === "error" && Date.now() - progress.updatedAt < RETRY_AFTER_ERROR_MS) return { status: "error", error: progress.error || "Scan failed" };
  if (started()) return { status: "scanning", progress: null };
  return { status: "none" };
}

// #region http handler
// One entry point for app-server.ts. `route` is the path after /app/api/wrapped:
//   ""        GET   the result (or {status:"scanning"|"none"|"error"}); starts a scan when none is fresh
//   "/scan"   POST  start a scan
//   "/prompt" GET   {year, inSeason, ready, thin, seen}: whether to offer Wrapped, without the result
//   "/seen"   POST  {action:"opened"|"dismissed"} records that it was opened or dismissed
// The route has already checked that the caller is the owner, so the data is always the owner's. `extra.now` is for tests.
let cfgCache: { path: string; cfg: WrappedCfg & { owner: string } } | null = null;
function loadCfg(configPath: string): WrappedCfg {
  if (cfgCache?.path !== configPath) cfgCache = { path: configPath, cfg: JSON.parse(readFileSync(configPath, "utf8")) };
  return cfgCache.cfg;
}
export function wrappedApi(method: string, params: URLSearchParams, route: string, configFile: string, extra: { body?: unknown; now?: number } = {}): { body: unknown; status: number } {
  const configPath = resolve(configFile);
  let cfg: WrappedCfg;
  try { cfg = loadCfg(configPath); } catch (e) { return { body: { status: "error", error: "Config unreadable" }, status: 500 }; }
  const tz = cfg.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = extra.now ?? Date.now();
  const season = wrappedSeason(now, tz);
  const year = parseInt(params.get("year") || String(season.year), 10);
  if (!(year >= 2000 && year <= 2100)) return { body: { status: "error", error: "Bad year" }, status: 400 };
  const o = { configPath, dir: wrappedDir(cfg), user: cfg.owner, year, tz };
  const files = wrappedFiles(o.dir, o.user, o.year);
  if (route === "/scan") {
    if (method !== "POST") return { body: { status: "error", error: "POST only" }, status: 405 };
    startScan(o);
    return { body: { status: "scanning", progress: readJson<WrappedProgress>(files.progress) }, status: 202 };
  }
  if (route === "/prompt") {
    if (method !== "GET") return { body: { status: "error", error: "GET only" }, status: 405 };
    const r = wrappedReply({ ...o, year: season.year }, { start: season.inSeason });
    const seenState = readSeen(wrappedFiles(o.dir, o.user, season.year).seen);
    const data = r.status === "ready" ? (r.data as { thin?: boolean }) : null;
    return { body: { year: season.year, inSeason: season.inSeason, ready: r.status === "ready", thin: !!data?.thin, seen: !!(seenState.openedAt || seenState.dismissedAt) }, status: 200 };
  }
  if (route === "/seen") {
    if (method !== "POST") return { body: { status: "error", error: "POST only" }, status: 405 };
    const action = (extra.body as { action?: unknown } | null)?.action;
    if (action !== "opened" && action !== "dismissed") return { body: { status: "error", error: "Bad action" }, status: 400 };
    try { writeSeen(files.seen, action, now); } catch (e) { console.error("[wrapped] seen write failed:", e); return { body: { status: "error", error: "Write failed" }, status: 500 }; }
    return { body: { ok: true }, status: 200 };
  }
  if (route !== "") return { body: { status: "error", error: "Not found" }, status: 404 };
  return { body: wrappedReply(o, { start: true }), status: 200 };
}
// #endregion
