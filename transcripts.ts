// Shared transcript enumeration for the collectors. Extracted from collector.ts so a second
// pass (model-collector.ts) can walk exactly the same set of files with exactly the same
// nested-directory rules, instead of keeping a second copy of them that can drift.
//
// The nested rule matters: some tracked users' project dirs live UNDER another user's dataDir
// (stonkbot and sleeper both sit inside filip's ~/.claude/projects). Their transcripts must be
// counted as those users, not as the owner, so the owner's walk excludes them.
import { existsSync, readdirSync, statSync, readFileSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pluginStateRoot, sharedProxyDir, sharedUsageFile, type Provider } from "./providers.ts";

export interface CollectorConfig {
  owner: string;
  dataDir: string;
  extraUsers?: Record<string, string[]>;
  // The box's own CLI login. Transcripts under dataDir were run on whatever account it was signed
  // in to at the time; tokens run on any account but billedEmail go to a separate "<user>_work"
  // row that is shown but kept out of the subscription split.
  boxLogin?: { file: string; billedEmail: string };
  // Sandboxed guests, read live from the guest registry (a TSV whose first column is the
  // username, the same file the router reads) so a new guest is tracked from their first
  // session without anyone editing this config. guestProjectsDir is the guest's transcript dir
  // with {user} in place of the name. An extraUsers entry with the same name wins.
  // guestsExclude lists registry names that are not real guests (an owner's test account).
  guestsFile?: string;
  guestProjectsDir?: string;
  guestsExclude?: string[];
  stateDir?: string; // the owner's Claude config dir when not dirname(dataDir)
}

function userDirMap(cfg: CollectorConfig): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  if (cfg.guestsFile && cfg.guestProjectsDir) {
    let text = "";
    try {
      text = readFileSync(cfg.guestsFile, "utf8");
    } catch {}
    for (const line of text.split("\n")) {
      const user = line.split("\t")[0].trim();
      if (!user || user.startsWith("#") || user === cfg.owner) continue;
      if ((cfg.guestsExclude || []).includes(user)) continue;
      map[user] = [cfg.guestProjectsDir.replaceAll("{user}", user)];
    }
  }
  return { ...map, ...(cfg.extraUsers || {}) };
}

export function trackedUsers(cfg: CollectorConfig): string[] {
  return [cfg.owner, ...Object.keys(userDirMap(cfg))];
}

export function projDirs(cfg: CollectorConfig, user: string): string[] {
  if (user === cfg.owner) return [cfg.dataDir];
  return userDirMap(cfg)[user] || [];
}

