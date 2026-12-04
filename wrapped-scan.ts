// Claude Wrapped scanner. A separate process, started by wrapped.ts (or by hand):
//   bun run wrapped-scan.ts [--year 2026] [--user filip] [--config config.json] [--state-dir DIR]
//
// Reads every transcript of the user (the file list comes from transcripts.ts, so other tracked users'
// nested folders stay excluded), plus history.jsonl, usage.db (read only), when
// those exist. Writes <state dir>/wrapped-<user>-<year>.json atomically, and a progress file while running.
//
// Speed: a few workers, each reads one file at a time in 4 MB chunks. A per-file cache keyed by
// path+size+mtime means a re-run only parses files that changed.
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, openSync, closeSync, writeSync } from "node:fs";
import { cpus } from "node:os";
import { Worker } from "node:worker_threads";
import { basename, dirname, join } from "node:path";
import { userTranscripts, type CollectorConfig } from "./transcripts.ts";
import { buildWrapped, type UsageInput } from "./wrapped-build.ts";
import { BUILTIN, FS_ROOTS, newPartial, recordPrompt, SCAN_VERSION, type FilePartial } from "./wrapped-worker.ts";
import { addActivity, categorize, cleanPrompt, projectName, tzFor } from "./wrapped-stats.ts";
import { makeRootResolver } from "./wrapped-projects.ts";
import { wrappedDir, wrappedFiles, currentYear, type WrappedCfg, type WrappedProgress } from "./wrapped.ts";

export type ScanOutput = ReturnType<typeof buildWrapped>;

type Cfg = CollectorConfig & WrappedCfg;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const configPath = arg("config") || join(import.meta.dir, "config.json");
const cfg = JSON.parse(readFileSync(configPath, "utf8")) as Cfg;
const user = arg("user") || cfg.owner;
const tzName = cfg.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const year = parseInt(arg("year") || String(currentYear(tzName)), 10);
const dir = arg("state-dir") || wrappedDir(cfg);
const F = wrappedFiles(dir, user, year);
const tz = tzFor(tzName);
const [yStart, yEnd] = tz.yearRange(year);
const t0 = Date.now();

// #region lock and progress
function atomicWrite(path: string, text: string) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o644 });
  renameSync(tmp, path);
}
function takeLock(): boolean {
  try {
    const fd = openSync(F.lock, "wx", 0o644);
    writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: t0 }));
    closeSync(fd);
    return true;
  } catch {
    try {
      const l = JSON.parse(readFileSync(F.lock, "utf8")) as { pid: number };
      try { process.kill(l.pid, 0); return false; } catch { /* dead owner */ }
      unlinkSync(F.lock);
      return takeLock();
    } catch { return false; }
  }
}
const prog: WrappedProgress = { phase: "listing", filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0, startedAt: t0, updatedAt: t0 };
let lastProg = 0;
function writeProgress(force = false) {
  const now = Date.now();
  if (!force && now - lastProg < 400) return;
  lastProg = now;
  prog.updatedAt = now;
  try { atomicWrite(F.progress, JSON.stringify(prog)); } catch { /* progress is best effort */ }
}
function fail(msg: string): never {
  console.error("[wrapped-scan]", msg);
  prog.phase = "error"; prog.error = msg;
  writeProgress(true);
  try { unlinkSync(F.lock); } catch { /* */ }
  process.exit(1);
}
// #endregion

if (!takeLock()) { console.error("[wrapped-scan] another scan is running"); process.exit(0); }
process.on("SIGTERM", () => fail("Scan stopped"));

