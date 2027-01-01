// The host's shared limits panel reads GET /api/oauth/usage with a 365-day, user:profile-only token
// (minted by bin/ct-usage-token) instead of a full CLI login that ends about every 30 days.
// This module holds the token file read, the usage fetch and the pure reply mapper.
import { readFileSync } from "node:fs";
import { USAGE_URL } from "./claudeai-link.ts";
import type { SubscriptionUsage, SubscriptionWindow, ModelScopedWindow } from "./app-runner.ts";

export const SHARED_TOKEN_FILE = process.env.CT_SHARED_USAGE_TOKEN || (process.env.NODE_ENV === "test" ? "/nonexistent/shared-usage-token.json" : "/var/lib/claude-terminal/shared-usage-token.json"); // env: tests only

export type SharedUsageToken = { access_token: string; refresh_token?: string; scope?: string; minted_at?: number; expires_at?: number };

/** The token file's content, or null when it is absent, unreadable or holds no access token. */
export function readSharedToken(path = SHARED_TOKEN_FILE): SharedUsageToken | null {
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as Partial<SharedUsageToken> | null;
    return j && typeof j.access_token === "string" && j.access_token ? (j as SharedUsageToken) : null;
  } catch { return null; }
}

/** Which source feeds the panel: the year token when the file holds one, else the control query. */
export const usageSource = (token: SharedUsageToken | null): "token" | "control" => (token ? "token" : "control");

type RawWindow = { utilization?: unknown; resets_at?: unknown } | null | undefined;
type RawLimit = { kind?: unknown; percent?: unknown; resets_at?: unknown; scope?: { model?: { display_name?: unknown } | null } | null };
export type UsageReply = { five_hour?: RawWindow; seven_day?: RawWindow; seven_day_oauth_apps?: RawWindow; seven_day_opus?: RawWindow; seven_day_sonnet?: RawWindow; limits?: RawLimit[] | null };

const win = (w: RawWindow): SubscriptionWindow | null =>
  w ? { utilization: typeof w.utilization === "number" ? w.utilization : null, resetsAt: typeof w.resets_at === "string" ? w.resets_at : null } : null;

/** Maps a 200 usage reply to the panel's shape. `subscription` is not in the reply: the caller supplies it. */
export function mapUsageReply(r: UsageReply, subscription: string | null, now = Date.now()): SubscriptionUsage {
  const modelScoped: ModelScopedWindow[] = (Array.isArray(r.limits) ? r.limits : [])
    .filter((l) => l?.kind === "weekly_scoped" && typeof l.scope?.model?.display_name === "string")
    .map((l) => ({ displayName: String(l.scope!.model!.display_name), utilization: typeof l.percent === "number" ? l.percent : null, resetsAt: typeof l.resets_at === "string" ? l.resets_at : null }));
  return {
    available: true, subscription,
    fiveHour: win(r.five_hour), sevenDay: win(r.seven_day),
    sevenDayOauthApps: win(r.seven_day_oauth_apps), sevenDayOpus: win(r.seven_day_opus), sevenDaySonnet: win(r.seven_day_sonnet),
    modelScoped, fetchedAt: now,
  };
}

/** One usage read. Throws `usage HTTP <status>` on a non-200 reply; the token never appears in the message. */
export async function fetchSharedUsage(token: string, subscription: string | null, f = fetch): Promise<SubscriptionUsage> {
  const r = await f(USAGE_URL, { headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }, signal: AbortSignal.timeout(20_000) });
  if (r.status !== 200) throw new Error(`usage HTTP ${r.status}`);
  return mapUsageReply((await r.json()) as UsageReply, subscription);
}
