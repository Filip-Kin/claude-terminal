// A poll's answer shares with the one before it whatever did not change, so that what did not change is
// not worked out or drawn again.
import type { MapData, MapObject } from "./map-model";

const text = new WeakMap<object, string>();
const textOf = (o: object): string => { let s = text.get(o); if (s === undefined) text.set(o, (s = JSON.stringify(o))); return s; };

// `next` with the objects of `prev` where they say the same, and its lists where all of them do. The same
// `prev` back: nothing but the clock changed.
export function shared(prev: MapData | null, next: MapData): MapData {
  if (!prev) return next;
  const had = new Map(prev.objects.map((o): [string, MapObject] => [o.id, o]));
  const objects = next.objects.map((o) => { const was = had.get(o.id); return was && textOf(was) === textOf(o) ? was : o; });
  const same = <T extends object>(a: T[], b: T[]): T[] => (a.length === b.length && a.every((x, i) => x === b[i] || textOf(x) === textOf(b[i])) ? a : b);
  const out = { objects: same(prev.objects, objects), links: same(prev.links, next.links), events: same(prev.events, next.events), now: next.now };
  return out.objects === prev.objects && out.links === prev.links && out.events === prev.events ? prev : out;
}

// A poll's answer as text, its clock apart: the same text but for the clock says nothing new.
export type Answer = { body: string; text: string; now: number; same: boolean };
const NOW = /"now":(\d+)/g;
export function sameAnswer(last: Pick<Answer, "body"> | null, text: string): Answer {
  const at = [...text.matchAll(NOW)].pop(); // the answer's own is its last field
  const body = at ? text.slice(0, at.index) + text.slice(at.index + at[0].length) : text;
  return { body, text, now: at ? Number(at[1]) : 0, same: !!at && last?.body === body };
}

// What the page holds after an answer. `held` itself (no new object, no render) unless the answer says
// something else, or the places every device shares moved (the layout is then worked out again). The
// server's clock alone is never a change.
export function nextData(held: MapData | null, said: MapData | null, placesMoved: boolean): MapData {
  const next = said ? shared(held, said) : held!;
  return next === held && placesMoved ? { ...next } : next;
}
