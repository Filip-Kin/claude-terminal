// A server answer names every message the server still holds. One of ours that it does not name was sent on
// while this page was away: its cached copy still says held.
type Row = { kind: string; text?: string; uuid?: string; held?: boolean; wait?: string };
export function settleHeld<T extends Row>(ours: T[], answer: readonly Row[]): T[] {
  const isHeld = (x: Row) => x.kind === "user" && !!x.held, key = (x: Row) => x.uuid ?? x.text;
  if (!ours.some(isHeld)) return ours;
  const still = new Set(answer.filter(isHeld).map(key));
  return ours.map((x) => (isHeld(x) && !still.has(key(x)) ? { ...x, held: undefined, wait: undefined } : x));
}
