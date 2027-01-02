// The map's data as the page draws it: the archive rule (map-archive.ts) over what the server says.
import { useEffect, useMemo, useRef } from "react";
import { NOTHING, archive, withAgents } from "./map-archive";
import { agents } from "./launcher.ts";
import type { MapData, MapObject } from "./map-model";

const NONE: ReadonlySet<string> = new Set();
type Out = { data: MapData | null; came: ReadonlySet<string> /* brought back from the archive, and still there */ };

// `typing`: the object written in. What is read stays until the data next changes; nothing is taken away
// while a pointer is down.
export function useArchived(live: MapData | null, chats: ReadonlySet<string>, revealed: ReadonlyMap<string, MapObject>, asks: ReadonlySet<string>, typing: string | null): Out {
  const down = useRef(false), shown = useRef<ReadonlySet<string>>(NONE), came = useRef<ReadonlySet<string>>(NONE);
  useEffect(() => {
    const press = () => { down.current = true; }, lift = () => { down.current = false; };
    const opts = { capture: true };
    window.addEventListener("pointerdown", press, opts);
    for (const e of ["pointerup", "pointercancel", "blur"]) window.addEventListener(e, lift, opts);
    return () => { window.removeEventListener("pointerdown", press, opts); for (const e of ["pointerup", "pointercancel", "blur"]) window.removeEventListener(e, lift, opts); };
  }, []);
  // something new to read shows at once; something read leaves with the next answer
  const used = useRef<ReadonlySet<string>>(NONE), asked = useRef(0);
  if ([...asks].some((id) => !used.current.has(id))) asked.current++;
  const key = [...chats].sort().join();
  return useMemo(() => {
    used.current = asks;
    if (!live) return { data: null, came: NONE };
    const raw = withAgents(live, agents);
    const stay = down.current ? shown.current : typing ? new Set([typing]) : NONE;
    const data = archive(raw, { chats, revealed, asks, stay });
    const plain = new Set(archive(raw, { ...NOTHING, asks, stay }).objects.map((o) => o.id));
    const back = data.objects.map((o) => o.id).filter((id) => !plain.has(id) && (came.current.has(id) || !shown.current.has(id)));
    if (back.length !== came.current.size || back.some((id) => !came.current.has(id))) came.current = new Set(back);
    shown.current = new Set(data.objects.map((o) => o.id));
    return { data, came: came.current };
  }, [live, key, revealed, asked.current]);
}
