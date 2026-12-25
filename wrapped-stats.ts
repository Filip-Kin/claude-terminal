// Pure stat helpers for Claude Wrapped. No I/O: the worker, the scanner and the tests share these.
// Stat definitions and the use-case buckets follow the MIT-licensed claude-wrapped reference
// (scan-worker.mjs / common.mjs); the code here is our own.

// #region time zone
// Local time comes from an IANA zone (config.timezone, else the box's own). An hour-keyed offset cache
// keeps Intl calls to one per half hour of the year instead of one per transcript line, and makes
// the 2026-11-01 DST change (the 01:00 hour happens twice) come out right.
export interface Tz {
  name: string;
  offsetMin(ms: number): number; // minutes east of UTC at that instant
  parts(ms: number): { y: number; m: number; d: number; h: number; min: number; dow: number };
  dayKey(ms: number): string; // YYYY-MM-DD in local time
  localMidnight(y: number, m: number, d: number): number; // UTC ms of local 00:00 on y-m(0-based)-d
  yearRange(year: number): [number, number]; // [start, end) in UTC ms
}

export function makeTz(name: string = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"): Tz {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: name, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  });
  const cache = new Map<number, number>();
  const offsetMin = (ms: number): number => {
    const k = Math.floor(ms / 1_800_000);
    const hit = cache.get(k);
    if (hit !== undefined) return hit;
    const t = k * 1_800_000;
    const p: Record<string, number> = {};
    for (const x of fmt.formatToParts(new Date(t))) if (x.type !== "literal") p[x.type] = parseInt(x.value, 10);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const off = Math.round((asUtc - t) / 60000);
    cache.set(k, off);
    return off;
  };
  const parts = (ms: number) => {
    const s = new Date(ms + offsetMin(ms) * 60000);
    return { y: s.getUTCFullYear(), m: s.getUTCMonth(), d: s.getUTCDate(), h: s.getUTCHours(), min: s.getUTCMinutes(), dow: s.getUTCDay() };
  };
  const pad = (n: number) => (n < 10 ? "0" + n : "" + n);
  const dayKey = (ms: number) => {
    const p = parts(ms);
    return `${p.y}-${pad(p.m + 1)}-${pad(p.d)}`;
  };
  const localMidnight = (y: number, m: number, d: number) => {
    const wall = Date.UTC(y, m, d);
    let guess = wall - offsetMin(wall) * 60000;
    guess = wall - offsetMin(guess) * 60000;
    return guess;
  };
  const yearRange = (year: number): [number, number] => [localMidnight(year, 0, 1), localMidnight(year + 1, 0, 1)];
  return { name, offsetMin, parts, dayKey, localMidnight, yearRange };
}
const tzMemo = new Map<string, Tz>();
export function tzFor(name: string): Tz {
  let t = tzMemo.get(name);
  if (!t) { t = makeTz(name); tzMemo.set(name, t); }
  return t;
}
// #endregion

// #region hours with Claude
// DEFINITION (same as the reference): walk a session's message timestamps in order. The gap before each
// message counts as active time, capped at GAP_CAP_MS, so a long idle break counts for at most 10
// minutes and a quick back and forth counts in full. Each counted stretch is the interval
// [ts - min(gap, cap), ts]. Intervals of every session are then merged into one union, so two
// sessions running at the same time are counted once. Hours with Claude = length of that union.
export const GAP_CAP_MS = 10 * 60 * 1000;

// Append one more message time to a flat, merged interval list [s0,e0,s1,e1,...]. `last` is the
// previous timestamp of the same file (0 = none). Returns the new `last`.
export function addActivity(iv: number[], last: number, ts: number, cap = GAP_CAP_MS): number {
  if (!last) return ts;
  if (ts <= last) return last;
  const s = ts - Math.min(ts - last, cap);
  const n = iv.length;
  if (n && s <= iv[n - 1]) iv[n - 1] = ts;
  else iv.push(s, ts);
  return ts;
}

