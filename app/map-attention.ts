// What asks for the person on the map: since when each does (for the one ripple of its arrival, and for the
// order a project's are gone through), and which one a tap on a project goes to.
import type { MapStatus } from "./map-model";

export type Ring = "waiting" | "notice" | "ready";
export const ringFor = (status: MapStatus | undefined, noticed?: boolean): Ring | null =>
  (status === "waiting" ? (noticed ? "notice" : "waiting") : status === "ready" ? "ready" : null);
// since: the server's time it began to ask (its last activity when first seen asking, and kept while it does).
// born: the page's clock at that arrival.
export type Asking = { ring: Ring; since: number; born: number };
type Seen = { id: string; status?: MapStatus; noticed?: boolean; at?: number };
export function track(had: ReadonlyMap<string, Asking>, all: readonly Seen[], serverNow: number, now: number): Map<string, Asking> {
  const out = new Map<string, Asking>();
  for (const o of all) {
    const ring = ringFor(o.status, o.noticed);
    if (!ring) continue;
    const was = had.get(o.id);
    out.set(o.id, was?.ring === ring ? was : { ring, since: o.at ?? serverNow, born: now });
  }
  return out;
}
// A project's members that are `want`: questions before notices, then the one asking longest first.
export function queueOf(all: readonly (Seen & { group?: string })[], hub: string, want: "waiting" | "ready", asking: ReadonlyMap<string, Asking>): string[] {
  const since = (o: Seen) => asking.get(o.id)?.since ?? o.at ?? 0;
  return all.filter((o) => o.group === hub && o.status === want)
    .sort((a, b) => Number(!!a.noticed) - Number(!!b.noticed) || since(a) - since(b) || (a.id < b.id ? -1 : 1))
    .map((o) => o.id);
}
// The one after the one last gone to; the first where that one no longer asks.
export const nextOf = (queue: readonly string[], last: string | null): string | null =>
  (queue.length ? queue[(last === null ? 0 : queue.indexOf(last) + 1) % queue.length] : null);
// What a tap on a finished thing reads: the chat itself, or for a project every finished chat in it. A chat at
// work is "busy" here, never "ready", so it is never marked.
export function readsOf(all: readonly (Seen & { group?: string; open?: { chat: string; artifact?: string; spawned?: string } })[], id: string): { chat: string; at: number }[] {
  return all.flatMap((o) => ((o.id === id || o.group === id) && o.status === "ready" && o.open && !o.open.artifact && !o.open.spawned && o.at !== undefined ? [{ chat: o.open.chat, at: o.at }] : []));
}
