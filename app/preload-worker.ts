// One chat's history into the copy on this device (preload.ts), off the page's thread.
import * as offline from "./offline";
import { applyEvent, foldFor, type AppEvent, type Item } from "./fold";
import type { Ask, Said } from "./preload";

const page = self as unknown as { onmessage: ((e: MessageEvent<Ask>) => void) | null; postMessage: (m: Said) => void };

// Read up to `budget` bytes; null: it is longer than that.
async function body(res: Response, budget: number, said: (bytes: number) => void): Promise<string | null> {
  const reader = res.body!.getReader(), text = new TextDecoder();
  let out = "", bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + text.decode();
    bytes += value.byteLength;
    said(bytes);
    if (bytes > budget) { await reader.cancel(); return null; }
    out += text.decode(value, { stream: true });
  }
}

async function read({ id, budget, ctxMax }: Ask): Promise<Said> {
  let bytes = 0;
  // a cached chat is topped up by its tail: skipping it would freeze the copy at its first write
  const cached = await offline.getConv(id).catch(() => null);
  const q = new URLSearchParams({ ...(cached?.cur ? { since: cached.cur } : {}), src: "sw" }); // src=sw: without the half-written reply
  const res = await fetch(`/app/api/conversation/${encodeURIComponent(id)}?${q}`);
  if (!res.ok) return { bytes, done: true, error: `HTTP ${res.status}` };
  const text = await body(res, budget, (n) => { bytes = n; page.postMessage({ bytes }); });
  if (text === null) return { bytes: budget, over: true, done: true };
  const d = JSON.parse(text) as { events?: AppEvent[]; delta?: boolean; cur?: string; busy?: boolean; cwd?: string | null; live?: boolean; partial?: boolean };
  const events = d.events ?? [], tail = d.delta === true && !!cached;
  if (tail && !events.length) return { bytes, done: true };
  foldFor(ctxMax);
  const items = events.reduce(applyEvent, (tail ? cached!.items : []) as Item[]);
  const cur = d.partial ? "" : d.cur ?? "";
  // applyEvent can grow the LAST existing row (a text_delta), so a tail is rewritten from there
  await offline.saveConvItems(id, items, tail ? Math.max(0, cached!.items.length - 1) : 0, { busy: !!d.busy, cwd: d.cwd, live: !!d.live, cur });
  return { bytes, done: true, saved: id, cur };
}

page.onmessage = (e) => { read(e.data).then((m) => page.postMessage(m), (err: unknown) => page.postMessage({ bytes: 0, done: true, error: String(err) })); };