// #region per-file cache
interface CacheEntry { size: number; mtimeMs: number; p: FilePartial | null }
interface Cache { v: number; tz: string; hide: string; files: Record<string, CacheEntry> }
// Chats started by claude-spawn: the app keeps their ids in claude-app-spawned.json beside its other state (app-server.ts).
function spawnedIds(): string[] {
  try { return Object.keys(JSON.parse(readFileSync(join(cfg.stateDir || join(process.env.HOME || "", ".claude"), "claude-app-spawned.json"), "utf8")) as Record<string, string>); } catch { return []; }
}
const hideKey = JSON.stringify(cfg.historyHide || []);
let cache: Cache = { v: SCAN_VERSION, tz: tzName, hide: hideKey, files: {} };
try {
  const c = JSON.parse(readFileSync(F.cache, "utf8")) as Cache;
  if (c.v === SCAN_VERSION && c.tz === tzName && c.hide === hideKey) cache = c;
} catch { /* first run */ }
// #endregion

async function scanTranscripts(): Promise<{ partials: FilePartial[]; files: number }> {
  prog.phase = "listing"; writeProgress(true);
  const files: { path: string; size: number; mtimeMs: number }[] = [];
  for (const f of userTranscripts(cfg, user)) {
    try {
      const st = statSync(f);
      if (st.mtimeMs >= yStart) files.push({ path: f, size: st.size, mtimeMs: st.mtimeMs });
    } catch { /* vanished */ }
  }
  const todo = files.filter((f) => { const c = cache.files[f.path]; return !c || c.size !== f.size || c.mtimeMs !== f.mtimeMs; });
  todo.sort((a, b) => b.size - a.size); // biggest first so no worker is left with a 200 MB file at the end
  prog.phase = "scanning";
  prog.filesTotal = files.length;
  prog.bytesTotal = files.reduce((s, f) => s + f.size, 0);
  const cached = files.filter((f) => !todo.includes(f));
  prog.filesDone = cached.length;
  prog.bytesDone = cached.reduce((s, f) => s + f.size, 0);
  writeProgress(true);

  if (todo.length) {
    const nWorkers = Math.max(1, Math.min(arg("workers") ? parseInt(arg("workers")!, 10) : 4, cpus().length, todo.length));
    const workerUrl = new URL("./wrapped-worker.ts", import.meta.url).href;
    let next = 0;
    await new Promise<void>((resolve, reject) => {
      let live = nWorkers;
      for (let w = 0; w < nWorkers; w++) {
        const worker = new Worker(new URL(workerUrl), { workerData: { year, tz: tzName, hide: cfg.historyHide || [], spawned: spawnedIds() } });
        const feed = () => {
          if (next >= todo.length) { worker.postMessage("exit"); return; }
          const id = next++;
          worker.postMessage({ id, file: todo[id].path });
        };
        worker.on("message", (m: { ready?: boolean; id?: number; partial?: FilePartial | null; error?: string | null }) => {
          if (m.ready) { feed(); return; }
          if (m.id === undefined) return;
          const f = todo[m.id];
          if (m.error) console.error("[wrapped-scan] skip", f.path, m.error);
          else cache.files[f.path] = { size: f.size, mtimeMs: f.mtimeMs, p: m.partial ?? null };
          prog.filesDone++; prog.bytesDone += f.size;
          writeProgress();
          feed();
        });
        worker.on("error", (e) => reject(e));
        worker.on("exit", () => { if (--live === 0) resolve(); });
      }
    });
  }
  // drop cache rows for files that are gone
  const present = new Set(files.map((f) => f.path));
  for (const k of Object.keys(cache.files)) if (!present.has(k)) delete cache.files[k];
  const partials: FilePartial[] = [];
  for (const f of files) { const c = cache.files[f.path]; if (c?.p) partials.push(c.p); }
  return { partials, files: files.length };
}

