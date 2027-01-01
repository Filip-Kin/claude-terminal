// Traffic on a wire is shown moving once, as it starts. While it goes on the wire is only lit, steadily.
export const FLOW_MS = 30_000; // without an event for this long the next one is a start again
type Event = { from: string; to: string; ts: number };
export const flowKey = (e: Pick<Event, "from" | "to">): string => (e.from < e.to ? `${e.from}\t${e.to}` : `${e.to}\t${e.from}`);
// Of `events` those that start a wire's flow. `last`: when each wire last had an event, kept by the caller.
export function flowStarts<E extends Event>(events: readonly E[], last: Map<string, number>): E[] {
  return events.filter((e) => {
    const key = flowKey(e), had = last.get(key);
    last.set(key, Math.max(e.ts, had ?? e.ts));
    return had === undefined || e.ts - had > FLOW_MS;
  });
}
export const flowing = (last: ReadonlyMap<string, number>, now: number): [string, string][] =>
  [...last].filter(([, ts]) => now - ts < FLOW_MS).map(([key]) => key.split("\t") as [string, string]);
