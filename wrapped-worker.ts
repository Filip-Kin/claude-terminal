// Claude Wrapped: reads ONE transcript (.jsonl) and returns a small mergeable partial. Runs in a Bun
// worker thread (wrapped-scan.ts spawns a few), and is imported directly by the tests.
//
// Memory is flat: the file is read in 4 MB chunks and split on newlines. A line over BIG_LINE bytes
// (a base64 screenshot in a tool result) is never held whole: only its first 256 and last 1024 bytes
// are kept, which is enough to tell user from assistant and to read the trailing timestamp.
import { openSync, readSync, closeSync } from "node:fs";
import { basename, dirname } from "node:path";
import { classifyUserRow, HIDDEN_STRIP, RESUME_PROMPT_RE, skillLoadName, textOfContent, type RowState } from "./user-rows.ts";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import {
  addActivity, categorize, cleanPrompt, emptyReceipts, tzFor, projectName, scorePrompt, isSubstantive, type Tz, wordCount, type Receipts,
} from "./wrapped-stats.ts";

export const SCAN_VERSION = 8;
const CHUNK = 1 << 22;
const BIG_LINE = 3 << 20;

export interface DayAgg { p: number; w: number; m: number; t: number; o: number } // t: every token read or written, o: output tokens
export interface ModelAgg { msgs: number; input: number; output: number; cacheRead: number; cacheWrite: number }
export type LimitKind = "session" | "weekly" | "model" | "spend";
// one usage-limit line: when, which limit, whether a turn was running, the reset time as written, the prompt it cut off
export interface LimitHit { ts: number; kind: LimitKind; mid: boolean; reset: string | null; prompt: string | null }
export const LIMIT_COLLAPSE_MS = 5 * 60_000;
export function limitKind(text: string): LimitKind | null {
  const t = text.slice(0, 160).toLowerCase();
  if (/monthly spend limit|spend limit/.test(t)) return "spend";
  if (/weekly limit/.test(t)) return "weekly";
  if (/session limit|5-hour limit/.test(t)) return "session";
  if (/(hit|reached) your .{1,40} limit/.test(t)) return "model";
  return null;
}
// "resets 12:30am (...)" or "resets Nov 23, 2am" -> "00:30" / "Nov 23 02:00"
export function resetText(text: string): string | null {
  const m = text.match(/resets\s+(?:([A-Z][a-z]{2}\s+\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return null;
  let h = Number(m[2]) % 12;
  if (m[4].toLowerCase() === "pm") h += 12;
  const hm = String(h).padStart(2, "0") + ":" + (m[3] || "00");
  return m[1] ? m[1] + " " + hm : hm;
}
export interface PromptRef { ts: number; text: string; project: string }
export interface FilePartial {
  v: number;
  sub: boolean;
  sid: string;
  parent: string | null; // a subagent file: the session that spawned it
  project: string;
  entry: string | null;
  human: boolean; // at least one typed prompt in the year
  iv: number[]; // merged active intervals (human sessions only), flat [s,e,...]
  first: number; // first and last in-year message time
  last: number;
  days: Record<string, DayAgg>;
  hours: number[]; // typed prompts per local hour
  weekdays: number[];
  prompts: number;
  words: number;
  receipts: Receipts;
  interrupts: number;
  absolutelyRight: number;
  claudeWords: number;
  models: Record<string, ModelAgg>;
  tools: Record<string, number>;
  skills: Record<string, number>;
  slash: Record<string, number>;
  mcp: Record<string, number>;
  agents: Record<string, number>;
  langs: Record<string, number>;
  gitCommits: number;
  gitPushes: number;
  webSearches: number;
  webFetches: number;
  linesWritten: number;
  firstPrompt: PromptRef | null;
  longest: { ts: number; words: number; project: string; text: string } | null;
  shortest: { ts: number; chars: number; text: string } | null;
  rep: Record<string, number>; // short normalised prompts and how often each was typed
  category: string | null; // genre of the session, from its first prompts
  sessionPrompts: number;
  cwd: string | null; // the folder the session started in (says little: see wrapped-projects.ts)
  pts: number[]; // times of the typed prompts, in order: the turn boundaries
  dirs: string[]; // absolute paths the tool calls touched, deduplicated
  touch: number[]; // flat [second, dir index, weight, ...]: same dir within a minute is merged; Edit/Write weigh 3, the rest 1
  limits: LimitHit[];
}

const LANGS: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
  py: "Python", ipynb: "Python", rb: "Ruby", go: "Go", rs: "Rust", java: "Java", kt: "Kotlin", swift: "Swift",
  c: "C", h: "C", cpp: "C++", cc: "C++", hpp: "C++", cs: "C#", php: "PHP", dart: "Dart", lua: "Lua",
  vue: "Vue", svelte: "Svelte", html: "HTML", htm: "HTML", css: "CSS", scss: "CSS", md: "Markdown", mdx: "Markdown",
  json: "JSON", yaml: "YAML", yml: "YAML", toml: "TOML", xml: "XML", csv: "CSV", sql: "SQL",
  sh: "Shell", bash: "Shell", zsh: "Shell", dockerfile: "Docker", svg: "SVG", scad: "OpenSCAD", gcode: "G-code",
  ino: "Arduino", service: "systemd", conf: "Config", ini: "Config", env: "Config",
};
const BUILTIN_SLASH = new Set(["clear", "compact", "model", "config", "help", "resume", "login", "logout", "cost", "status", "exit", "quit", "memory",
  "permissions", "doctor", "init", "mcp", "hooks", "agents", "context", "usage", "rewind", "effort", "fast", "vim", "theme", "ide", "add-dir",
  "export", "bug", "feedback", "release-notes", "statusline", "upgrade", "plugin", "plugins", "output-style", "todos", "tasks", "rename", "stats",
  "insights", "name", "goal", "loop", "sandbox", "btw", "copy", "skills", "remote-control", "install-github-app"]);
// a prompt that starts with a path, not a command
export const FS_ROOTS = new Set(["tmp", "media", "home", "etc", "var", "usr", "data", "mnt", "opt", "root", "bin", "srv", "dev", "proc", "sys", "run", "name"]);

const inc = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] || 0) + n; };

