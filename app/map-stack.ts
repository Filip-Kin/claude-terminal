// A stack's whole list. The map's poll carries its first few; the rest is asked for while the circle is gone
// into or selected, again at a slow pace, and let go with it. A server without the route leaves the few.
import type { MapItem } from "./map-model";

export const STACK_EVERY_MS = 30_000;
type Get = (url: string) => Promise<Response>;

export function watchStack(id: string, got: (items: MapItem[]) => void, get: Get = (url) => fetch(url), every = STACK_EVERY_MS, hidden: () => boolean = () => document.hidden): () => void {
  let done = false, timer: ReturnType<typeof setTimeout> | undefined;
  const pull = async () => {
    if (!hidden()) {
      try {
        const r = await get("/app/api/chat-map/stack?id=" + encodeURIComponent(id));
        if (r.status === 404) return; // an older server, or the stack is gone: not asked again
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const items = ((await r.json()) as { items?: MapItem[] }).items;
        if (!done && items) got(items);
      } catch (e) { console.error("[chatmap] stack not loaded:", id, e); }
    }
    if (!done) timer = setTimeout(() => void pull(), every);
  };
  void pull();
  return () => { done = true; clearTimeout(timer); };
}
