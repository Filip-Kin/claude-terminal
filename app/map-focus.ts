// One chat has the focus at a time. While the map is shown the owner is the map's selection (`select` in
// chatmap.tsx); the panel's chat and the lit row of the sidebar follow it. Nothing else sets them apart.
import { chatOf } from "./map-tap";
import type { PanelAt } from "./map-composer";
import type { MapItem, MapObject } from "./map-model";

// #region a subagent in focus
// A subagent is a chat of its own here, named by the chat that runs it and the key of its transcript. A
// session id has no "|" in it, so the two never mix. The name stands alone: a reload needs nothing else.
export const subFocus = (chat: string, key: string): string => `sub|${chat}|${key}`;
export function parseSub(id: string | null | undefined): { chat: string; key: string } | null {
  const m = /^sub\|([^|]+)\|([^|]+)$/.exec(id ?? "");
  return m ? { chat: m[1]!, key: m[2]! } : null;
}
export const panelFor = (id: string): PanelAt => (parseSub(id) ? { sub: id } : { chat: id });
// What an open panel shows, as the focus names it; null: a new chat's box.
export const panelFocus = (p: PanelAt): string | null => ("chat" in p ? p.chat : "sub" in p ? p.sub : null);
// Whether what an object or a row opens is what the focus names.
export function opens(id: string, o: MapObject["open"]): boolean {
  const sub = parseSub(id);
  return !!o && !o.artifact && (sub ? o.chat === sub.chat && o.spawned === sub.key : !o.spawned && o.chat === id);
}
// #endregion

// The chat a selection is: an object's, or that of the row picked in a stack; a subagent's is its own
// (subFocus). null: not a chat.
export function chatFocus(object: Pick<MapObject, "kind" | "open" | "inner"> | undefined, row?: Pick<MapItem, "open">): string | null {
  const open = row ? row.open : object?.open;
  if (open?.spawned && !open.artifact) return subFocus(open.chat, open.spawned);
  if (row) return row.open && !row.open.artifact ? row.open.chat : null;
  return object ? chatOf(object) : null;
}
// How far a list is scrolled to show a row that is off it; 0: it shows.
export const intoList = (row: { top: number; bottom: number }, list: { top: number; bottom: number }): number =>
  row.bottom <= list.top ? row.top - list.top : row.top >= list.bottom ? row.bottom - list.bottom : 0;
// Never while a box is written in.
export const mayScrollList = (focused: string | undefined): boolean => focused !== "INPUT" && focused !== "TEXTAREA";
