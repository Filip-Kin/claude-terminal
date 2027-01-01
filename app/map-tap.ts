// Where a tap on empty space starts a new chat, and which objects a search text finds.
import { kindOf } from "./map-kinds";
import type { MapItem, MapObject, MapStatus } from "./map-model";
import type { Disc, Point } from "./chatmap-layout";

export const TAP_MS = 300;
// The hub whose light the point is in, the closest to its centre where two overlap; else `home`.
export function hubUnder(p: Point, hubs: Iterable<[string, Disc]>, home: string | null): string | null {
  let best: { id: string; near: number } | null = null;
  for (const [id, h] of hubs) { const near = Math.hypot(p.x - h.x, p.y - h.y) / h.r; if (near <= 1 && (!best || near < best.near)) best = { id, near }; }
  return best?.id ?? home;
}
// What the search text names, hubs first. Under two characters it names nothing.
export function matching(objects: readonly MapObject[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  return [...objects].sort((a, b) => Number(!!a.group) - Number(!!b.group)).filter((o) => o.label.toLowerCase().includes(q)).map((o) => o.id);
}

// What a tap on an object with nothing to open shows: its rows, or its list, under its name where that is more than one line.
export function noteRows(o: Pick<MapObject, "label" | "sub" | "detail">): { label: string; value: string }[] {
  const rows = o.detail?.rows ?? o.detail?.lines?.map((line) => ({ label: line, value: "" }));
  if (!rows?.length) return [{ label: o.label, value: o.sub ?? "" }];
  return rows.length > 1 ? [{ label: o.label, value: "" }, ...rows] : rows;
}
export type TapAction =
  | { do: "open"; chat: string; at?: number }
  | { do: "spawned"; chat: string; key: string } // a subagent's own transcript, never a chat of the sidebar
  | { do: "view"; chat: string; artifact: string; label: string }
  | { do: "info"; rows: { label: string; value: string }[] }
  | { do: "zoom" };
// What a tap on an object does: one answer for an object on the map and for a row in a stack.
export function tapAction(o: Pick<MapObject, "kind" | "label" | "sub" | "detail" | "open" | "at">): TapAction {
  const what = kindOf(o.kind).tap;
  if (o.open?.spawned) return { do: "spawned", chat: o.open.chat, key: o.open.spawned };
  if (what === "open" && o.open) return { do: "open", chat: o.open.chat, at: o.at };
  if (what === "view" && o.open?.artifact) return { do: "view", chat: o.open.chat, artifact: o.open.artifact, label: o.label };
  return what === "info" ? { do: "info", rows: noteRows(o) } : { do: "zoom" };
}
// A window's title is an open control of its own: where it names something to open, one tap does it.
export const titleOpens = (o: Parameters<typeof tapAction>[0]): boolean => { const a = tapAction(o).do; return a === "open" || a === "spawned"; };
// The kind of what a stack holds. The notes' stack is sent as a branch stack, so that older pages draw it.
export const holdsKind = (stack: Pick<MapObject, "kind"> & { id?: string }): string | undefined => (stack.id?.startsWith("notes:") ? "note" : kindOf(stack.kind).of);
// A stack's row as the object it would be on the map.
export function itemObject(stack: Pick<MapObject, "kind"> & { id?: string }, item: MapItem): Pick<MapObject, "kind" | "label" | "sub" | "detail" | "open" | "at"> {
  return { kind: holdsKind(stack) ?? (item.open ? "past-chat" : "note"), label: item.label, sub: item.sub, open: item.open, at: item.at };
}
// "5m", "3h", "12d": how long ago, as short as it can be said.
export function ageOf(at: number | undefined, now: number): string {
  if (at === undefined) return "";
  const m = Math.max(0, Math.floor((now - at) / 60_000));
  return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}
// The chat an object is, where it is one a person has: it takes the finish bell and shows its notices.
export const chatOf = (o: Pick<MapObject, "kind" | "open" | "inner">): string | null =>
  ((o.kind === "chat" || o.kind === "past-chat") && !o.inner && o.open && !o.open.artifact && !o.open.spawned ? o.open.chat : null);
// What asks for the person. A question (the chat's own, or a notice of one) is "Waiting"; any other notice
// is "Notice"; with both, the question. `noticed`: waiting because of a notice only.
export type Ask = { status: MapStatus; noticed: boolean };
export function askOf(own: MapStatus, chats: readonly string[], noticed: ReadonlyMap<string, string>): Ask {
  if (own === "waiting") return { status: own, noticed: false };
  const kinds = chats.map((c) => noticed.get(c)).filter(Boolean);
  return kinds.length ? { status: "waiting", noticed: !kinds.includes("q") } : { status: own, noticed: false };
}
// A project, over what is in it: one question there wins over every notice.
export const onlyNoticed = (all: readonly { status?: MapStatus; noticed?: boolean }[]): boolean =>
  all.some((o) => o.noticed) && all.every((o) => o.status !== "waiting" || !!o.noticed);
