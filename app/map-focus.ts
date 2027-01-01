// One chat has the focus at a time. While the map is shown the owner is the map's selection (`select` in
// chatmap.tsx); the panel's chat and the lit row of the sidebar follow it. Nothing else sets them apart.
import { chatOf } from "./map-tap";
import type { MapItem, MapObject } from "./map-model";

// The chat a selection is: an object's, or that of the row picked in a stack. null: not a chat of the sidebar.
export function chatFocus(object: Pick<MapObject, "kind" | "open" | "inner"> | undefined, row?: Pick<MapItem, "open">): string | null {
  if (row) return row.open && !row.open.artifact && !row.open.spawned ? row.open.chat : null;
  return object ? chatOf(object) : null;
}
// How far a list is scrolled to show a row that is off it; 0: it shows.
export const intoList = (row: { top: number; bottom: number }, list: { top: number; bottom: number }): number =>
  row.bottom <= list.top ? row.top - list.top : row.top >= list.bottom ? row.bottom - list.bottom : 0;
// Never while a box is written in.
export const mayScrollList = (focused: string | undefined): boolean => focused !== "INPUT" && focused !== "TEXTAREA";
