// What a chat can know about its own use, and the triggers it sets for itself: the my_usage, set_trigger
// and cancel_trigger tools of the `chats` server (chats.ts), the same on every provider and in a guest.
// Tokens come from the chat's transcripts (chat-ledger.ts), its share of a limit from those tokens
// (limit-rate.ts, a provider's plans.share), a plan's totals from readings the app already has. Checking
// a trigger costs no model tokens. Triggers live in a file beside the other claude-app-* state, so they
// outlast a restart of the server and a new guest container.
import { memoryLine } from "./memory";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type { Conversation, SubscriptionUsage } from "./app-runner.ts";
import { chatReplies } from "./chat-ledger.ts";
import { claudeQuota, readClaudeRate, type Win } from "./limit-rate.ts";
import { CLAUDE, mirrorDirOf, planHome, planName, planOfRecord, readMirror, readPlan, usablePlan, usableProviderPlan, plansOf } from "./plan.ts";
import { planLimits } from "./provider-ration.ts";
import { providerById, providerForSession, providerList, sharedPlan } from "./plugins.ts";

// #region types and host
export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Usage = Record<string, Tokens>; // "<provider>\t<plan>\t<model>"
export const KINDS = ["tokens", "week", "five_hour", "plan_week", "plan_five_hour", "minutes", "clock"] as const;
export type Kind = (typeof KINDS)[number];
export const SINCE = ["turn", "chat", "now"] as const;
export type Trigger = {
  id: string; chat: string; kind: Kind; label: string; setAt: number; note?: string;
  value?: number; base?: Usage; provider?: string; plan?: string; // the measured kinds
  at?: number;   // the clock kinds
  due?: string;  // reached: the text to deliver, kept until the chat has it
  dueAt?: number;
};
export interface UsageHost {
  file: string;
  transcript: (id: string) => string | null;
  chat: (id: string) => Conversation | undefined;
  planUsage: (id: string) => SubscriptionUsage | null; // a connected Claude plan's last reading; never asks for a new one
  tell: (id: string, text: string) => Promise<string | null>; // a turn for an idle or closed chat; null: given, "gone": no such chat, else why not
}
let host: UsageHost | null = null;
let state: { triggers: Trigger[]; parents: Record<string, string> } = { triggers: [], parents: {} };
const PARENTS = 3000, PER_CHAT = 20, TICK_MS = 5_000, MEASURE_MS = 10_000, RETRY_MS = 60_000, GIVE_UP_MS = 7 * 86_400_000;
const WEEK_MS = 7 * 86_400_000, FIVE_MS = 5 * 3600_000;

function save(): void {
  if (!host) return;
  try {
    mkdirSync(dirname(host.file), { recursive: true });
    writeFileSync(`${host.file}.tmp`, JSON.stringify(state));
    renameSync(`${host.file}.tmp`, host.file);
  } catch (e) { console.error("[trigger] state not saved:", (e as Error).message); }
}
let timer: ReturnType<typeof setInterval> | undefined;
export function startSelfUsage(h: UsageHost): void {
  host = h; state = { triggers: [], parents: {} };
  if (existsSync(h.file)) {
    try { const s = JSON.parse(readFileSync(h.file, "utf8")) as Partial<typeof state>; state = { triggers: s.triggers ?? [], parents: s.parents ?? {} }; }
    catch (e) { console.error("[trigger] state not read:", (e as Error).message); }
  }
  if (state.triggers.length) console.log(`[trigger] ${state.triggers.length} armed`);
  clearInterval(timer);
  timer = setInterval(() => void checkTriggers().catch((e) => console.error("[trigger] check failed:", e)), TICK_MS);
  timer.unref?.();
}
export function stopSelfUsage(): void { clearInterval(timer); host = null; }

// A chat started by another chat counts for the one that started it.
export function noteStarted(parent: string, child: string): void {
  if (parent === child) return;
  state.parents[child] = parent;
  const ids = Object.keys(state.parents);
  for (const id of ids.slice(0, Math.max(0, ids.length - PARENTS))) delete state.parents[id];
  save();
}
export function parentOf(id: string): string | null { return state.parents[id] ?? null; }
// An edited message forks the chat under a new id: its triggers and started chats go along.
export function chatRenamed(from: string, to: string): void {
  let changed = false;
  for (const t of state.triggers) if (t.chat === from) { t.chat = to; changed = true; }
  for (const [c, p] of Object.entries(state.parents)) if (p === from) { state.parents[c] = to; changed = true; }
  if (state.parents[from] && !state.parents[to]) { state.parents[to] = state.parents[from]; changed = true; }
  if (changed) save();
}
export function family(id: string): string[] {
  const out = [id];
  for (let i = 0; i < out.length; i++) for (const [c, p] of Object.entries(state.parents)) if (p === out[i] && !out.includes(c)) out.push(c);
  return out;
}
// #endregion

