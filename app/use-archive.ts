// The map's data as the page draws it: the archive rule (map-archive.ts) over what the server says.
import { useEffect, useMemo, useState } from "react";
import { archive, wantsList } from "./map-archive";
import { watchStack } from "./map-stack";
import type { MapData, MapItem, MapObject } from "./map-model";

const FIRST_WAIT = 4000; // ms the first picture waits for the whole lists, so that no count changes under the eyes
const lists = new Map<string, MapItem[]>(); // kept for the session: the map comes back with what it had

export function useArchived(live: MapData | null, chats: ReadonlySet<string>, revealed: ReadonlyMap<string, MapObject>): MapData | null {
  const [read, setRead] = useState(0), [late, setLate] = useState(false);
  const wanted = useMemo(() => (live ? live.objects.filter((o) => wantsList(o, live.now)).map((o) => o.id).sort().join("\n") : ""), [live]);
  useEffect(() => {
    if (!wanted) return;
    const stops = wanted.split("\n").map((id) => watchStack(id, (items) => {
      if (JSON.stringify(lists.get(id)) === JSON.stringify(items)) return;
      lists.set(id, items);
      setRead((n) => n + 1);
    }));
    return () => stops.forEach((stop) => stop());
  }, [wanted]);
  useEffect(() => { const t = setTimeout(() => setLate(true), FIRST_WAIT); return () => clearTimeout(t); }, []);
  const waiting = !late && !!wanted && wanted.split("\n").some((id) => !lists.has(id));
  const key = [...chats].sort().join();
  return useMemo(() => (live && !waiting ? archive(live, { chats, revealed, lists }) : null), [live, key, revealed, read, waiting]);
}
