// The composer beside the map opens on the question a chat waits on, not on its newest line.
type Asked = { kind: string; answered?: string; result?: unknown };
// The first open question (or widget) of a chat's items; -1: none.
export const openAskAt = (items: readonly Asked[]): number =>
  items.findIndex((it) => (it.kind === "ask" && it.answered === undefined) || (it.kind === "widget" && !it.result));
// Where the list is scrolled to so that the card shows: in the middle, or from its top where it is taller than the list.
export const askScroll = (scrollTop: number, card: { top: number; height: number }, view: { top: number; height: number }): number =>
  Math.max(0, scrollTop + card.top - view.top - Math.max(8, (view.height - card.height) / 2));
// What the list may do now. A box that has the focus and holds text is being written in: nothing scrolls the
// list, a question that came then is a bar over the box, and it is gone to once the text is sent or cleared.
export const writing = (focused: boolean, text: string): boolean => focused && text.trim() !== "";

// Does what is sent answer the open question? Only a draft begun after the question was there. One that
// came while the box was written in (`held`) is answered only after a tap on its bar or card (`tapped`, ms).
export function answersAsk(draftStarted: number, seen: number, held: boolean, tapped: number | null): boolean {
  return held ? tapped !== null && draftStarted >= tapped : draftStarted >= seen;
}