type Rec = {
  type?: string; timestamp?: string; cwd?: string; entrypoint?: string; isSidechain?: boolean; isMeta?: boolean; isCompactSummary?: boolean;
  origin?: { kind?: string; name?: string; from?: string }; promptId?: string; isApiErrorMessage?: boolean; error?: string; uuid?: string; message?: { id?: string; model?: string; content?: unknown; usage?: Record<string, unknown> };
};

// Count one typed prompt into a partial. Shared by the transcript reader and the history.jsonl reader.
export function recordPrompt(P: FilePartial, tz: Tz, ts: number, dk: string, prompt: string, pr: string, g: { text: string; n: number }): void {
  P.human = true;
  P.prompts++;
  P.sessionPrompts++;
  const words = wordCount(prompt);
  P.words += words;
  const lp = tz.parts(ts);
  P.hours[lp.h]++;
  P.weekdays[lp.dow]++;
  const d = (P.days[dk] ||= { p: 0, w: 0, m: 0, t: 0, o: 0 });
  d.p++; d.w += words;
  P.pts.push(ts);
  scorePrompt(P.receipts, prompt);
  if (g.n < 3) { g.text += " " + prompt.slice(0, 1500); g.n++; }
  const one = prompt.replace(/\s+/g, " ").trim();
  if (isSubstantive(prompt) && (!P.firstPrompt || ts < P.firstPrompt.ts)) P.firstPrompt = { ts, text: one.slice(0, 400), project: pr };
  if (!P.longest || words > P.longest.words) P.longest = { ts, words, project: pr, text: one.slice(0, 300) };
  if (!P.shortest || one.length < P.shortest.chars) P.shortest = { ts, chars: one.length, text: one };
  if (one.length >= 2 && one.length <= 60) inc(P.rep, one.toLowerCase());
}

