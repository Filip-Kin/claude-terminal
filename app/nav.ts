// Back and Forward. Every view is a history entry: a chat, or the map as it was when it was left. Opening
// something pushes one; a map that is only moved about pushes none. The address stays shareable: a chat's
// names the chat, /app is the map.
import type { View } from "./chatmap-layout";
import type { PanelAt } from "./map-composer";
import { panelFocus, panelFor } from "./map-focus";

export type Entry = { chat: string | null; view?: View; panel?: PanelAt; focus?: string | null; opened?: boolean }; // chat: null the map, "" a chat not started yet; panel: the composer open over the map; focus: the chat selected on the map; opened: this step opened the panel
type Log = Pick<History, "state" | "pushState" | "replaceState">;
const urlOf = (chat: string | null): string => (chat ? `/app?c=${chat}` : "/app");

export function createNav(log: Log) {
  const current = (): Entry | null => (log.state as { ct?: Entry } | null)?.ct ?? null;
  const replace = (e: Entry, url = urlOf(e.chat)) => log.replaceState({ ct: e }, "", url);
  const push = (e: Entry) => log.pushState({ ct: e }, "", urlOf(e.chat));
  return {
    current,
    // the entry the page opened on says what it shows; one kept over a reload stays
    start(chat: string | null, url: string): void { if (!current()) replace({ chat }, url); },
    // a move a person made; `view`: where the map stands, kept in its entry on the way out of it
    open(chat: string | null, view?: View | null): void {
      const at = current();
      if (!at) { replace({ chat }); return; } // the page is still opening: no move
      if (at.chat === chat) return;
      if (at.chat === null && view) replace({ chat: null, view });
      push({ chat });
    },
    // the chat on screen changed its id (a new one got one, an edit forked): no move, and never over the map
    swap(chat: string): void { if (current()?.chat !== null) replace({ chat }); },
    // a jump across the map (along a wire): Back returns
    jump(from: View, to: View, chat?: string | null): void { // chat: what the jump selects, part of the same step
      const at = current(), focus = chat === undefined ? at?.focus : chat, panel = at?.panel;
      replace({ ...at, chat: null, view: from });
      push({ chat: null, view: to, panel: panel && chat ? panelFor(chat) : panel, focus });
    },
    // the composer over the map: one entry, so Back closes it first; another chat in it takes the same entry
    panel(panel: PanelAt): void {
      const at = current(), focus = panelFocus(panel) ?? at?.focus;
      if (at?.panel) replace({ chat: null, focus, panel, opened: at.opened }); else push({ chat: null, focus, panel, opened: true });
    },
    // the panel shut where its opening is not the step before
    unpanel(): void { const at = current(); if (at) replace({ chat: null, focus: at.focus }); },
    // another chat picked on the map by a person: a step of its own. An open panel turns to it.
    focus(chat: string | null, view?: View | null): void {
      const at = current();
      if (!at || at.chat !== null || (at.focus ?? null) === chat) return;
      const panel = at.panel && chat ? panelFor(chat) : at.panel;
      if (view) replace({ ...at, view });
      push({ chat: null, focus: chat, panel });
    },
  };
}
export type Nav = ReturnType<typeof createNav>;