// Union of many flat interval lists, sorted and merged.
export function mergeIntervals(lists: number[][]): number[] {
  const pairs: [number, number][] = [];
  for (const l of lists) for (let i = 0; i + 1 < l.length; i += 2) pairs.push([l[i], l[i + 1]]);
  pairs.sort((a, b) => a[0] - b[0]);
  const out: number[] = [];
  for (const [s, e] of pairs) {
    const n = out.length;
    if (n && s <= out[n - 1]) { if (e > out[n - 1]) out[n - 1] = e; } else out.push(s, e);
  }
  return out;
}

export function totalMs(iv: number[]): number {
  let t = 0;
  for (let i = 0; i + 1 < iv.length; i += 2) t += iv[i + 1] - iv[i];
  return t;
}

// Split merged intervals at local midnights. Returns minutes per local day and per local hour of day.
export function splitLocal(iv: number[], tz: Tz): { perDay: Record<string, number>; perHour: number[] } {
  const perDay: Record<string, number> = {};
  const perHour = new Array<number>(24).fill(0);
  for (let i = 0; i + 1 < iv.length; i += 2) {
    let a = iv[i];
    const b = iv[i + 1];
    while (a < b) {
      const p = tz.parts(a);
      // next local hour boundary; the offset can change exactly there (DST), which is why we step hour by hour
      const off = tz.offsetMin(a) * 60000;
      const e = Math.min(b, Math.floor((a + off) / 3_600_000) * 3_600_000 + 3_600_000 - off);
      const mins = (e - a) / 60000;
      const k = tz.dayKey(a);
      perDay[k] = (perDay[k] || 0) + mins;
      perHour[p.h] += mins;
      a = e;
    }
  }
  return { perDay, perHour };
}
// #endregion

// #region streaks
const dayNum = (k: string) => {
  const [y, m, d] = k.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
};
export const dayKeyOfNum = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);

// Longest run of consecutive calendar days in a set of YYYY-MM-DD keys.
export function longestStreak(keys: Iterable<string>): { length: number; start: string | null; end: string | null } {
  const nums = [...new Set(keys)].map(dayNum).sort((a, b) => a - b);
  let best = { length: 0, start: 0, end: 0 };
  let runStart = 0;
  for (let i = 0; i < nums.length; i++) {
    if (i === 0 || nums[i] !== nums[i - 1] + 1) runStart = nums[i];
    const len = nums[i] - runStart + 1;
    if (len > best.length) best = { length: len, start: runStart, end: nums[i] };
  }
  return best.length ? { length: best.length, start: dayKeyOfNum(best.start), end: dayKeyOfNum(best.end) } : { length: 0, start: null, end: null };
}
// #endregion

// #region text helpers
export function wordCount(s: string): number {
  let n = 0;
  let inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ws = c === 32 || c === 10 || c === 9 || c === 13;
    if (!ws && !inWord) { n++; inWord = true; } else if (ws) inWord = false;
  }
  return n;
}

// Strip what the app and hooks add around a typed prompt: title request, turn context, attachment list.
export function cleanPrompt(raw: string): string {
  let t = raw;
  t = t.replace(/<title-request>[\s\S]*?<\/title-request>/g, "");
  t = t.replace(/<prior-conversation[^>]*>[\s\S]*?<\/prior-conversation>/g, "");
  t = t.replace(/<turn-context>[\s\S]*?<\/turn-context>/g, "");
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  t = t.replace(/^Attached files:\n(?:\/[^\n]*\n?)+/, "");
  return t.trim();
}