export function newPartial(sid: string, sub: boolean): FilePartial {
  return {
    v: SCAN_VERSION, sub, sid, parent: null, project: "", entry: null, human: false, iv: [], first: 0, last: 0, days: {},
    hours: new Array<number>(24).fill(0), weekdays: new Array<number>(7).fill(0), prompts: 0, words: 0, receipts: emptyReceipts(),
    interrupts: 0, absolutelyRight: 0, claudeWords: 0, models: {}, tools: {}, skills: {}, slash: {}, mcp: {}, agents: {}, langs: {},
    gitCommits: 0, gitPushes: 0, webSearches: 0, webFetches: 0, linesWritten: 0, firstPrompt: null, longest: null, shortest: null,
    rep: {}, category: null, sessionPrompts: 0, cwd: null, pts: [], dirs: [], touch: [], limits: [],
  };
}

export const BUILTIN = BUILTIN_SLASH;

// `hide`: cwd prefixes (cfg.historyHide) whose sessions are automation; the app hides them from its history list too.
// `spawned`: ids of chats started by claude-spawn (the app's claude-app-spawned.json); their first user row is a brief, not a prompt.
export function scanFile(file: string, year: number, tzName: string, hide: string[] = [], spawned: ReadonlySet<string> = new Set()): FilePartial | null {
  const tz = tzFor(tzName);
  const [yStart, yEnd] = tz.yearRange(year);
  const sub = /[\\/](subagents|workflows)[\\/]/.test(file);
  const P = newPartial(basename(file, ".jsonl"), sub);
  if (sub) P.parent = (file.split(/[\\/]subagents[\\/]|[\\/]workflows[\\/]/)[0].split("/").pop()) || null;
  let cwd: string | null = null;
  let lastTs = 0;
  const seenMsg = new Set<string>();
  const seenPrompt = new Set<string>();
  const rowState: RowState = { stamped: false }; // user-rows.ts: set once a human-stamped row is seen, fed in file order like the app's renderer
  // The first user row of a spawned chat is the brief, not a prompt. Two real markers: the app's registry of claude-spawn ids,
  // and an agent-name record written before the first user row, which the CLI writes for `claude "<brief>" --name N`, the
  // command the pre-registry (before 2026-11-21) terminal-tab claude-spawn ran.
  let briefPending = spawned.has(P.sid);
  let sawUserRow = false;
  let afterFresh = false; // the previous entry is the person's own fresh prompt
  let lastPrompt: string | null = null;
  const g = { text: "", n: 0 };
  const day = (k: string): DayAgg => (P.days[k] ||= { p: 0, w: 0, m: 0, t: 0, o: 0 });
  const projDir = (file.split("/projects/")[1] || "").split("/")[0];
  const projNow = () => P.project || projectName(cwd, projDir);

  // Mark a message time. Returns the local day key, or null when the time is outside the year.
  const touch = (ts: number): string | null => {
    if (!ts || ts < yStart || ts >= yEnd) return null;
    if (!P.first || ts < P.first) P.first = ts;
    if (ts > P.last) P.last = ts;
    lastTs = addActivity(P.iv, lastTs, ts);
    return tz.dayKey(ts);
  };

  // Paths a tool call touched, for the project of the turn (wrapped-projects.ts maps them at merge time).
  const HOME = process.env.HOME || "";
  const SKIP = ["/tmp", "/dev", "/proc", "/sys", "/usr", "/bin", "/sbin", "/lib", "/etc", "/run", "/snap", HOME + "/.claude"];
  const dirIdx = new Map<string, number>();
  const touchPath = (ts: number, path: string, w: number) => {
    let p = path.startsWith("~/") ? HOME + path.slice(1) : path;
    if (!p.startsWith("/") || p.startsWith("//") || p.length < 4 || p.includes("/node_modules")) return;
    if (SKIP.some((x) => p === x || p.startsWith(x + "/"))) return;
    p = p.replace(/[,.:;]+$/, "");
    let idx = dirIdx.get(p);
    if (idx === undefined) { if (P.dirs.length >= 600) return; idx = P.dirs.length; P.dirs.push(p); dirIdx.set(p, idx); }
    const t = Math.floor(ts / 1000);
    const n = P.touch.length;
    if (n >= 3 && P.touch[n - 2] === idx && t - P.touch[n - 3] <= 60) P.touch[n - 1] += w;
    else if (n < 90000) P.touch.push(t, idx, w);
  };
  const fileDir = (fp: string) => dirname(fp);
  const BASH_PATH = /(?:^|[\s"'=(`])(~?\/[^\s"'`;|&<>()$*?{}\\]{2,})/g;

  const handleBig = (head: Buffer, tail: Buffer) => {
    const t = tail.toString("latin1");
    const i = t.lastIndexOf('"timestamp":"');
    if (i === -1) return;
    const h = head.toString("latin1");
    if (!h.includes('"type":"user"') && !h.includes('"type":"assistant"')) return;
    touch(Date.parse(t.slice(i + 13, i + 37)));
  };

  const queued = (s: string) => {
    let o: Rec & { attachment?: { type?: string; prompt?: unknown; origin?: Rec["origin"]; isMeta?: boolean; source_uuid?: string } };
    try { o = JSON.parse(s); } catch { return; }
    const a = o.attachment;
    if (!a || a.type !== "queued_command") return;
    const ts = Date.parse(o.timestamp || "") || lastTs;
    const dk = touch(ts);
    if (!dk) return;
    const raw = textOfContent(a.prompt);
    const origin = a.origin ?? o.origin;
    userRow(raw.replace(HIDDEN_STRIP, ""), origin, !!(a.isMeta ?? o.isMeta), ts, dk, a.source_uuid || o.uuid, origin?.kind === "human" || raw.includes("<turn-context>"), raw.includes("<turn-context>"));
  };

  const handleLine = (line: Buffer) => {
    const isUser = line.indexOf('"type":"user"') !== -1;
    const isAsst = !isUser && line.indexOf('"type":"assistant"') !== -1;
    if (!isUser && !isAsst) {
      if (!sawUserRow && line.indexOf('"type":"agent-name"') !== -1) briefPending = true;
      if (!sub && line.indexOf('"queued_command"') !== -1 && line.indexOf('"type":"attachment"') !== -1) queued(line.toString("utf8"));
      return;
    }
    const s = line.toString("utf8");
    if (s.includes('"tool_result"') && !isAsst) {
      afterFresh = false;
      const i = s.lastIndexOf('"timestamp":"');
      if (i !== -1) touch(Date.parse(s.slice(i + 13, i + 37)));
      if (s.includes("[Request interrupted by user")) P.interrupts++;
      return;
    }
    let o: Rec;
    try { o = JSON.parse(s) as Rec; } catch { return; }
    if (o.type !== "user" && o.type !== "assistant") return;
    const ts = Date.parse(o.timestamp || "");
    if (!ts) return;
    if (!cwd && o.cwd) cwd = o.cwd;
    if (!P.entry && o.entrypoint) P.entry = o.entrypoint;
    const dk = touch(ts);
    if (!dk) return;

    if (o.type === "assistant") {
      const m = o.message || {};
      if (!sub && o.isApiErrorMessage && o.error === "rate_limit") {
        const blk = Array.isArray(m.content) ? (m.content as { type?: string; text?: string }[]).find((b) => b.type === "text") : undefined;
        const kind = blk?.text ? limitKind(blk.text) : null;
        const prev = P.limits[P.limits.length - 1];
        if (kind && !(prev && ts - prev.ts < LIMIT_COLLAPSE_MS)) {
          P.limits.push({ ts, kind, mid: !afterFresh, reset: resetText(blk!.text!), prompt: lastPrompt });
        }
        return;
      }
      afterFresh = false;
      const model = m.model;
      const u = (m.usage || {}) as Record<string, number | undefined>;
      // Tokens: every line with usage, no dedupe, so the totals match what collector.ts puts in usage.db.
      const input = u.input_tokens || 0, output = u.output_tokens || 0, cr = u.cache_read_input_tokens || 0, cw = u.cache_creation_input_tokens || 0;
      day(dk).t += input + output + cr + cw;
      day(dk).o += output;
      if (model && model !== "<synthetic>") {
        const id = m.id || o.uuid || "";
        const mm = (P.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
        mm.input += input; mm.output += output; mm.cacheRead += cr; mm.cacheWrite += cw;
        if (!id || !seenMsg.has(id)) {
          if (id) seenMsg.add(id);
          mm.msgs++;
          if (!sub) day(dk).m++;
        }
      }
      P.webSearches += (u as { server_tool_use?: { web_search_requests?: number } }).server_tool_use?.web_search_requests || 0;
      const blocks = Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : [];
      for (const b of blocks) {
        if (b.type === "text" && typeof b.text === "string") {
          if (!sub) P.claudeWords += wordCount(b.text);
          if (/absolutely right/i.test(b.text)) P.absolutelyRight++;
        } else if (b.type === "tool_use") {
          const name = typeof b.name === "string" ? b.name : "unknown";
          const inp = (b.input && typeof b.input === "object" ? b.input : {}) as Record<string, unknown>;
          if (name.startsWith("mcp__")) { inc(P.mcp, name.split("__")[1] || "mcp"); inc(P.tools, "MCP"); } else inc(P.tools, name);
          if (name === "Skill" && typeof inp.skill === "string") inc(P.skills, inp.skill.replace(/^\//, ""));
          if (name === "Task" || name === "Agent") inc(P.agents, typeof inp.subagent_type === "string" ? inp.subagent_type : "general-purpose");
          if (name === "WebFetch") P.webFetches++;
          if (name === "WebSearch") P.webSearches++;
          if (name === "Bash" && typeof inp.command === "string") {
            if (/\bgit\b[^\n]*\bcommit\b/.test(inp.command)) P.gitCommits++;
            if (/\bgit\b[^\n]*\bpush\b/.test(inp.command)) P.gitPushes++;
          }
          const fp = [inp.file_path, inp.notebook_path, inp.path].find((x): x is string => typeof x === "string");
          if (fp) {
            if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) touchPath(ts, fileDir(fp), 3);
            else if (name === "Read") touchPath(ts, fileDir(fp), 1);
            else if (name === "Grep" || name === "Glob") touchPath(ts, fp, 1);
          }
          if (name === "Bash" && typeof inp.command === "string") {
            let n = 0;
            for (const m of inp.command.matchAll(BASH_PATH)) {
              const last = m[1].split("/").pop() || "";
              touchPath(ts, last.includes(".") ? fileDir(m[1]) : m[1], 1);
              if (++n >= 6) break;
            }
          }
          if (fp && /^(Edit|Write|MultiEdit|NotebookEdit|Read)$/.test(name)) {
            const base = (fp.split("/").pop() || "").toLowerCase();
            const ext = base === "dockerfile" ? "dockerfile" : base.includes(".") ? base.split(".").pop() || "" : "";
            const lang = LANGS[ext];
            if (lang) inc(P.langs, lang, name === "Read" ? 1 : 3);
          }
          if (name === "Write" && typeof inp.content === "string") P.linesWritten += inp.content.split("\n").length;
          if (name === "Edit" && typeof inp.new_string === "string") P.linesWritten += inp.new_string.split("\n").length;
        }
      }
      return;
    }

    // user record
    if (sub || o.isSidechain || o.isCompactSummary) return;
    const raw = textOfContent(o.message?.content);
    userRow(raw.replace(HIDDEN_STRIP, ""), o.origin, !!o.isMeta, ts, dk, o.promptId || o.uuid, o.origin?.kind === "human" || raw.includes("<turn-context>") || o.entrypoint === "cli", raw.includes("<turn-context>"));
  };

  // One user-role row, or a queued_command attachment (a message sent while a turn ran). Same calls as parseTranscript in app-runner.ts.
  // `typed`: this row carries proof a person wrote it. user-rows.ts says "user" to any unstamped row of an unstamped
  // transcript, which includes SDK automation (email agent, label jobs); a stamp, the app's turn context or the terminal
  // entrypoint is what tells a person's legacy row from that.
  const userRow = (txt: string, origin: Rec["origin"], isMeta: boolean, ts: number, dk: string, pid: string | undefined, typed: boolean, appTurn: boolean) => {
    afterFresh = false;
    if (!isMeta) { sawUserRow = true; if (briefPending) { briefPending = false; return; } }
    if (txt.trim().startsWith("[Request interrupted by user")) { P.interrupts++; return; }
    if (skillLoadName(txt) || (isMeta && RESUME_PROMPT_RE.test(txt.trim()))) return;
    // A row with the app's turn context and no origin is a browser turn from before the human stamp existed. Once a transcript
    // holds one stamped row, user-rows.ts calls every unstamped row after it automated, which would drop these (329 prompts
    // in one real session), so such a row is judged on its own under the legacy rule.
    const v = classifyUserRow(txt, origin, isMeta, !origin && appTurn ? { stamped: false } : rowState);
    if (v.kind !== "user" || !typed) return;
    afterFresh = true;
    if (pid) { if (seenPrompt.has(pid)) return; seenPrompt.add(pid); }
    let prompt = cleanPrompt(txt);
    const cmd = prompt.match(/<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/);
    if (cmd) {
      if (!BUILTIN_SLASH.has(cmd[1])) inc(P.slash, cmd[1]);
      const args = prompt.match(/<command-args>([\s\S]*?)<\/command-args>/);
      prompt = args ? args[1].trim() : "";
      if (!prompt) prompt = "/" + cmd[1];
    } else if (prompt.startsWith("<")) return;
    else {
      const sl = prompt.match(/^\/([A-Za-z][\w:-]*)(\s|$)/);
      if (sl && !BUILTIN_SLASH.has(sl[1]) && !FS_ROOTS.has(sl[1])) inc(P.slash, sl[1]);
    }
    if (!prompt) return;
    recordPrompt(P, tz, ts, dk, prompt, projNow(), g);
    lastPrompt = prompt.replace(/\s+/g, " ").trim().slice(0, 300);
  };

  let fd = -1;
  try { fd = openSync(file, "r"); } catch { return null; }
  try {
        const buf = Buffer.allocUnsafe(CHUNK);
    let carry: Buffer | null = null;
    let big: { head: Buffer; tail: Buffer } | null = null;
    let pos = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      const view = buf.subarray(0, n);
      let start = 0;
      while (start <= n) {
        const nl = view.indexOf(10, start);
        const end = nl === -1 ? n : nl;
        const seg = view.subarray(start, end);
        const complete = nl !== -1;
        if (big) {
          big.tail = Buffer.concat([big.tail, seg]).subarray(-1024);
          if (complete) { handleBig(big.head, big.tail); big = null; }
        } else {
          // a whole line inside this chunk is handled in place; only a split line is copied
          const joined: Buffer = carry ? Buffer.concat([carry, seg]) : complete ? seg : Buffer.from(seg);
          carry = null;
          if (joined.length > BIG_LINE) {
            if (complete) handleBig(joined.subarray(0, 256), joined.subarray(-1024));
            else big = { head: Buffer.from(joined.subarray(0, 256)), tail: Buffer.from(joined.subarray(-1024)) };
          } else if (complete) {
            if (joined.length) handleLine(joined);
          } else carry = joined;
        }
        if (!complete) break;
        start = nl + 1;
      }
    }
    if (big) handleBig(big.head, big.tail);
    else if (carry && (carry as Buffer).length) handleLine(carry as Buffer);
  } finally {
    closeSync(fd);
  }

  P.project = projNow();
  P.cwd = cwd;
  if (!P.human && !sub) { P.touch = []; P.dirs = []; P.pts = []; } // an automated session: nothing here is used
  if (cwd && hide.some((h) => cwd!.startsWith(h))) P.human = false; // automation cwd: like the app's history list, not a person's session
  if (!P.human || sub) P.iv = [];
  if (P.human) P.category = categorize(g.text);
  if (!P.first && !Object.keys(P.models).length) return null;
  return P;
}

if (!isMainThread && parentPort) {
  const { year, tz, hide, spawned } = workerData as { year: number; tz: string; hide?: string[]; spawned?: string[] };
  const spawnedIds = new Set(spawned || []);
  parentPort.on("message", (m: { id: number; file: string } | "exit") => {
    if (m === "exit") { process.exit(0); }
    let partial: FilePartial | null = null;
    let error: string | null = null;
    try { partial = scanFile(m.file, year, tz, hide, spawnedIds); } catch (e) { error = String((e as Error)?.message || e); }
    parentPort!.postMessage({ id: m.id, partial, error });
  });
  parentPort.postMessage({ ready: true });
}
