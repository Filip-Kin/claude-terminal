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