// #region measuring
const zero = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;
function add(u: Usage, key: string, t: Tokens): void { const a = (u[key] ??= zero()); for (const k of KEYS) a[k] += t[k]; }
function minus(u: Usage, base: Usage | undefined): Usage {
  const out: Usage = {};
  for (const [k, t] of Object.entries(u)) { const b = base?.[k] ?? zero(); out[k] = { input: Math.max(0, t.input - b.input), output: Math.max(0, t.output - b.output), cacheRead: Math.max(0, t.cacheRead - b.cacheRead), cacheWrite: Math.max(0, t.cacheWrite - b.cacheWrite) }; }
  return out;
}
const sum = (u: Usage, only: (provider: string, plan: string) => boolean = () => true): Tokens => {
  const t = zero();
  for (const [k, v] of Object.entries(u)) { const [provider, plan] = k.split("\t"); if (only(provider, plan)) for (const x of KEYS) t[x] += v[x]; }
  return t;
};
// Tokens the model had not read before, and those it wrote. A re-read of the cached conversation is apart:
// it repeats with every step and costs a fraction.
export const used = (t: Tokens): number => t.input + t.cacheWrite + t.output;

const providerOf = (id: string): string => host?.chat(id)?.providerId() ?? providerForSession(id)?.spec.id ?? CLAUDE;
type Measured = { startedAt: number | null; between: (fromMs: number, toMs?: number, ids?: string[]) => Usage; ids: string[] };
async function measure(chat: string): Promise<Measured> {
  const ids = family(chat), mirrorDir = mirrorDirOf(), mirror = mirrorDir ? readMirror(mirrorDir) : null;
  const rows: { id: string; key: string; ts: number; t: Tokens }[] = [];
  let startedAt: number | null = host?.chat(chat)?.startedAt ?? null;
  for (const id of ids) {
    const path = host?.transcript(id), provider = providerOf(id);
    if (path) {
      const r = await chatReplies(path);
      if (id === chat && r.startedAt !== null) startedAt = Math.min(r.startedAt, startedAt ?? Infinity);
      for (const x of r.replies) rows.push({ id, key: `${provider}\t${mirror ? planOfRecord(mirror, id, x.ts) : "shared"}\t${x.model}`, ts: x.ts, t: x });
    }
    // after the transcript was read: a turn that ends in between is missed for a moment, never counted twice
    const c = host?.chat(id);
    for (const x of c?.liveUsage ?? []) rows.push({ id, key: `${provider}\t${c!.plan}\t${x.model}`, ts: Date.now(), t: x.tokens });
  }
  return { startedAt, ids, between: (from, to = Infinity, only = ids) => { const u: Usage = {}; for (const r of rows) if (r.ts >= from && r.ts < to && only.includes(r.id)) add(u, r.key, r.t); return u; } };
}

type Share = { week: number | null; fiveHour: number | null; margin: number; partial: boolean };
// The points of a plan's limits these tokens took. null: nothing of it can be measured.
function shareOf(u: Usage, provider: string, plan: string): Share | null {
  let week = 0, five: number | null = 0, margin = 1, known = 0, missing = 0;
  for (const [k, t] of Object.entries(u)) {
    const [pr, pl, model] = k.split("\t");
    if (pr !== provider || pl !== plan) continue;
    const q = pr === CLAUDE ? (pl === "shared" ? claudeQuota(model, t) : null) : providerById(pr)?.spec.plans?.share?.(pl, model, t) ?? null;
    if (!q || q.week === null) { if (used(t) + t.cacheRead) missing++; continue; }
    known++; week += q.week; margin = Math.max(margin, q.margin);
    five = five === null || q.fiveHour === null ? null : five + q.fiveHour;
  }
  if (!known) return missing ? null : canShare(provider, plan) ? { week: 0, fiveHour: 0, margin, partial: false } : null;
  return { week, fiveHour: five, margin, partial: missing > 0 };
}
const canShare = (provider: string, plan: string): boolean =>
  provider === CLAUDE ? plan === "shared" && !!readClaudeRate()?.usdPerPct.week : !!providerById(provider)?.spec.plans?.share?.(plan, host ? defaultModel(provider) : "", { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 });
