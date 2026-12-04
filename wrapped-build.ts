// Claude Wrapped: merge per-file partials plus usage.db into the one JSON
// the story reads. Pure: no file or db access, so the tests can feed it fake partials.
//
// Rule for every block: when the data cannot support it, leave it null or empty. The UI skips a slide
// whose block is missing or too thin. Nothing is invented.
import type { FilePartial } from "./wrapped-worker.ts";
import { turnMs, turnProjects, type TouchEvent } from "./wrapped-projects.ts";
import {
  axesOf, costOf, emptyReceipts, longestStreak, median, mergeIntervals, personality, PRICE_SOURCE, splitLocal, totalMs, type Archetype, type Axes, type Receipts, type Tz,
} from "./wrapped-stats.ts";

export const WRAPPED_VERSION = 1;

// #region types
export interface UsageInput {
  hourly: { hour: string; total: number; output: number }[]; // hour_utc "YYYY-MM-DDTHH"
}
export interface BuildInput {
  user: string;
  year: number;
  tz: Tz;
  now: number;
  scanMs: number;
  partials: FilePartial[]; // transcripts
  history: FilePartial[]; // history.jsonl sessions that have no transcript
  historyCount: number;
  usage: UsageInput | null;
  rootOf?: (path: string) => string | null; // path to project name (wrapped-projects.ts); without it no turn has a project
}
export interface Slice { name: string; value: number; share: number }
export interface WrappedData {
  v: number;
  user: string;
  year: number;
  generatedAt: number;
  tz: string;
  scanMs: number;
  coverage: {
    transcripts: { from: string; to: string; files: number } | null;
    history: { from: string; to: string; prompts: number } | null;
    usage: { from: string; to: string } | null;
  };
  prompts: { count: number; words: number; avgWords: number; comparison: { unit: string; per: number; n: number } } | null;
  limits: {
    total: number;
    byKind: Record<"session" | "weekly" | "model" | "spend", number>;
    midTask: number;
    worstDay: { date: string; count: number };
    latest: { date: string; time: string }; // the hit that came latest into the night (18:00 to 05:59)
    resets: string[]; // reset times as written in the limit lines, 24-hour, newest last (max 24)
    cutOff: { date: string; text: string } | null; // story only, never in share
  } | null;
  thin: boolean; // too little to tell a story: under 20 prompts, or fewer than 5 kinds of data. The prompt to open Wrapped is not shown.
  firstPrompt: { ts: number; date: string; text: string; project: string | null } | null;
  active: {
    hours: number; // hours with Claude (see wrapped-stats.ts definition)
    definition: string;
    days: number;
    perDay: Record<string, { p: number; min: number; tokensOnly?: boolean }>; // tokensOnly: a day before the first prompt source, shown from usage.db tokens
    since: string; // earliest day covered by a source used for active days
    perMonth: { month: number; days: number; hours: number }[];
    streak: { length: number; start: string | null; end: string | null };
    bestMonth: number | null;
  } | null;
  sessions: { count: number; medianMin: number; longest: { project: string | null; date: string; activeMin: number; prompts: number } | null } | null;
  // The day with the most output tokens from human sessions and their subagents (transcript days only)
  biggestDay: { date: string; outputTokens: number; tokens: number; prompts: number; minutes: number; project: string | null } | null;
  // list: main sessions only (the model the person chose); subagents: set when they produced over 10% of all output
  models: { basis: "output tokens" | "messages"; list: { id: string; name: string; value: number; share: number }[]; from: string; subagents: { share: number; id: string; name: string } | null } | null;
  // Real projects only, by what each turn touched (wrapped-projects.ts). Prompts and hours that belong to no project are
  // in outside; `more` is everything below the list. projects + more + outside = all prompts, and all hours.
  projects: { name: string; prompts: number; hours: number }[];
  projectsMore: { count: number; prompts: number; hours: number };
  projectsOutside: { prompts: number; hours: number };
  genres: Slice[];
  skills: { name: string; count: number }[];
  slash: { name: string; count: number }[];
  tools: { name: string; count: number }[];
  mcp: { name: string; count: number }[];
  agents: { total: number; types: { name: string; count: number }[] };
  langs: Slice[];
  extras: { gitCommits: number; gitPushes: number; webSearches: number; webFetches: number; linesWritten: number };
  clock: { prompts: number[]; minutes: number[]; peak: number | null; label: string; nightShare: number; earlyShare: number; weekdays: number[]; busiestWeekday: number | null } | null;
  receipts: {
    please: number; thanks: number; sorry: number; swears: number; pushback: number; wow: number; allCaps: number; questions: number;
    interrupts: number; absolutelyRight: number; limitHits: number;
    longest: { words: number; date: string; text: string } | null;
    shortest: { date: string; text: string } | null;
    mostRepeated: { text: string; count: number } | null;
  } | null;
  tokens: {
    total: number; output: number; from: string;
    byMonth: { month: number; total: number; output: number; source: "usage" | "transcripts" }[]; // "usage": a month with days before the first transcript, filled from usage.db (includes automation)
    cost: { usd: number; estimate: true; source: string; from: string; byModel: { id: string; name: string; usd: number }[]; unpriced: string[] } | null;
  } | null;
  personality: { archetype: Archetype; axes: Axes; inputs: { prompts: number; nightShare: number; editShare: number; delegations: number; sessionMedianMin: number } } | null;
  // The only block the share card reads: no prompt text, no project names.
  share: {
    prompts: number; hours: number; days: number; streak: number; tokens: number; topModel: string | null; archetype: string | null; tagline: string | null;
    peakHour: number | null; clockLabel: string | null; clock: number[]; subagents: number; sessions: number; costUsd: number | null; since: string | null;
  };
}
// #endregion

