// The ration on a model provider's shared plan: the Claude one's weekly track (ration.ts) applied to
// the weekly window the provider reports. The owner's server samples it into
// <ration dir>/provider-<id>.json, the folder guests already mount read-only; every server reads it
// when a message is sent on the shared plan. Each sample is also kept in the usage database
// (provider_limit_samples, db.ts). Also the one cache of providers' plan limits.
import { accessSync, constants, existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { RATION_DIR, blockBudget, computeTrack, rationLine } from "./ration";
import { inGuest } from "./plan.ts";
import { openDb, type LimitSample } from "./db.ts";
import { providerList, providerModels, type LimitWindow, type LoadedProvider, type ProviderLimits } from "./plugins";

const SAMPLE_MS = 5 * 60_000, STALE_MS = 15 * 60_000, LIMITS_TTL = 60_000, FIRST_MS = 20_000;
// a test run never touches the box's ration folder
const dir = () => process.env.CT_RATION_DIR || (process.env.NODE_ENV === "test" ? join(RATION_DIR, "test-off") : RATION_DIR);
const fileOf = (provider: string) => join(dir(), `provider-${provider}.json`);
// Models of one group share their limits; a provider with a single limit has one group.
const groupOf = (p: LoadedProvider, model: string): string => p.spec.plans?.limitGroup?.(model) ?? "";

// #region limits cache
type Entry = { at: number; value?: ProviderLimits | null; running?: Promise<void> };
const cache = new Map<string, Entry>();
// The last answer of limits(), refreshed in the background when it is old. `value` undefined: none yet.
export function cachedLimits(p: LoadedProvider, plan: string, home: string | null, model: string): Entry {
  const key = `${p.spec.id}|${plan}|${groupOf(p, model)}`, e = cache.get(key) ?? { at: 0 };
  cache.set(key, e);
  const limits = p.spec.plans?.limits;
  if (limits && !e.running && Date.now() - e.at >= LIMITS_TTL) {
    e.running = Promise.resolve().then(() => limits(home, model || undefined))
      .then((v) => { e.value = v; })
      .catch((err) => { console.error(`[usage] ${p.spec.id} plan limits failed:`, (err as Error).message); e.value = null; })
      .finally(() => { e.at = Date.now(); e.running = undefined; });
  }
  return e;
}
// While a chat's turn runs its plan's limits move: they are read again as soon as the last reading is old,
// whether a page is open or not. The returned function ends that with one last reading, begun after the turn.
const CLOCK_MS = 10_000;
export function followLimits(p: LoadedProvider, plan: string, home: string | null, model: string): () => void {
  const clock = setInterval(() => cachedLimits(p, plan, home, model), CLOCK_MS);
  clock.unref?.();
  return () => {
    clearInterval(clock);
    const e = cachedLimits(p, plan, home, model);
    void (e.running ?? Promise.resolve()).then(() => { e.at = 0; cachedLimits(p, plan, home, model); });
  };
}
export function dropLimits(plan: string): void {
  for (const key of cache.keys()) if (key.split("|")[1] === plan) cache.delete(key);
}
// #endregion

type State = { computedAt: string; groups: Record<string, LimitWindow>; fiveHour?: Record<string, LimitWindow> }; // groups: the weekly window

// #region sample history
let sampleDb: string | undefined; // the server's usage database; unset: no history is kept
export function setProviderSampleDb(path: string | undefined): void { sampleDb = path; }
// A failure is logged and goes no further: the ration file does not depend on the history.
function keepSamples(rows: LimitSample[]): void {
  if (!sampleDb || !rows.length) return;
  try {
    const db = openDb(sampleDb);
    try {
      const add = db.query("INSERT OR REPLACE INTO provider_limit_samples (ts_utc, provider, plan, limit_group, limit_window, utilization, resets_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
      db.transaction(() => { for (const r of rows) add.run(r.ts_utc, r.provider, r.plan, r.limit_group, r.limit_window, r.utilization, r.resets_at); })();
    } finally { db.close(); }
  } catch (e) { console.error("[ration] provider sample history not written:", (e as Error).message); }
}
// #endregion

// One sample of every provider's shared plan. Only the box that owns the ration folder writes: in a
// guest it is mounted read-only.
export async function sampleProviderRation(now = Date.now()): Promise<void> {
  try { accessSync(dir(), constants.W_OK); } catch { return; }
  const known = providerList().some((p) => p.spec.plans?.limits) ? (await providerModels(undefined, 30_000)).models : [];
  for (const p of providerList()) {
    if (!p.spec.plans?.limits || !p.spec.plans.signedIn(null)) continue;
    // one model stands for each group
    const groups = new Map<string, string>([[groupOf(p, ""), ""]]);
    for (const m of known) if (m.provider === p.spec.id && !groups.has(groupOf(p, m.id))) groups.set(groupOf(p, m.id), m.id);
    const state: State = { computedAt: new Date(now).toISOString(), groups: {}, fiveHour: {} };
    const history: LimitSample[] = [];
    for (const [group, model] of groups) {
      const e = cachedLimits(p, "shared", null, model);
      await e.running;
      if (e.value?.sevenDay) state.groups[group] = e.value.sevenDay;
      if (e.value?.fiveHour) state.fiveHour![group] = e.value.fiveHour;
      for (const [limit_window, w] of [["weekly", e.value?.sevenDay], ["5h", e.value?.fiveHour]] as const) {
        if (w) history.push({ ts_utc: state.computedAt, provider: p.spec.id, plan: "shared", limit_group: group, limit_window, utilization: w.utilization, resets_at: w.resetsAt });
      }
    }
    keepSamples(history);
    // nothing read: the last file ages out, so a broken probe never locks anyone out
    if (!Object.keys(state.groups).length) continue;
    try {
      writeFileSync(`${fileOf(p.spec.id)}.tmp`, JSON.stringify(state) + "\n", { mode: 0o644 });
      renameSync(`${fileOf(p.spec.id)}.tmp`, fileOf(p.spec.id));
    } catch (e) { console.error(`[ration] ${p.spec.id} not written:`, (e as Error).message); }
  }
}

function readState(provider: string, now: number): State | null {
  if (!existsSync(fileOf(provider))) return null;
  try {
    const state = JSON.parse(readFileSync(fileOf(provider), "utf8")) as State;
    return now - Date.parse(state.computedAt) <= STALE_MS ? state : null;
  } catch (e) { console.error(`[ration] ${fileOf(provider)}:`, (e as Error).message); return null; }
}
// A plan's limit windows with the time they were read. The shared plan falls back to the state file: the
// only source in a guest, where the login is not.
export async function planLimits(p: LoadedProvider, plan: string, home: string | null, model: string, now = Date.now()): Promise<{ limits: ProviderLimits; at: number } | null> {
  if (plan !== "shared" || p.spec.plans?.signedIn(null)) {
    const e = cachedLimits(p, plan, home, model);
    if (e.value === undefined && e.running) await Promise.race([e.running, Bun.sleep(15_000)]);
    if (e.value) return { limits: e.value, at: e.at };
  }
  const s = plan === "shared" ? readState(p.spec.id, now) : null, group = groupOf(p, model);
  return s ? { limits: { sevenDay: s.groups[group] ?? null, fiveHour: s.fiveHour?.[group] ?? null }, at: Date.parse(s.computedAt) } : null;
}
// The track of one group's weekly window, or null when it has none to ration.
function trackOf(state: State, group: string, now: number) {
  const w = state.groups[group];
  if (!w || w.utilization === null || !w.resetsAt || Date.parse(w.resetsAt) <= now) return null;
  return { ...computeTrack({ util: w.utilization, resetAt: w.resetsAt }, 0, null, now), resetAt: w.resetsAt };
}

// #region owner bypass: one provider's ration off until the next block starts
const bypassFile = (provider: string) => join(dir(), `provider-${provider}-bypass.json`);
// Only the owner's server: never a guest container, and only where the ration folder is its own to write.
export function canBypass(): boolean {
  if (inGuest()) return false;
  try { accessSync(dir(), constants.W_OK); return true; } catch { return false; }
}
// The time the running bypass ends, or null.
export function bypassUntil(provider: string, now = Date.now()): string | null {
  if (!canBypass() || !existsSync(bypassFile(provider))) return null;
  try {
    const { until } = JSON.parse(readFileSync(bypassFile(provider), "utf8")) as { until?: string };
    return until && Date.parse(until) > now ? until : null;
  } catch (e) { console.error(`[ration] ${bypassFile(provider)}:`, (e as Error).message); return null; }
}
// Starts a bypass that ends when the next 6-hour block starts (or at the reset, if that is sooner), also
// when the line's `nextAt` is blocks later. `model` picks the group that refused; without one the
// earliest of the spent groups. Null: nothing is spent, nothing to bypass.
export function startBypass(provider: string, model: string | undefined, now = Date.now()): string | null {
  const running = bypassUntil(provider, now);
  if (running) return running;
  const p = providerList().find((x) => x.spec.id === provider), state = readState(provider, now);
  if (!p || !state || !canBypass()) return null;
  const ends = (model ? [groupOf(p, model)] : Object.keys(state.groups)).flatMap((group) => {
    const t = trackOf(state, group, now);
    if (!t?.spent) return [];
    return [Math.min(blockBudget(t.resetAt, now).blockEnd, Date.parse(t.resetAt))];
  });
  if (!ends.length) return null;
  const until = new Date(Math.min(...ends)).toISOString();
  writeFileSync(`${bypassFile(provider)}.tmp`, JSON.stringify({ until }) + "\n", { mode: 0o644 });
  renameSync(`${bypassFile(provider)}.tmp`, bypassFile(provider));
  return until;
}
// #endregion

// The refusal for a message on a provider's shared plan, or null. Missing or old state, or a plan
// with no weekly window, means no ration.
export function providerRationRefusal(provider: string, model: string, now = Date.now()): string | null {
  const p = providerList().find((x) => x.spec.id === provider);
  const state = p && !bypassUntil(provider, now) ? readState(provider, now) : null;
  const track = p && state ? trackOf(state, groupOf(p, model), now) : null;
  return track?.spent ? rationLine(track) : null;
}

export function startProviderRation(): void {
  const run = () => void sampleProviderRation().catch((e) => console.error("[ration] provider sample failed:", e));
  setTimeout(run, FIRST_MS).unref?.();
  setInterval(run, SAMPLE_MS).unref?.();
}