// Any id the provider owns, only to ask whether a plan is measured at all.
const defaultModel = (provider: string): string => providerById(provider)?.spec.setupModel?.id ?? "";

type Limits = { week: Win | null; fiveHour: Win | null; at: number };
async function limitsOf(provider: string, plan: string, model = ""): Promise<Limits | null> {
  if (provider === CLAUDE) {
    if (plan === "shared") { const r = readClaudeRate(); return r && (r.week || r.fiveHour) ? { week: r.week, fiveHour: r.fiveHour, at: Date.parse(r.readAt ?? r.computedAt) } : null; }
    const u = host?.planUsage(plan);
    return u?.available ? { week: u.sevenDay, fiveHour: u.fiveHour, at: u.fetchedAt } : null;
  }
  const p = providerById(provider), r = p ? await planLimits(p, plan, planHome(plan), model) : null;
  return r ? { week: r.limits.sevenDay ?? null, fiveHour: r.limits.fiveHour ?? null, at: r.at } : null;
}
// The plan a chat spends on: its own, or for another provider the person's selected one.
function planFor(c: Conversation, provider: string): string | null {
  if (provider === c.providerId()) return c.plan;
  if (provider === CLAUDE) return usablePlan(readPlan());
  const p = providerById(provider);
  if (!p) return null;
  const shared = sharedPlan(p);
  return shared || plansOf(provider).length ? usableProviderPlan(readPlan(homedir(), provider), provider, shared) : null;
}
const labelOf = (provider: string): string => (provider === CLAUDE ? "Claude" : providerById(provider)?.spec.label ?? provider);
const planLabel = (plan: string): string => (plan === "shared" ? "Shared" : planName(plan) ?? "Plan");
// #endregion