// #region history.jsonl
// Terminal prompts from before the app existed live only in history.jsonl. A session that has a transcript
// is read from the transcript (it carries more); the rest is read here.
function readHistory(transcriptSessions: Set<string>): { sessions: FilePartial[]; count: number } {
  const path = join(dirname(cfg.dataDir), "history.jsonl");
  if (!existsSync(path)) return { sessions: [], count: 0 };
  const bySession = new Map<string, FilePartial>();
  const lastTs = new Map<string, number>();
  const gen = new Map<string, { text: string; n: number }>();
  const hide = cfg.historyHide || [];
  let count = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    let o: { display?: string; timestamp?: number; project?: string; sessionId?: string };
    try { o = JSON.parse(line); } catch { continue; }
    const ts = o.timestamp || 0;
    if (!ts || ts < yStart || ts >= yEnd || typeof o.display !== "string") continue;
    const sid = o.sessionId || "history";
    if (transcriptSessions.has(sid)) continue; // human sessions are counted from their transcript; automated ones are not prompts
    if (hide.some((h) => (o.project || "").startsWith(h))) continue;
    let text = cleanPrompt(o.display);
    const first = text.match(/^\/([A-Za-z][\w:-]*)(?=\s|$)/);
    if (first && BUILTIN.has(first[1]) && text.length <= first[0].length + 1) continue; // bare built-in command
    text = text.replace(/\[Image #\d+\]/g, "").trim();
    if (!text) continue;
    let P = bySession.get(sid);
    if (!P) { P = newPartial(sid, false); P.project = projectName(o.project); P.cwd = o.project || null; bySession.set(sid, P); gen.set(sid, { text: "", n: 0 }); }
    const dk = tz.dayKey(ts);
    if (!P.first || ts < P.first) P.first = ts;
    if (ts > P.last) P.last = ts;
    lastTs.set(sid, addActivity(P.iv, lastTs.get(sid) || 0, ts));
    if (first && !BUILTIN.has(first[1]) && !FS_ROOTS.has(first[1])) P.slash[first[1]] = (P.slash[first[1]] || 0) + 1;
    recordPrompt(P, tz, ts, dk, text, projectName(o.project), gen.get(sid)!);
    count++;
  }
  for (const [sid, P] of bySession) P.category = categorize(gen.get(sid)!.text);
  return { sessions: [...bySession.values()], count };
}
// #endregion

// #region usage.db (read only)
function readUsage(): UsageInput | null {
  if (!cfg.db || !existsSync(cfg.db)) return null;
  let db: Database | null = null;
  try {
    db = new Database(cfg.db, { readonly: true });
    const users = [user, user + "_work"];
    const ph = users.map(() => "?").join(",");
    const lo = `${year - 1}-12-31`, hi = `${year + 1}-01-02`;
    const hourlyRows = db.query(`SELECT hour_utc AS hour, SUM(total) AS total, SUM(output) AS output FROM hourly WHERE user IN (${ph}) AND hour_utc >= ? AND hour_utc < ? GROUP BY hour_utc`).all(...users, lo, hi) as { hour: string; total: number; output: number }[];
    return { hourly: hourlyRows };
  } catch (e) {
    console.error("[wrapped-scan] usage.db unreadable:", e);
    return null;
  } finally {
    try { db?.close(); } catch { /* */ }
  }
}
// #endregion

try {
  const { partials, files } = await scanTranscripts();
  prog.phase = "merging"; writeProgress(true);
  // a session with a transcript is read from it (human) or dropped (automated); history.jsonl only fills in sessions with no transcript
  const h = readHistory(new Set(partials.filter((p) => !p.sub).map((p) => p.sid)));
  try { atomicWrite(F.cache, JSON.stringify(cache)); } catch (e) { console.error("[wrapped-scan] cache write failed:", e); }
  const data = buildWrapped({
    user, year, tz, now: Date.now(), scanMs: Date.now() - t0, partials, history: h.sessions, historyCount: h.count, usage: readUsage(), rootOf: makeRootResolver(),
  });
  void files;
  atomicWrite(F.json, JSON.stringify(data));
  prog.phase = "done"; writeProgress(true);
  try { unlinkSync(F.lock); } catch { /* */ }
  console.log(`[wrapped-scan] ${user} ${year}: ${partials.length} files, ${(Date.now() - t0) / 1000}s -> ${F.json}`);
  process.exit(0);
} catch (e) {
  fail(String((e as Error)?.stack || e));
}