// #region substantive prompt
// The "first prompt" slide shows the first prompt that says something: not a command, not a one-word
// acknowledgement, and typed by the person (the scanner only records rows user-rows.ts calls a person's).
const ACK = /^(continue|yes|yep|yeah|y|no|nope|ok|okay|k|sure|go|go ahead|go on|proceed|do it|keep going|carry on|thanks|thank you|ty|thx|done|next|retry|try again|sounds good|looks good|lgtm|cool|nice|great|fine|resume|stop)\W*$/i;
export const MIN_FIRST_WORDS = 8;
export function isSubstantive(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (t.startsWith("/") || t.startsWith("<") || t.startsWith("[")) return false;
  if (/system-reminder|<command-name>|<command-message>|<task-notification|<turn-context>|came from Filip's inbox app/i.test(t)) return false;
  if (ACK.test(t)) return false;
  const w = wordCount(t);
  if (w < MIN_FIRST_WORDS) return false;
  return true;
}
// #endregion

export function projectName(cwd: string | null | undefined, fallbackDir = ""): string {
  const src = cwd || fallbackDir;
  if (!src) return "unknown";
  const root = src.split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0].replace(/[\\/]+$/, "");
  if (root && root === (process.env.HOME || "").replace(/[\\/]+$/, "")) return "Home";
  const base = root.split(/[\\/]/).pop() || "";
  return base.replace(/[-_][0-9a-f]{6,}$/i, "") || "home";
}

const RX = {
  please: /\b(please|pls|plz)\b/,
  thanks: /\b(thank you|thanks|thx|ty|appreciate it)\b/,
  sorry: /\b(sorry|my bad|apologies)\b/,
  swears: /\b(wtf|wth|ffs|fuck\w*|shit\w*|damn\w*|goddamn|ugh+|bruh)\b/,
  pushback: /\b(that'?s wrong|still (not|broken|doesn'?t|isn'?t)|not what i (asked|wanted)|doesn'?t work|try again|you broke|nope)\b/,
  wow: /\b(wow|amazing|incredible|perfect|beautiful|love it|nailed it|awesome|insane)\b/,
};
export interface Receipts { please: number; thanks: number; sorry: number; swears: number; pushback: number; wow: number; questions: number; allCaps: number }
export const emptyReceipts = (): Receipts => ({ please: 0, thanks: 0, sorry: 0, swears: 0, pushback: 0, wow: 0, questions: 0, allCaps: 0 });
export function scorePrompt(r: Receipts, prompt: string): void {
  const low = prompt.toLowerCase();
  if (RX.please.test(low)) r.please++;
  if (RX.thanks.test(low)) r.thanks++;
  if (RX.sorry.test(low)) r.sorry++;
  if (RX.swears.test(low)) r.swears++;
  if (RX.pushback.test(low)) r.pushback++;
  if (RX.wow.test(low)) r.wow++;
  if (prompt.includes("?")) r.questions++;
  const letters = prompt.replace(/[^A-Za-z]/g, "");
  if (letters.length >= 12 && letters.replace(/[^A-Z]/g, "").length / letters.length > 0.75) r.allCaps++;
}
// #endregion

