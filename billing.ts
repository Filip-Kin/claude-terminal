// The subscription pots: one price schedule per provider, and the cent split of a pot.
import type { Provider } from "./providers.ts";

export type Schedule = { from: string; usd: number }[];
export type Pots = Record<Provider, Schedule>;
const PROVIDER_KEYS = ["claude", "gemini", "openai", "codex"];
const isScheduleKey = (k: string) => k === "default" || /^\d{4}-(0[1-9]|1[0-2])$/.test(k);
const bad = (why: string) => new Error(`config subscriptionUsd: ${why}`);
const price = (v: unknown, where: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw bad(`${where} is not a price`);
  return v;
};
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// A schedule is a flat number, or { "YYYY-MM": usd } breakpoints plus an optional "default" for months
// before the first breakpoint, e.g. { "default": 100, "2026-09": 200 }.
function schedule(v: unknown, name: string, unknown: string[]): Schedule {
  if (typeof v === "number") return [{ from: "0000-00", usd: price(v, name) }];
  if (!isObject(v)) throw bad(`${name} is not a price or a month schedule`);
  unknown.push(...Object.keys(v).filter((k) => !isScheduleKey(k)).map((k) => `${name}.${k}`));
  const pts = Object.entries(v).filter(([k]) => k !== "default" && isScheduleKey(k)).map(([k, u]) => ({ from: k, usd: price(u, `${name}.${k}`) }));
  pts.push({ from: "0000-00", usd: v.default === undefined ? 0 : price(v.default, `${name}.default`) });
  return pts.sort((a, b) => (a.from < b.from ? -1 : 1));
}

/**
 * cfg.subscriptionUsd. Month keys and "default" at the top level are always Claude; other providers'
 * schedules may sit beside them ("gemini": …), or everything may be nested ("claude": …, "gemini": …).
 * A key that is none of these (a typo) is skipped, so it bills nothing, and is named in `unknown`.
 */
export function potSchedules(v: unknown, unknown: string[] = []): Pots {
  if (v === undefined || v === null) return {};
  if (!isObject(v)) return { claude: schedule(v, "subscriptionUsd", unknown) };
  const months: Record<string, unknown> = {}, pots: Pots = {};
  for (const [k, x] of Object.entries(v)) {
    if (isScheduleKey(k)) months[k] = x;
    else if (PROVIDER_KEYS.includes(k)) pots[k] = schedule(x, k, unknown);
    else unknown.push(k);
  }
  if (Object.keys(months).length) {
    if (pots.claude) throw bad(`Claude is given both as "claude" and as top-level months`);
    pots.claude = schedule(months, "claude", unknown);
  }
  return pots;
}

export function potUsd(pots: Pots, provider: Provider, mk: string): number {
  const s = pots[provider];
  if (!s) return 0;
  let val = s[0]?.usd ?? 0;
  for (const p of s) { if (mk >= p.from) val = p.usd; else break; }
  return val;
}

export function splitCents(amounts: Record<string, number>, pot: number): Record<string, number> {
  const total = Object.values(amounts).reduce((a, b) => a + b, 0);
  const cents: Record<string, number> = {};
  if (total <= 0) { for (const k in amounts) cents[k] = 0; return cents; }
  const exact: Record<string, number> = {};
  for (const k in amounts) { exact[k] = (pot * amounts[k]) / total; cents[k] = Math.floor(exact[k]); }
  let leftover = pot - Object.values(cents).reduce((a, b) => a + b, 0);
  const order = Object.keys(exact).sort((a, b) => exact[b] - cents[b] - (exact[a] - cents[a]));
  for (let i = 0; i < leftover; i++) cents[order[i]]++;
  return cents;
}