// #region time
const zoneOf = (c?: Conversation): string => c?.timeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
const partsIn = (ms: number, timeZone: string) => Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
function clock(ms: number, tz: string, now = Date.now()): string {
  const p = partsIn(ms, tz), hm = `${p.hour}:${p.minute}`, q = partsIn(now, tz);
  return p.day === q.day && p.month === q.month ? hm : `${p.weekday} ${p.day} ${p.month} ${hm}`;
}
export function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000)), s = Math.max(0, Math.round(ms / 1000));
  if (s < 600) return [s >= 60 ? `${Math.floor(s / 60)} min` : "", s % 60 || s < 60 ? `${s % 60} s` : ""].filter(Boolean).join(" ");
  return m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`;
}
// "HH:MM" (its next occurrence in the zone) or an ISO time with an offset. null: not a time ahead.
export function clockTime(v: string, tz: string, now = Date.now()): number | null {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v.trim());
  if (!m) { const t = /T.*(?:Z|[+-]\d\d:?\d\d)$/.test(v.trim()) ? Date.parse(v) : NaN; return t > now ? t : null; }
  const from = Math.floor(now / 60_000) * 60_000 + 60_000, p = partsIn(from, tz);
  const ahead = (Number(m[1]) * 60 + Number(m[2]) - Number(p.hour) * 60 - Number(p.minute) + 1440) % 1440;
  // a clock change on the way moves it by an hour: look around the guess
  for (const off of [0, -60, 60]) { const t = from + (ahead + off) * 60_000, q = partsIn(t, tz); if (t > now && Number(q.hour) === Number(m[1]) && Number(q.minute) === Number(m[2])) return t; }
  return from + ahead * 60_000;
}
// #endregion

// #region text
const num = (v: number): string => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 10_000 ? `${Math.round(v / 1000)}k` : String(Math.round(v)));
const pts = (v: number): string => (v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2));
const tokenText = (t: Tokens): string => `${num(used(t))} (${num(t.input + t.cacheWrite)} new input, ${num(t.output)} output) + ${num(t.cacheRead)} cached re-reads`;
const about = (v: number, margin: number): string => (v < 0.005 ? "under 0.01%" : `about ${pts(v)}% (${pts(v / margin)} to ${pts(v * margin)})`);
const amount = (v: number, kind: Kind): string => (kind === "tokens" ? `${num(v)} tokens` : `${pts(v)}%`);
type Answer = { content: { type: "text"; text: string }[]; isError?: boolean };
const say = (text: string): Answer => ({ content: [{ type: "text", text }] });
const refuse = (text: string): Answer => ({ content: [{ type: "text", text }], isError: true });

function triggerLines(chat: string, tz: string): string[] {
  return state.triggers.filter((t) => t.chat === chat && !t.due).map((t) => `${t.id}: ${t.at ? `at ${clock(t.at, tz)}` : t.label}${t.note ? ` (${t.note})` : ""}`);
}
// For the message that wakes a chat after a restart: its other timers are gone, these are not.
export const armedNote = (chat: string): string => {
  const lines = triggerLines(chat, zoneOf(host?.chat(chat)));
  return lines.length ? `\nStill armed, do not set again: ${lines.join("; ")}` : "";
};
// #endregion

// #region the tools
export async function myUsage(c: Conversation): Promise<Answer> {
  if (!host) return refuse("Usage unavailable");
  const id = c.id, cur = () => host?.chat(id) ?? c;
  const b = c.turnBudget; // as the call came in
  const now = Date.now(), tz = zoneOf(c), m = await measure(id), live = cur(), turnAt = live.turnStartedAt ?? now, started = m.startedAt ?? live.startedAt;
  const all = m.between(0), turn = m.between(turnAt), out: string[] = [];
  out.push(`Time ${clock(now, tz)} ${tz}. Chat started ${clock(started, tz, now)}, ${span(now - started)} ago. This turn started ${clock(turnAt, tz, now)}, ${span(now - turnAt)} ago.`);
  out.push(`Tokens, subagents included: chat ${tokenText(sum(all))}; this turn ${tokenText(sum(turn))}.`);
  if (m.ids.length > 1) out.push(`Of that, ${m.ids.length - 1} chat(s) started from here: ${tokenText(sum(m.between(0, Infinity, m.ids.slice(1))))}.`);
  const next = live.usable(live.planChoice);
  out.push(`This chat runs on ${labelOf(live.providerId())} plan ${planLabel(live.plan)}${next !== live.plan ? ` (${planLabel(next)} from its next turn)` : ""}, model ${live.model ?? "not named"}${live.provider ? "" : `, effort ${live.effort ?? "auto"}`}.`);
  const seen = new Set(Object.keys(all).map((k) => k.split("\t").slice(0, 2).join("\t")));
  // every plan a chat here can run on, the ones this chat never used too
  for (const p of [CLAUDE, ...providerList().map((x) => x.spec.id)]) {
    const x = providerById(p);
    if (p !== CLAUDE && !x?.spec.plans?.limits) continue;
    for (const plan of [...(p === CLAUDE || sharedPlan(x!) ? ["shared"] : []), ...plansOf(p).map((q) => q.id)]) seen.add(`${p}\t${plan}`);
  }
  const own = `${live.providerId()}\t${live.plan}`;
  for (const key of [...seen].sort((a, b) => Number(b === own) - Number(a === own))) {
    const snap = cur();
    const [provider, plan] = key.split("\t"), l = await limitsOf(provider, plan, provider === snap.providerId() ? snap.model : ""), head = `${labelOf(provider)} (plan ${planLabel(plan)})`;
    const mine = Object.keys(all).some((k) => k.startsWith(`${key}\t`));
    if (!l) { if (mine || key === own || plan !== "shared") out.push(`${head}: limits not available.`); continue; }
    const parts: string[] = [];
    for (const [name, w, field, len] of [["week", l.week, "week", WEEK_MS], ["5 hours", l.fiveHour, "fiveHour", FIVE_MS]] as const) {
      if (!w || w.utilization === null) { parts.push(`${name}: no limit reported`); continue; }
      const reset = w.resetsAt ? Date.parse(w.resetsAt) : 0, from = reset ? reset - len : now - len;
      const s = mine ? shareOf(m.between(from), provider, plan) : null, t = mine ? shareOf(m.between(Math.max(from, turnAt)), provider, plan) : null;
      const share = !mine ? "" : s?.[field] == null ? ", this chat's share not measured on this plan" : `, this chat ${about(s[field]!, s.margin)}${t?.[field] != null ? `, this turn ${about(t[field]!, t.margin)}` : ""}${s.partial ? ", some models not measured" : ""}`;
      parts.push(`${name}: ${w.utilization}% used by all chats${share}${reset ? `, resets ${clock(reset, tz, now)}` : ""}`);
    }
    out.push(`${head}, read ${span(now - l.at)} ago. ${parts.join(". ")}.`);
  }
  if (b) out.push(`Setup chat: this turn is stopped after ${b.maxCalls} tool calls (${b.calls} used) or at ${clock(b.endsAt, tz, now)}, in ${span(b.endsAt - now)}.`);
  const memory = memoryLine(id);
  if (memory) out.push(memory);
  const armed = triggerLines(id, tz);
  out.push(armed.length ? `Triggers: ${armed.join("; ")}.` : "Triggers: none.");
  return say(out.join("\n"));
}

export type TriggerArgs = { when: Kind; value: number | string; since?: (typeof SINCE)[number]; provider?: string; note?: string };
export async function setTrigger(c: Conversation, a: TriggerArgs): Promise<Answer> {
  if (!host) return refuse("Triggers unavailable");
  const chatId = c.id, cur = () => host?.chat(chatId) ?? c;
  if (state.triggers.filter((t) => t.chat === chatId).length >= PER_CHAT) return refuse(`${PER_CHAT} triggers already set`);
  const now = Date.now(), tz = zoneOf(c), since = a.since ?? "turn", kind = a.when;
  const ids = state.triggers.map((t) => Number(t.id.slice(1)) || 0), id = `t${Math.max(0, ...ids) + 1}`;
  const t: Trigger = { id, chat: chatId, kind, label: "", setAt: now, ...(a.note?.trim() ? { note: a.note.trim().slice(0, 500) } : {}) };
  const keep = (text: string): Answer => { state.triggers.push(t); save(); return say(text); };
  if (kind === "clock") {
    const at = clockTime(String(a.value), tz, now);
    if (!at) return refuse(`Not a time ahead: ${a.value}. Use HH:MM or an ISO time with its offset`);
    Object.assign(t, { at, label: `clock ${clock(at, tz, now)}` });
    return keep(`${id} set for ${clock(at, tz, now)} ${tz}, in ${span(at - now)}.`);
  }
  const value = Number(a.value);
  if (!(value > 0)) return refuse(`Not a positive number: ${a.value}`);
  const m = await measure(chatId), live = cur(), turnAt = live.turnStartedAt ?? now, started = m.startedAt ?? live.startedAt;
  const from = since === "chat" ? started : since === "turn" ? turnAt : now, word = since === "chat" ? "the chat started" : since === "turn" ? "this turn started" : "it was set";
  if (kind === "minutes") {
    const at = from + value * 60_000;
    if (at <= now) return refuse(`Already passed: ${span(now - from)} since ${word}`);
    Object.assign(t, { at, label: `${value} min since ${word}` });
    return keep(`${id} set for ${clock(at, tz, now)} ${tz}, in ${span(at - now)}.`);
  }
  const provider = (a.provider ?? live.providerId()).toLowerCase(), plan = planFor(live, provider);
  if (kind === "tokens") {
    Object.assign(t, { value, base: since === "now" ? m.between(0) : m.between(0, from), label: `${num(value)} tokens since ${word}` });
  } else {
    if (!plan) return refuse(`No plan for ${provider}`);
    if (value > 100) return refuse(`Not a percentage: ${a.value}`);
    const week = kind === "week" || kind === "plan_week", name = week ? "week" : "5 hours", total = kind.startsWith("plan_");
    const l = await limitsOf(provider, plan, provider === live.providerId() ? live.model : ""), w = week ? l?.week : l?.fiveHour;
    if (total && (!w || w.utilization === null)) return refuse(`${labelOf(provider)} reports no ${name} limit on plan ${planLabel(plan)}`);
    if (!total) {
      if (l && (!w || w.utilization === null)) return refuse(`${labelOf(provider)} reports no ${name} limit on plan ${planLabel(plan)}`);
      const s = shareOf({}, provider, plan) ;
      if (!s) return refuse(`A chat's share is not measured on ${labelOf(provider)} plan ${planLabel(plan)}. Use ${week ? "plan_week" : "plan_five_hour"}, the plan's total${w ? ` (now ${w.utilization}%)` : ""}`);
    }
    Object.assign(t, { value, provider, plan, label: total ? `${labelOf(provider)} ${name} limit at ${value}% in total` : `${value}% of the ${labelOf(provider)} ${name} limit used by this chat since ${word}`, ...(total ? {} : { base: since === "now" ? m.between(0) : m.between(0, from) }) });
  }
  const at = await reading(t, m);
  if (at === null) return refuse("Not measurable now");
  if (at >= value) return refuse(`Already reached: ${amount(at, kind)}`);
  return keep(`${id} set: ${t.label}. Now ${amount(at, kind)}.`);
}

export function cancelTrigger(c: Conversation, id: string): Answer {
  const i = state.triggers.findIndex((t) => t.chat === c.id && t.id === id.trim());
  if (i < 0) return refuse(`No trigger ${id}`);
  state.triggers.splice(i, 1); save();
  return say(`${id} cancelled.`);
}
// #endregion

// #region checking and delivery
// What a measured trigger stands at, or null when it cannot be read now.
async function reading(t: Trigger, m: Measured): Promise<number | null> {
  if (t.kind === "tokens") return used(sum(minus(m.between(0), t.base)));
  const week = t.kind === "week" || t.kind === "plan_week";
  if (t.kind.startsWith("plan_")) { const l = await limitsOf(t.provider!, t.plan!), w = week ? l?.week : l?.fiveHour; return w?.utilization ?? null; }
  const s = shareOf(minus(m.between(0), t.base), t.provider!, t.plan!);
  return (week ? s?.week : s?.fiveHour) ?? null;
}

let checking = false, measuredAt = 0;
const delivering = new Set<string>(), retryAt = new Map<string, number>();
export async function checkTriggers(now = Date.now(), force = false): Promise<void> {
  if (checking || !host || !state.triggers.length) return;
  checking = true;
  try {
    const usage = force || now - measuredAt >= MEASURE_MS, seen = new Map<string, Promise<Measured>>();
    if (usage) measuredAt = now;
    for (const t of [...state.triggers]) {
      if (t.due) continue;
      let at: string | null = null;
      try {
        if (t.at) { if (now >= t.at) at = clock(t.at, zoneOf(host.chat(t.chat)), now); }
        else if (usage) {
          // a chat with no process here uses nothing; the plan's total moves without it
          if (!t.kind.startsWith("plan_") && !force && !family(t.chat).some((id) => host!.chat(id) && !host!.chat(id)!.isClosed())) continue;
          const m = seen.get(t.chat) ?? measure(t.chat);
          seen.set(t.chat, m);
          const v = await reading(t, await m);
          if (v !== null && v >= t.value!) at = amount(v, t.kind);
        }
      } catch (e) { console.error(`[trigger] ${t.id} of ${t.chat} not read:`, (e as Error).message); }
      if (at === null || !state.triggers.includes(t)) continue; // cancelled while it was read
      t.due = `Trigger ${t.id} you set at ${clock(t.setAt, zoneOf(host.chat(t.chat)), now)}: ${t.label}. Now ${at}.${t.note ? ` Your note: ${t.note}` : ""}`;
      t.dueAt = now;
      save();
      console.log(`[trigger] ${t.id} of ${t.chat} reached: ${t.label}`);
    }
  } finally { checking = false; }
  for (const t of state.triggers) if (t.due && !delivering.has(t.chat) && now >= (retryAt.get(t.chat) ?? 0)) void deliver(t.chat);
}

// Every reached trigger of a chat in one message: into the running turn, else as a turn of its own.
async function deliver(chat: string): Promise<void> {
  delivering.add(chat);
  const due = state.triggers.filter((t) => t.chat === chat && t.due);
  try {
    const text = due.map((t) => t.due).join("\n"), c = host!.chat(chat);
    let ok = false;
    if (c?.midTurn) ok = await c.inject(text);
    if (!ok && host) {
      if (host.chat(chat)?.midTurn) return; // a new turn began: the next check puts it in there
      const why = await host.tell(chat, text);
      if (why) {
        const drop = why === "gone" || Date.now() - (due[0].dueAt ?? 0) > GIVE_UP_MS;
        console.error(`[trigger] ${chat}: ${why}${drop ? ", dropped" : ", retry in a minute"}`);
        if (!drop) { retryAt.set(chat, Date.now() + RETRY_MS); return; }
      }
    }
    retryAt.delete(chat);
    state.triggers = state.triggers.filter((t) => !due.includes(t));
    save();
  } catch (e) {
    console.error(`[trigger] ${chat} not delivered:`, (e as Error).message);
    retryAt.set(chat, Date.now() + RETRY_MS);
  } finally { delivering.delete(chat); }
}
// #endregion
