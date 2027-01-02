// A subagent's transcript as it grows. There is no stream for one: the transcript route is asked again
// while it runs, for what is new (?since=), and the list route says when it ended.
export type SubState = "running" | "ended" | "failed";
export type SubStatus = { state: SubState; at?: number };
export type SubBody = { events: unknown[]; delta: boolean; evTotal: number; label: string; bytes: number };

export const POLL_MS = 2500;
export const STATUS_EVERY = 4; // polls between two askings of the list

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const isModel = (e: unknown): boolean => rec(e).t === "model";

// The route ends every answer with the model last run on: that line moves as the file grows, so it is
// kept apart and the next asking starts before it.
export function takeBody(body: Pick<SubBody, "events" | "evTotal">): { fresh: unknown[]; model: string; since: number } {
  const last = body.events.at(-1), tail = last !== undefined && isModel(last);
  return { fresh: tail ? body.events.slice(0, -1) : body.events, model: tail ? String(rec(last).model ?? "") : "", since: body.evTotal - (tail ? 1 : 0) };
}

// The status of `key` in what the list route answers. "unknown" there is an agent nothing was heard of for
// long: over, at its last write.
export function statusOf(list: unknown, key: string): SubStatus | null {
  const items = rec(list).items;
  if (!Array.isArray(items)) return null;
  const child = key.startsWith("wf:") ? key.split(":")[2] : undefined;
  for (const raw of items) {
    const o = rec(raw), run = rec(o.workflow).agents;
    const hit = o.key === key ? o : child && Array.isArray(run) && key === `${String(o.key)}:${child}` ? rec(run.find((a) => rec(a).agentId === child)) : null;
    if (!hit || !hit.status) continue;
    const at = [hit.endedAt, hit.mtime, o.mtime].find((t): t is number => typeof t === "number");
    return hit.status === "running" ? { state: "running" } : { state: hit.status === "failed" ? "failed" : "ended", at };
  }
  return null;
}

const two = (n: number) => String(n).padStart(2, "0");
// "Running", "Ended 18:42", and the date with it where that was not today.
export function statusLine(s: SubStatus, now = Date.now()): string {
  if (s.state === "running") return "Running";
  const word = s.state === "failed" ? "Failed" : "Ended";
  if (s.at === undefined) return word;
  const d = new Date(s.at), day = d.toDateString() === new Date(now).toDateString() ? "" : `${two(d.getMonth() + 1)}-${two(d.getDate())} `;
  return `${word} ${day}${two(d.getHours())}:${two(d.getMinutes())}`;
}