export function hourKey(iso: string): string {
  let d = new Date(iso);
  if (isNaN(d.getTime())) d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}`;
}

// Minute bucket, for the per-model split. Hour buckets are too coarse to attribute tokens to a
// rate-limit window: a window boundary falling mid-hour throws a whole hour in or out, which on
// a 5h window is enough error to swamp the model-mix signal being measured.
export function minuteKey(iso: string): string {
  let d = new Date(iso);
  if (isNaN(d.getTime())) d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
  );
}

// recursively list *.jsonl under a dir (absolute paths)
export function walkJsonl(dir: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walkJsonl(full, out);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

// Usage of automated runs that write no transcript (`claude -p --no-session-persistence`): each service
// appends one transcript-shaped line per call to <claude dir>/usage-events/<user>/<service>.jsonl.
// The folder is outside dataDir on purpose: the chat list never sees it, and boxRouter bills the user's
// own row, because these runs use the shared subscription token and not the box login.
export function usageEventsDir(cfg: CollectorConfig, user: string): string {
  return join(dirname(cfg.dataDir), "usage-events", user);
}

// Every transcript belonging to `user`: each of their project dirs walked in turn, sorted within
// the dir, with any other tracked user's nested dir removed. Identical to the enumeration
// collector.ts did inline before this was extracted, plus the user's usage-events files.
export function userTranscripts(cfg: CollectorConfig, user: string): string[] {
  const others = trackedUsers(cfg).filter((u) => u !== user);
  const files: string[] = [];

  for (const proj of projDirs(cfg, user)) {
    let isDir = false;
    try {
      isDir = statSync(proj).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;

    const nested: string[] = [];
    for (const u2 of others) {
      for (const d of projDirs(cfg, u2)) {
        if (d !== proj && d.startsWith(proj.endsWith("/") ? proj : proj + "/")) nested.push(d);
      }
    }
    const underNested = (f: string) => nested.some((n) => f.startsWith(n.endsWith("/") ? n : n + "/"));

    for (const f of walkJsonl(proj).filter((f) => !underNested(f)).sort()) files.push(f);
  }
  files.push(...walkJsonl(usageEventsDir(cfg, user)).sort()); // a missing dir gives no files
  return files;
}

// Chats on a plug-in model provider write the same JSONL under their config dir:
// <config>/claude-terminal-plugins/<plugin>/transcripts/<project>/<session>.jsonl (plugins.ts
// providerTranscriptRoots). Read from disk, because the collector loads no plug-ins. The folder name
// is the provider of every record in the file, whatever its model id. Map: file -> provider.
export function providerTranscripts(cfg: CollectorConfig, user: string): Map<string, Provider> {
  // A tracked user's own server has no stateDir: its root follows from its projects dir.
  const roots = user === cfg.owner
    ? [pluginStateRoot(cfg)]
    : projDirs(cfg, user).filter((d) => basename(d) === "projects").map((d) => pluginStateRoot({ dataDir: d }));
  const files = new Map<string, Provider>();
  for (const root of new Set(roots)) {
    let ids: string[] = [];
    try { ids = readdirSync(root).sort(); } catch { continue; }
    for (const id of ids) for (const f of walkJsonl(join(root, id, "transcripts")).sort()) files.set(f, id);
  }
  // a guest's calls on a shared plan, as the host's proxy counted them
  const own = join(sharedProxyDir(), "usage", user);
  if (user !== cfg.owner) for (const f of walkJsonl(own).sort()) files.set(f, basename(f, ".jsonl"));
  return files;
}
// Whether a transcript record's tokens are already counted from the proxy's file: a guest has no
// shared login of its own, so its own record of a shared-plan call is a second copy, and one a guest
// could edit. `plan` is the record's plan (planRouter).
export function countedByProxy(cfg: CollectorConfig, user: string, file: string, provider: Provider, plan: string): boolean {
  if (user === cfg.owner || plan !== "shared") return false;
  const counted = sharedUsageFile(user, provider);
  return file !== counted && existsSync(counted);
}

// #region box login -> billed or not
// Filip signed the box CLI in to his work account on 2026-10-08. Everything under dataDir (his own
// chats and tabs, the stonkbot classifier, the Sleeper review sessions) then ran on that plan, not
// on the personal subscription the split divides. Guests and the coach container use their own
// token and are never routed. A transcript does not record its account, so the collector notes the
// signed-in account each tick (login_periods) and every record is judged by its own timestamp.
import { HOST_PLAN_DIR, hostMirror, planOfRecord, sessionOfFile, type Mirror } from "./plan.ts";
export const WORK_SUFFIX = "_work";
export const isWorkUser = (u: string) => u.endsWith(WORK_SUFFIX);

type Db = { query: (sql: string) => { all: (...a: any[]) => any[]; get: (...a: any[]) => any; run: (...a: any[]) => any } };

// Append a period when the signed-in account differs from the last one recorded.
export function recordLogin(cfg: CollectorConfig, db: Db, now = Date.now()): void {
  if (!cfg.boxLogin) return;
  let email: string | null = null;
  try { email = JSON.parse(readFileSync(cfg.boxLogin.file, "utf8"))?.oauthAccount?.emailAddress || null; } catch { return; }
  if (!email) return;
  const last = db.query("SELECT email FROM login_periods ORDER BY since_ms DESC LIMIT 1").get() as any;
  if (last?.email === email) return;
  db.query("INSERT OR REPLACE INTO login_periods (since_ms, email) VALUES (?, ?)").run(now, email);
}

// #region turn clock
// A plan's token is fixed when a Claude process starts, and app-runner.ts replaces an idle process
// only at the start of a turn when the selected plan changed (the plan-restart in send). So every
// record of a turn ran on the plan selected when that turn's prompt arrived, even if the person
// switched plans mid-turn. A record is therefore judged at its turn's prompt time, not its own.
export function isPromptRecord(rec: any): boolean {
  if (rec?.type !== "user" || rec.isSidechain || rec.isMeta) return false;
  const c = rec.message?.content;
  return typeof c === "string" || (Array.isArray(c) && c.some((b: any) => b?.type !== "tool_result"));
}
const promptMs = (rec: any): number | null => { const t = Date.parse(rec?.timestamp || ""); return isFinite(t) ? t : null; };
// The prompt time in force at byte `start` of an open transcript: the last prompt record before it
// (read backwards in chunks), or null when there is none.
export function lastPromptBefore(fd: number, start: number): number | null {
  const CH = 1 << 20;
  let end = start, carry = "";
  while (end > 0) {
    const from = Math.max(0, end - CH), buf = Buffer.allocUnsafe(end - from);
    readSync(fd, buf, 0, buf.length, from);
    const lines = (buf.toString("utf8") + carry).split("\n");
    carry = from > 0 ? lines.shift()! : "";
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"user"')) continue;
      try { const r = JSON.parse(lines[i]); if (isPromptRecord(r)) { const t = promptMs(r); if (t != null) return t; } } catch { /* partial */ }
    }
    end = from;
  }
  return null;
}
// One per file read: feed every parsed record in order; at() is the time to judge that record by.
export function turnClock(fd: number, start: number): { at: (rec: any) => number } {
  let cur: number | null | undefined;
  return {
    at(rec) {
      if (isPromptRecord(rec)) { const t = promptMs(rec); if (t != null) cur = t; }
      if (cur === undefined) cur = start > 0 ? lastPromptBefore(fd, start) : null;
      const own = promptMs(rec);
      return cur != null && (own == null || cur <= own) ? cur : own ?? Date.now();
    },
  };
}
// #endregion

// A plan record's provider (plan records gain `provider`, absent = "claude"); undefined for an id the
// mirror cannot place, which is then treated as the record's own plan (never billed).
function providerOfPlan(m: Mirror, id: string): string | undefined {
  const p = m.plans.find((x) => x.id === id) as { provider?: string } | undefined;
  if (p) return p.provider ?? "claude";
  return (m.retired.find((x) => x.id === id) as { provider?: string } | undefined)?.provider;
}
// The connected plan a record ran on, or "shared". A selection of another provider's plan does not
// apply to the record.
function connectedPlan(m: Mirror, file: string, t: number, provider: Provider): string {
  const id = planOfRecord(m, sessionOfFile(file), t);
  if (id === "shared") return "shared";
  const of = providerOfPlan(m, id);
  return of === undefined || of === provider ? id : "shared";
}

// The proxy's own count of a guest's shared-plan calls. It is shared use whatever the guest's plan mirror
// says: the guest writes that mirror itself.
const byProxy = (user: string, file: string, provider: Provider): boolean => provider !== "claude" && file === sharedUsageFile(user, provider);

// user -> the row a record belongs to. Before the first recorded period everything is billed. `at`
// is the time to judge by (the record's turn start, see turn clock); it defaults to the record's own.
// The box login is a Claude account, so it routes Claude records only.
export function accountRouter(cfg: CollectorConfig, db: Db, planDir = HOST_PLAN_DIR): (user: string, file: string, iso: string, at?: number, provider?: Provider) => string {
  const base = boxRouter(cfg, db);
  // A record that ran on a connected plan (plan.ts mirror on the host: per chat, else the person's
  // selection at the time) is another plan's tokens, so it lands on the unbilled "<user>_work" row
  // and leaves the shared sums.
  const cache = new Map<string, Mirror>();
  return (user, file, iso, at, provider = "claude") => {
    if (byProxy(user, file, provider)) return user;
    const r = provider === "claude" ? base(user, file, iso, at) : user;
    if (isWorkUser(r)) return r;
    let m = cache.get(user);
    if (!m) { m = hostMirror(user, planDir); cache.set(user, m); }
    let t = at ?? Date.parse(iso);
    if (!isFinite(t)) t = Date.now();
    return connectedPlan(m, file, t, provider) !== "shared" ? r + WORK_SUFFIX : r;
  };
}

// The plan id a record's tokens ran on: "shared", a connected plan's id, or "box" (the box CLI login
// on an unbilled account, which has no plan id). Same judging time as accountRouter.
export function planRouter(cfg: CollectorConfig, db: Db, planDir = HOST_PLAN_DIR): (user: string, file: string, iso: string, at?: number, provider?: Provider) => string {
  const route = accountRouter(cfg, db, planDir);
  const cache = new Map<string, Mirror>();
  return (user, file, iso, at, provider = "claude") => {
    if (byProxy(user, file, provider) || !isWorkUser(route(user, file, iso, at, provider))) return "shared";
    let m = cache.get(user);
    if (!m) { m = hostMirror(user, planDir); cache.set(user, m); }
    let t = at ?? Date.parse(iso);
    if (!isFinite(t)) t = Date.now();
    const p = connectedPlan(m, file, t, provider);
    return p !== "shared" ? p : "box";
  };
}

function boxRouter(cfg: CollectorConfig, db: Db): (user: string, file: string, iso: string, at?: number) => string {
  const bl = cfg.boxLogin;
  if (!bl) return (u) => u;
  const periods = (db.query("SELECT since_ms, email FROM login_periods ORDER BY since_ms").all() as any[])
    .map((r) => ({ since: Number(r.since_ms), billed: r.email === bl.billedEmail }));
  if (!periods.some((p) => !p.billed)) return (u) => u;
  const root = cfg.dataDir.endsWith("/") ? cfg.dataDir : cfg.dataDir + "/";
  return (user, file, iso, at) => {
    if (!file.startsWith(root)) return user;
    let t = at ?? Date.parse(iso);
    if (!isFinite(t)) t = Date.now();
    let billed = true;
    for (const p of periods) { if (p.since <= t) billed = p.billed; else break; }
    return billed ? user : user + WORK_SUFFIX;
  };
}
// #endregion
