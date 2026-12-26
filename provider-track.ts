// The ration's track of one group's weekly window, from the state file the owner's server writes
// (provider-ration.ts). Pure, so the shared plan proxy's container computes the same line.
import { computeTrack } from "./ration";
import type { LimitWindow } from "./plugins";

// groups: the weekly window of each limit group. fiveHour: the 5-hour one, which only the shared plan
// proxy holds guests to.
export type ProviderState = { computedAt: string; groups: Record<string, LimitWindow>; fiveHour?: Record<string, LimitWindow> };
export const STALE_MS = 15 * 60_000;

// The track of one group, or null when it has no window to ration.
export function trackOf(state: ProviderState, group: string, now: number) {
  const w = state.groups[group];
  if (!w || w.utilization === null || !w.resetsAt || Date.parse(w.resetsAt) <= now) return null;
  return { ...computeTrack({ util: w.utilization, resetAt: w.resetsAt }, 0, null, now), resetAt: w.resetsAt };
}