// #region genres
// Use-case buckets, scored on the first prompts of each session (same idea as the reference).
export const GENRES: [string, RegExp][] = [
  ["Building apps and sites", /\b(build|app|website|site|landing page|component|frontend|react|ui|page|feature|implement|dashboard|game|prototype|extension)\b/g],
  ["Fixing bugs", /\b(bug|bugs|error|errors|fix|fixing|broken|crash|crashing|failing|fails|doesn'?t work|not working|issue|traceback|exception|debug)\b/g],
  ["Automation and agents", /\b(automate|automation|workflow|agent|agents|cron|schedule|scheduled|webhook|integration|mcp|pipeline|bot|scrape|scraper)\b/g],
  ["Writing and content", /\b(write|writing|rewrite|script|post|email|copy|blog|article|caption|newsletter|youtube|outline|description|proposal)\b/g],
  ["Data and analysis", /\b(data|analy[sz]e|analysis|csv|spreadsheet|sheet|chart|report|metrics|sql|database|numbers|stats|forecast)\b/g],
  ["Research and learning", /\b(research|explain|what is|how does|how do|learn|compare|summari[sz]e|understand|why does|find out)\b/g],
  ["Design and media", /\b(design|logo|thumbnail|image|images|video|animation|animate|color|font|style|brand|render|edit|photo|music|audio)\b/g],
  ["DevOps and setup", /\b(deploy|deployment|install|setup|set up|config|configure|server|docker|git|github|env|ssh|aws|domain|dns|nginx|systemd)\b/g],
  ["Refactoring and cleanup", /\b(refactor|clean ?up|organi[sz]e|rename|simplify|restructure|migrate|migration|tidy)\b/g],
  ["Testing and review", /\b(test|tests|testing|review|audit|verify|check|qa|lint|coverage)\b/g],
];
export function categorize(text: string): string {
  if (!text) return "Everything else";
  const t = text.toLowerCase();
  let cat = "Everything else";
  let best = 0;
  for (const [name, re] of GENRES) {
    const m = t.match(re);
    if (m && m.length > best) { best = m.length; cat = name; }
  }
  return cat;
}
// #endregion

// #region prices
// USD per million tokens, first-party API list prices as cached in the claude-api skill on 2026-11-03
// (model table: input/output; cache reads: Fable 5.2 $0.20, Opus 5.5 $0.20, Sonnet 5.5 $0.10; cache write
// = 1.25x input for the 5 minute TTL). Cache reads for the models where the skill gives no figure are
// assumed 0.1x input. Subscription use is not billed this way: the total is "what it would have cost".
export const PRICE_SOURCE = "claude-api skill model table, cached 2026-11-03";
export interface Price { input: number; output: number; cacheRead: number; cacheWrite: number }
const P = (input: number, output: number, cacheRead: number): Price => ({ input, output, cacheRead, cacheWrite: input * 1.25 });
export const PRICES: Record<string, Price> = {
  "claude-fable-5-2": P(8, 40, 0.2),
  "claude-fable-5-1": P(10, 50, 1),
  "claude-fable-5": P(10, 50, 1),
  "claude-opus-5-6": P(4, 20, 0.2),
  "claude-opus-5-5": P(4, 20, 0.2),
  "claude-opus-5": P(5, 25, 0.5),
  "claude-opus-4-8": P(5, 25, 0.5),
  "claude-opus-4-7": P(5, 25, 0.5),
  "claude-opus-4-6": P(5, 25, 0.5),
  "claude-sonnet-5-6": P(2, 10, 0.1),
  "claude-sonnet-5-5": P(2, 10, 0.1),
  "claude-sonnet-5": P(2, 10, 0.2),
  "claude-sonnet-4-6": P(3, 15, 0.3),
  "claude-haiku-5-5": P(0.1, 0.5, 0.01),
  "claude-haiku-4-5": P(1, 5, 0.1),
};
export function priceOf(model: string): Price | null {
  if (PRICES[model]) return PRICES[model];
  const base = model.replace(/-\d{8}$/, "");
  return PRICES[base] || null;
}
export interface TokenSet { input: number; output: number; cacheRead: number; cacheWrite: number }
export function costOf(model: string, t: TokenSet): number | null {
  const p = priceOf(model);
  if (!p) return null;
  return (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite) / 1e6;
}
// #endregion

// #region personality
// Four measurable axes, each two-sided, give 16 deterministic archetypes.
export interface AxisInput {
  prompts: number;
  nightShare: number; // share of prompts typed 22:00 to 04:59 local
  editShare: number; // Edit/Write calls as a share of all tool calls
  delegations: number; // subagents + skill calls
  sessionMedianMin: number; // median active minutes of a session
}
export interface Axes { night: number; builder: number; delegator: number; marathon: number }
export const AXIS_CUT = { night: 0.25, builder: 0.15, delegator: 6, marathon: 30 };
export function axesOf(a: AxisInput): Axes {
  return {
    night: a.nightShare,
    builder: a.editShare,
    delegator: a.prompts ? (a.delegations / a.prompts) * 100 : 0, // per 100 prompts
    marathon: a.sessionMedianMin,
  };
}
export interface Archetype { key: string; name: string; tagline: string }
const ARCH: Record<string, [string, string]> = {
  NBGM: ["The Night Architect", "Builds whole systems after dark and hands the grunt work to a crew."],
  NBGS: ["The Midnight Dispatcher", "Quick late-night jobs, handed out to helpers."],
  NBHM: ["The Graveyard Shifter", "Long nights, hands on every line."],
  NBHS: ["The Moonlit Patcher", "Short late sessions, straight to the fix."],
  NAGM: ["The Night Scholar", "Long dark sessions of questions, with a research team on call."],
  NAGS: ["The Insomniac Strategist", "Late questions, delegated answers."],
  NAHM: ["The Lamplight Philosopher", "Deep late conversations, one question at a time."],
  NAHS: ["The Midnight Querent", "A burst of questions after the world goes quiet."],
  DBGM: ["The Foreman", "Daylight, big builds, a full crew."],
  DBGS: ["The Daytime Conductor", "Short sessions, many moving parts."],
  DBHM: ["The Craftsperson", "Long daytime builds, every edit by hand."],
  DBHS: ["The Quick Fixer", "Day shift, short sessions, fast patches."],
  DAGM: ["The Research Director", "Long daytime inquiries run through delegates."],
  DAGS: ["The Briefing Boss", "Short questions, sharp delegation."],
  DAHM: ["The Deep Reader", "Long daytime sessions of careful questions."],
  DAHS: ["The Curious Drop-in", "Quick questions, back to the day."],
};
export function personality(ax: Axes): Archetype {
  const key = (ax.night >= AXIS_CUT.night ? "N" : "D") + (ax.builder >= AXIS_CUT.builder ? "B" : "A") + (ax.delegator >= AXIS_CUT.delegator ? "G" : "H") + (ax.marathon >= AXIS_CUT.marathon ? "M" : "S");
  const [name, tagline] = ARCH[key];
  return { key, name, tagline };
}
// #endregion

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// #region guess quiz ranges
// Four ranges for "how many hours": Under A, A to B, B to C, Over C. The real value sits in the second or the third, which of
// the two is fixed by the value itself (a replay shows the same question). Edges are round numbers at the value's scale,
// close to it (the example 669 gives 500, 700, 900 or 400, 600, 800).
export interface RangeOption { label: string; lo: number; hi: number }
const STEPS = [1, 2, 5];
function niceStep(real: number): number {
  const target = Math.max(1, real / 6);
  let best = 1;
  for (let mag = 1; mag <= 1e9; mag *= 10) for (const m of STEPS) { const s = m * mag; if (s <= target) best = s; }
  return best;
}
const fnv = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
export function optionsFor(real: number): RangeOption[] {
  const k = 1 + (fnv(String(Math.round(real))) % 2); // index of the range holding the real value: 1 or 2
  const mult = k === 1 ? [0.8, 1.1, 1.4] : [0.6, 0.9, 1.2];
  const step = niceStep(real);
  const e = mult.map((m) => Math.max(1, Math.round((real * m) / step) * step));
  while (e[k - 1] > real) e[k - 1] -= step; // the edge below the value is at or under it
  while (e[k] <= real) e[k] += step; // the edge above it is over it
  if (e[0] < 1) e[0] = 1;
  for (let i = 1; i < 3; i++) if (e[i] <= e[i - 1]) e[i] = e[i - 1] + step;
  const f = (n: number) => Math.round(n).toLocaleString("en-US");
  const rs = [{ lo: 0, hi: e[0] }, { lo: e[0], hi: e[1] }, { lo: e[1], hi: e[2] }, { lo: e[2], hi: Infinity }];
  return rs.map((r) => ({ ...r, label: r.hi === Infinity ? `Over ${f(r.lo)}` : r.lo === 0 ? `Under ${f(r.hi)}` : `${f(r.lo)} to ${f(r.hi)}` }));
}
// #endregion
