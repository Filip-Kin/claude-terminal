// The catch-up cursor of a chat (?since= on /app/api/conversation): how many transcript events the caller holds, and a fingerprint of
// exactly those events. Until 2026-12-23 it was the bare length of the event list. That list ends with a `model` event which moves when
// the chat grows, so the first new event took its place and the caller skipped it: the next message was missing after a catch-up. A
// bare count also stayed "valid" after "Delete from here" or a retry row written late. A cursor that does not match is answered in full.
type Ev = { t: string; [k: string]: unknown };

// Events a cursor counts: all but the trailing `model` event, which is not at a fixed place.
export function countable(events: Ev[]): number { return events.length && events[events.length - 1].t === "model" ? events.length - 1 : events.length; }

function print(events: Ev[], n: number): string {
  const parts: string[] = ["at"]; // "at": events carry their time since 2026-12-26; a cursor from before loads the chat in full once
  for (let i = 0; i < n; i++) { const e = events[i]; parts.push(`${e.t}|${e.uuid ?? e.bid ?? e.id ?? e.askId ?? e.widgetId ?? ""}|${typeof e.text === "string" ? e.text.length : ""}`); }
  return Bun.hash(parts.join("\n")).toString(36);
}

export function cursorOf(events: Ev[]): string { const n = countable(events); return n ? `${n}.${print(events, n)}` : ""; }

// The events after the cursor, or null when it does not describe the start of this list (send everything then).
export function eventsAfter<T extends Ev>(events: T[], cur: string | null): T[] | null {
  const m = /^(\d+)\.([0-9a-z]+)$/.exec(cur || "");
  if (!m) return null;
  const n = Number(m[1]), end = countable(events);
  if (n < 1 || n > end || print(events, n) !== m[2]) return null;
  return n === end ? [] : events.slice(n); // with the model event at the end, when there is anything new
}