// tools Claude uses to run itself, not work a person would recognise
const PLUMBING_TOOLS = ["StructuredOutput", "ToolSearch", "TaskStop", "SendMessage", "TaskOutput", "ExitPlanMode", "EnterPlanMode"];

export function modelName(id: string): string {
  const m = id.replace(/-\d{8}$/, "").match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?$/);
  if (!m) return id.replace(/^claude-/, "");
  return m[1][0].toUpperCase() + m[1].slice(1) + " " + m[2] + (m[3] ? "." + m[3] : "");
}

const top = (o: Record<string, number>, n: number): { name: string; count: number }[] =>
  Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
const slices = (o: Record<string, number>, n: number): Slice[] => {
  const tot = Object.values(o).reduce((a, b) => a + b, 0);
  return top(o, n).map((x) => ({ name: x.name, value: x.count, share: tot ? x.count / tot : 0 }));
};
const addTo = (a: Record<string, number>, b: Record<string, number>) => { for (const [k, v] of Object.entries(b)) a[k] = (a[k] || 0) + v; };
const isoDay = (ms: number, tz: Tz) => tz.dayKey(ms);

export function buildWrapped(inp: BuildInput): WrappedData {
  const { tz, year } = inp;
  // Only human sessions (and their subagents) count anywhere: a session with no typed prompt, or one in a
  // historyHide cwd, was never marked human by the scanner and is dropped here with everything it did.
  const hid = new Set(inp.partials.filter((p) => p.human && !p.sub).map((p) => p.sid));
  const kept = inp.partials.filter((p) => (p.human && !p.sub) || (p.sub && p.parent && hid.has(p.parent)));
  const all = [...kept, ...inp.history];
  const humanSessions = all.filter((p) => p.human && !p.sub);
  const humanIds = new Set(humanSessions.map((p) => p.sid));
  // Tools, skills, languages and the like count what a person's own sessions did, plus the subagents
  // those sessions spawned. Scripts and agents that run unattended are left out of those.
  const mine = all.filter((p) => (p.human && !p.sub) || (p.sub && p.parent && humanIds.has(p.parent)));

  // #region prompts
  const rc: Receipts = emptyReceipts();
  let prompts = 0, words = 0, interrupts = 0, absolutelyRight = 0;
  const hours = new Array<number>(24).fill(0);
  const weekdays = new Array<number>(7).fill(0);
  const rep: Record<string, number> = {};
  let firstPrompt: FilePartial["firstPrompt"] = null;
  let firstSid = "";
  let longest: FilePartial["longest"] = null;
  let shortest: FilePartial["shortest"] = null;
  for (const p of humanSessions) {
    prompts += p.prompts; words += p.words;
    for (const k of Object.keys(rc) as (keyof Receipts)[]) rc[k] += p.receipts[k];
    for (let i = 0; i < 24; i++) hours[i] += p.hours[i];
    for (let i = 0; i < 7; i++) weekdays[i] += p.weekdays[i];
    addTo(rep, p.rep);
    if (p.firstPrompt && (!firstPrompt || p.firstPrompt.ts < firstPrompt.ts)) { firstPrompt = p.firstPrompt; firstSid = p.sid; }
    if (p.longest && (!longest || p.longest.words > longest.words)) longest = p.longest;
    if (p.shortest && (!shortest || p.shortest.chars < shortest.chars || (p.shortest.chars === shortest.chars && p.shortest.ts < shortest.ts))) shortest = p.shortest;
  }
  for (const p of mine) { interrupts += p.interrupts; absolutelyRight += p.absolutelyRight; }
  // Interrupts also happen in sessions with no typed prompt in the year only if automation: ignored.
  // #endregion

  // #region limits
  const hits = humanSessions.flatMap((p) => p.limits).sort((a, b) => a.ts - b.ts);
  const limitsBlock: WrappedData["limits"] = (() => {
    if (!hits.length) return null;
    const byKind = { session: 0, weekly: 0, model: 0, spend: 0 };
    const perDay: Record<string, number> = {};
    let mid = 0;
    let late = hits[0];
    const nightOrder = (ts: number) => { const h = tz.parts(ts).h; return h < 6 ? h + 24 : h; };
    for (const h of hits) {
      byKind[h.kind]++;
      if (h.mid) mid++;
      const dk = isoDay(h.ts, tz);
      perDay[dk] = (perDay[dk] || 0) + 1;
      if (nightOrder(h.ts) * 60 + tz.parts(h.ts).min >= nightOrder(late.ts) * 60 + tz.parts(late.ts).min) late = h;
    }
    const worst = Object.entries(perDay).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))[0];
    const lp = tz.parts(late.ts);
    const cut = [...hits].reverse().find((h) => h.mid && h.prompt && h.prompt.length >= 8) || null;
    return {
      total: hits.length, byKind, midTask: mid,
      worstDay: { date: worst[0], count: worst[1] },
      latest: { date: isoDay(late.ts, tz), time: String(lp.h).padStart(2, "0") + ":" + String(lp.min).padStart(2, "0") },
      resets: hits.map((h) => h.reset).filter((r): r is string => !!r).slice(-24),
      cutOff: cut ? { date: isoDay(cut.ts, tz), text: cut.prompt! } : null,
    };
  })();
  // #endregion

  // #region time
  const union = mergeIntervals(humanSessions.map((p) => p.iv));
  const activeMs = totalMs(union);
  const split = splitLocal(union, tz);
  const perDay: Record<string, { p: number; min: number; tokensOnly?: boolean }> = {};
  const dayAll: Record<string, { p: number; t: number; o: number; pj: Record<string, number> }> = {};
  for (const p of all) {
    for (const [k, d] of Object.entries(p.days)) {
      const a = (dayAll[k] ||= { p: 0, t: 0, o: 0, pj: {} });
      a.t += d.t; a.o += d.o || 0;
      if (p.human && !p.sub) a.p += d.p;
    }
  }
  for (const [k, a] of Object.entries(dayAll)) if (a.p > 0) perDay[k] = { p: a.p, min: Math.round(split.perDay[k] || 0) };
  // usage.db also counts tokens of automation running under the owner, so a token day is a day the person showed up
  // only before the first day any prompt source (transcripts, history.jsonl) covers. From that day on, active days
  // come from prompts alone. Prompts and hours are never derived from usage.db.
  let usageFirst = "";
  const promptFrom = [kept, inp.history].flatMap((l) => l.map((p) => p.first)).filter(Boolean).reduce((m, t) => (!m || t < m ? t : m), 0);
  const promptFromDay = promptFrom ? isoDay(promptFrom, tz) : "";
  if (inp.usage) {
    for (const r of inp.usage.hourly) {
      if (!(r.total > 0)) continue;
      const k = tz.dayKey(Date.parse(r.hour.slice(0, 13) + ":00:00Z"));
      if (!k.startsWith(`${year}-`) || (promptFromDay && k >= promptFromDay)) continue;
      if (!usageFirst || k < usageFirst) usageFirst = k;
      if (!perDay[k]) perDay[k] = { p: 0, min: Math.round(split.perDay[k] || 0), tokensOnly: true };
    }
  }
  const activeKeys = Object.keys(perDay);
  const perMonth = Array.from({ length: 12 }, (_, m) => ({ month: m, days: 0, hours: 0 }));
  for (const k of activeKeys) perMonth[parseInt(k.slice(5, 7), 10) - 1].days++;
  for (const [k, mins] of Object.entries(split.perDay)) perMonth[parseInt(k.slice(5, 7), 10) - 1].hours += mins / 60;
  const bestMonth = activeKeys.length ? perMonth.reduce((b, m) => (m.hours > b.hours ? m : b)).month : null;
  // #endregion

  // #region sessions, projects, genres
  const sessionRows = humanSessions.map((p) => ({ p, min: totalMs(p.iv) / 60000 }));
  const longestSess = sessionRows.reduce<{ p: FilePartial; min: number } | null>((b, r) => (!b || r.min > b.min ? r : b), null);
  const genreCount: Record<string, number> = {};
  for (const r of sessionRows) if (r.p.category && r.p.category !== "Everything else") genreCount[r.p.category] = (genreCount[r.p.category] || 0) + 1;

  // A project per turn. Each human session's typed prompts are its turns; the tool-call paths of the session and of its
  // subagents (matched by time) decide the project of each turn. history.jsonl sessions have no tool calls: their folder decides.
  const rootOf = inp.rootOf ?? (() => null);
  const subsOf = new Map<string, FilePartial[]>();
  for (const p of kept) if (p.sub && p.parent) { const l = subsOf.get(p.parent) || []; l.push(p); subsOf.set(p.parent, l); }
  const projPrompts: Record<string, number> = {}, projRawMs: Record<string, number> = {};
  let outPrompts = 0, outRawMs = 0;
  const turnProj = new Map<string, string | null>(); // "sid:ts" -> project, for the first prompt
  const sessionProj = new Map<string, string | null>(); // sid -> the project with most of its prompts
  for (const p of humanSessions) {
    const pts = p.pts;
    if (!pts.length) continue;
    const events: TouchEvent[] = [];
    for (const f of [p, ...(subsOf.get(p.sid) || [])]) {
      for (let k = 0; k + 2 < f.touch.length; k += 3) events.push({ ts: f.touch[k] * 1000, dir: f.dirs[f.touch[k + 1]], w: f.touch[k + 2] });
    }
    const cwdProject = p.cwd ? rootOf(p.cwd) : null;
    const proj = turnProjects(pts, events, rootOf, cwdProject);
    const ms = turnMs(p.iv, pts);
    const own: Record<string, number> = {};
    for (let t = 0; t < pts.length; t++) {
      const name = proj[t];
      turnProj.set(`${p.sid}:${pts[t]}`, name);
      if (name) {
        projPrompts[name] = (projPrompts[name] || 0) + 1; projRawMs[name] = (projRawMs[name] || 0) + ms[t]; own[name] = (own[name] || 0) + 1;
        const dk = isoDay(pts[t], tz);
        if (dayAll[dk]) dayAll[dk].pj[name] = (dayAll[dk].pj[name] || 0) + 1;
      } else { outPrompts++; outRawMs += ms[t]; }
    }
    sessionProj.set(p.sid, Object.entries(own).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null);
  }
  // hours: the turns' own active time, scaled so that sessions running side by side add up to the union total
  const rawTotal = Object.values(projRawMs).reduce((a, b) => a + b, 0) + outRawMs;
  const scale = rawTotal ? activeMs / rawTotal : 0;
  const hoursOf = (ms: number) => (ms * scale) / 3_600_000;
  const projAll = Object.entries(projPrompts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name, n]) => ({ name, prompts: n, hours: hoursOf(projRawMs[name] || 0) }));
  const projects = projAll.slice(0, 10);
  const rest = projAll.slice(10);
  const projectsMore = { count: rest.length, prompts: rest.reduce((a, r) => a + r.prompts, 0), hours: rest.reduce((a, r) => a + r.hours, 0) };
  const projectsOutside = { prompts: outPrompts, hours: hoursOf(outRawMs) };
  // #endregion

  // #region tool tallies
  const tools: Record<string, number> = {}, skills: Record<string, number> = {}, slash: Record<string, number> = {}, mcp: Record<string, number> = {}, agents: Record<string, number> = {}, langs: Record<string, number> = {};
  const extras = { gitCommits: 0, gitPushes: 0, webSearches: 0, webFetches: 0, linesWritten: 0 };
  for (const p of mine) {
    addTo(tools, p.tools); addTo(skills, p.skills); addTo(slash, p.slash); addTo(mcp, p.mcp); addTo(agents, p.agents); addTo(langs, p.langs);
    extras.gitCommits += p.gitCommits; extras.gitPushes += p.gitPushes; extras.webSearches += p.webSearches; extras.webFetches += p.webFetches; extras.linesWritten += p.linesWritten;
  }
  for (const k of PLUMBING_TOOLS) delete tools[k];
  const toolTotal = Object.values(tools).reduce((a, b) => a + b, 0);
  const editCalls = (tools.Edit || 0) + (tools.Write || 0) + (tools.MultiEdit || 0) + (tools.NotebookEdit || 0);
  const agentTotal = Object.values(agents).reduce((a, b) => a + b, 0);
  const skillTotal = Object.values(skills).reduce((a, b) => a + b, 0);
  // #endregion

  // #region clock
  const nightShare = prompts ? [22, 23, 0, 1, 2, 3, 4].reduce((s, h) => s + hours[h], 0) / prompts : 0;
  const earlyShare = prompts ? [5, 6, 7, 8].reduce((s, h) => s + hours[h], 0) / prompts : 0;
  const peak = prompts ? hours.indexOf(Math.max(...hours)) : null;
  const clockLabel = nightShare >= 0.25 ? "Night owl" : earlyShare >= 0.25 ? "Early bird" : peak !== null && peak >= 9 && peak < 17 ? "Nine to fiver" : peak !== null && peak >= 17 && peak < 22 ? "Evening regular" : "Daylight regular";
  const busiestWeekday = prompts ? weekdays.indexOf(Math.max(...weekdays)) : null;
  // #endregion

  // #region tokens and cost
  // usage.db counts the tokens of automation too (email agent, wiki jobs) and cannot tell them apart. Tokens come
  // from the transcripts of human sessions (and their subagents) from the first transcript day on; usage.db fills in
  // only the days before that, and a month holding such a day is marked source "usage". Cost and the model split need
  // per-model data, which only the transcripts have.
  let tokens: WrappedData["tokens"] = null;
  let modelsBlock: WrappedData["models"] = null;
  const tFirstMs = kept.reduce((m, p) => (p.first && (!m || p.first < m) ? p.first : m), 0);
  const tFirstDay = tFirstMs ? isoDay(tFirstMs, tz) : "";
  {
    const byMonth = Array.from({ length: 12 }, (_, m) => ({ month: m, total: 0, output: 0, source: "transcripts" as "usage" | "transcripts" }));
    let total = 0, output = 0, from = "";
    for (const p of kept) {
      for (const [k, d] of Object.entries(p.days)) { byMonth[parseInt(k.slice(5, 7), 10) - 1].total += d.t; total += d.t; }
      for (const m of Object.values(p.models)) { byMonth[tz.parts(p.last || p.first).m].output += m.output; output += m.output; }
    }
    if (total > 0) from = tFirstDay;
    if (inp.usage) {
      for (const r of inp.usage.hourly) {
        if (!(r.total > 0)) continue;
        const ms = Date.parse(r.hour.slice(0, 13) + ":00:00Z");
        const k = tz.dayKey(ms);
        if (!k.startsWith(`${year}-`) || (tFirstDay && k >= tFirstDay)) continue;
        const m = byMonth[tz.parts(ms).m];
        m.total += r.total; m.output += r.output; total += r.total; output += r.output; m.source = "usage";
        if (!from || k < from) from = k;
      }
    }
    // per-model tallies, from the transcripts
    const per: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number; msgs: number }> = {};
    for (const p of kept) {
      for (const [id, m] of Object.entries(p.models)) {
        const a = (per[id] ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, msgs: 0 });
        a.input += m.input; a.output += m.output; a.cacheRead += m.cacheRead; a.cacheWrite += m.cacheWrite; a.msgs += m.msgs;
      }
    }
    delete per["<synthetic>"];
    let cost: NonNullable<WrappedData["tokens"]>["cost"] = null;
    if (tFirstDay && Object.keys(per).length) {
      const byModel: { id: string; name: string; usd: number }[] = [];
      const unpriced: string[] = [];
      let usd = 0;
      for (const [id, t] of Object.entries(per)) {
        const c = costOf(id, t);
        if (c === null) unpriced.push(id); else { usd += c; byModel.push({ id, name: modelName(id), usd: c }); }
      }
      byModel.sort((a, b) => b.usd - a.usd);
      if (byModel.length) cost = { usd, estimate: true, source: PRICE_SOURCE, from: tFirstDay, byModel, unpriced };
    }
    if (total > 0) tokens = { total, output, from, byMonth, cost };
    // The model ranking is about the model the person chose to talk to: main sessions only. Subagents (which default to
    // Sonnet) get one extra line when they produced over 10% of all output.
    const tally = (subs: boolean) => {
      const o: Record<string, { output: number; msgs: number }> = {};
      for (const p of kept) {
        if (p.sub !== subs) continue;
        for (const [id, m] of Object.entries(p.models)) { if (id === "<synthetic>") continue; const a = (o[id] ||= { output: 0, msgs: 0 }); a.output += m.output; a.msgs += m.msgs; }
      }
      return o;
    };
    const mainT = tally(false), subT = tally(true);
    const mainOut = Object.values(mainT).reduce((a, t) => a + t.output, 0);
    const subOut = Object.values(subT).reduce((a, t) => a + t.output, 0);
    const mainMsgs = Object.values(mainT).reduce((a, t) => a + t.msgs, 0);
    if (mainOut) {
      const topSub = Object.entries(subT).sort((a, b) => b[1].output - a[1].output)[0];
      modelsBlock = {
        basis: "output tokens", from: tFirstDay,
        list: Object.entries(mainT).sort((a, b) => b[1].output - a[1].output).slice(0, 6).map(([id, t]) => ({ id, name: modelName(id), value: t.output, share: t.output / mainOut })),
        subagents: subOut > 0.1 * (mainOut + subOut) && topSub ? { share: subOut / (mainOut + subOut), id: topSub[0], name: modelName(topSub[0]) } : null,
      };
    } else if (mainMsgs) {
      modelsBlock = {
        basis: "messages", from: tFirstDay,
        list: Object.entries(mainT).sort((a, b) => b[1].msgs - a[1].msgs).slice(0, 6).map(([id, t]) => ({ id, name: modelName(id), value: t.msgs, share: t.msgs / mainMsgs })),
        subagents: null,
      };
    }
  }
  // #endregion

  // #region biggest day, coverage
  // Ranked by output tokens. Only transcript days can win: usage.db days include automation and have no per-session split.
  const dayRows = Object.entries(dayAll).filter(([, a]) => a.o > 0 && a.p > 0).sort((a, b) => b[1].o - a[1].o || b[1].p - a[1].p);
  const bd = dayRows[0];
  const biggestDay = bd ? {
    date: bd[0], outputTokens: bd[1].o, tokens: bd[1].t, prompts: bd[1].p, minutes: Math.round(split.perDay[bd[0]] || 0),
    project: Object.entries(bd[1].pj).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null,
  } : null;
  const tFirst = tFirstMs;
  const tLast = kept.reduce((m, p) => (p.last > m ? p.last : m), 0);
  const hFirst = inp.history.reduce((m, p) => (p.first && (!m || p.first < m) ? p.first : m), 0);
  const hLast = inp.history.reduce((m, p) => (p.last > m ? p.last : m), 0);
  const activeSince = [tFirst ? isoDay(tFirst, tz) : "", hFirst ? isoDay(hFirst, tz) : "", usageFirst].filter(Boolean).sort()[0] || "";
  // #endregion

  // #region personality
  const medMin = median(sessionRows.map((r) => r.min));
  const inputs = { prompts, nightShare, editShare: toolTotal ? editCalls / toolTotal : 0, delegations: agentTotal + skillTotal, sessionMedianMin: medMin };
  const axes = axesOf(inputs);
  const pers = prompts >= 20 ? { archetype: personality(axes), axes, inputs } : null;
  // #endregion

  const comparison = words / 90000 >= 0.5 ? { unit: "novels", per: 90000, n: words / 90000 } : words / 30000 >= 1 ? { unit: "Hamlets", per: 30000, n: words / 30000 } : { unit: "tweets", per: 40, n: words / 40 };
  const streak = longestStreak(activeKeys);
  const hoursWith = activeMs / 3_600_000;
  const costUsd = tokens?.cost?.usd ?? null;

  const thin = prompts < 20 || [
    activeKeys.length >= 3, !!modelsBlock && modelsBlock.list.length >= 2, projects.length >= 2, Object.keys(genreCount).length >= 2, toolTotal >= 3,
    !!tokens, !!limitsBlock, !!firstPrompt, agentTotal + skillTotal > 0,
  ].filter(Boolean).length < 5;

  return {
    v: WRAPPED_VERSION, user: inp.user, year, generatedAt: inp.now, tz: tz.name, scanMs: inp.scanMs,
    coverage: {
      transcripts: tFirst ? { from: isoDay(tFirst, tz), to: isoDay(tLast, tz), files: kept.length } : null,
      history: hFirst ? { from: isoDay(hFirst, tz), to: isoDay(hLast, tz), prompts: inp.historyCount } : null,
      usage: tokens && tokens.byMonth.some((m) => m.source === "usage") ? { from: tokens.from, to: tFirstDay } : null, // days before the first transcript only
    },
    prompts: prompts ? { count: prompts, words, avgWords: words / prompts, comparison } : null,
    thin,
    limits: limitsBlock,
    firstPrompt: firstPrompt ? { ts: firstPrompt.ts, date: isoDay(firstPrompt.ts, tz), text: firstPrompt.text, project: turnProj.get(`${firstSid}:${firstPrompt.ts}`) ?? null } : null,
    active: activeKeys.length ? {
      hours: hoursWith,
      definition: "Time between messages in a session, each gap counted up to 10 minutes; overlapping sessions counted once.",
      days: activeKeys.length, perDay, since: activeSince, perMonth, streak, bestMonth,
    } : null,
    sessions: humanSessions.length ? {
      count: humanSessions.length, medianMin: medMin,
      longest: longestSess ? { project: sessionProj.get(longestSess.p.sid) ?? null, date: isoDay(longestSess.p.first, tz), activeMin: Math.round(longestSess.min), prompts: longestSess.p.prompts } : null,
    } : null,
    biggestDay, models: modelsBlock, projects, projectsMore, projectsOutside, genres: slices(genreCount, 6),
    skills: top(skills, 8), slash: top(slash, 6), tools: top(tools, 8), mcp: top(mcp, 6),
    agents: { total: agentTotal, types: top(agents, 5) }, langs: slices(langs, 6), extras,
    clock: prompts ? { prompts: hours, minutes: split.perHour.map((m) => m / 60), peak, label: clockLabel, nightShare, earlyShare, weekdays, busiestWeekday } : null,
    receipts: prompts ? {
      please: rc.please, thanks: rc.thanks, sorry: rc.sorry, swears: rc.swears, pushback: rc.pushback, wow: rc.wow, allCaps: rc.allCaps, questions: rc.questions,
      interrupts, absolutelyRight, limitHits: hits.length,
      longest: longest ? { words: longest.words, date: isoDay(longest.ts, tz), text: longest.text } : null,
      shortest: shortest ? { date: isoDay(shortest.ts, tz), text: shortest.text } : null,
      mostRepeated: (() => {
        const e = Object.entries(rep).filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1])[0];
        return e ? { text: e[0], count: e[1] } : null;
      })(),
    } : null,
    tokens, personality: pers,
    share: {
      prompts, hours: hoursWith, days: activeKeys.length, streak: streak.length, tokens: tokens?.total ?? 0,
      topModel: modelsBlock?.list[0]?.name ?? null, archetype: pers?.archetype.name ?? null, tagline: pers?.archetype.tagline ?? null,
      peakHour: peak, clockLabel: prompts ? clockLabel : null, clock: hours, subagents: agentTotal, sessions: humanSessions.length, costUsd,
      since: [tFirst, hFirst].filter(Boolean).sort((a, b) => a - b)[0] ? isoDay([tFirst, hFirst].filter(Boolean).sort((a, b) => a - b)[0], tz) : null,
    },
  };
}
