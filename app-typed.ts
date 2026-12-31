// Chats a person has typed in (2026-12-31). The /app sidebar folds a chat that another chat started under
// that chat until a person types in it. The routes add a chat on a typed message; chats typed in before
// this set existed are found by their transcript, where only a person's turn carries origin "human".
import { readFileSync, writeFileSync } from "fs";
import { open } from "node:fs/promises";

const HUMAN = Buffer.from('"origin":{"kind":"human"}');
const STEP = 2 * 1048576;

// Is the mark in the file at or behind `from`? A byte search: no line is decoded or parsed, a transcript
// with screenshots is hundreds of MB. `end` is where the next search starts from.
async function search(path: string, from: number): Promise<{ found: boolean; end: number }> {
  const f = await open(path, "r");
  try {
    const { size } = await f.stat();
    if (size === from) return { found: false, end: size };
    const b = Buffer.allocUnsafe(STEP);
    // back over the last bytes read: a mark cut in two by that read is still found. A shorter file starts over.
    let pos = size < from ? 0 : Math.max(0, from - HUMAN.length + 1);
    while (pos < size) {
      const { bytesRead } = await f.read(b, 0, Math.min(STEP, size - pos), pos);
      if (!bytesRead) break;
      if (b.subarray(0, bytesRead).includes(HUMAN)) return { found: true, end: size };
      if (pos + bytesRead >= size) break;
      pos += Math.max(1, bytesRead - HUMAN.length + 1);
    }
    return { found: false, end: size };
  } finally { await f.close(); }
}

// A row the sidebar folds under another chat (app/conv-tree.ts). It takes no place in a page of the list.
export const folded = (worker: boolean, typed: boolean, favorite: boolean): boolean => worker && !typed && !favorite;

export interface TypedStore {
  has: (id: string) => boolean;
  add: (id: string) => void;
  scan: (id: string, path: string) => Promise<void>;
}

export function typedStore(file: string): TypedStore {
  const ids = new Set<string>();
  try { const a: unknown = JSON.parse(readFileSync(file, "utf8")); if (Array.isArray(a)) for (const id of a) ids.add(String(id)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[app-typed] read failed:", e); }
  // id -> how far its transcript is read: a later scan reads the appended bytes only
  const read = new Map<string, { at: number; busy: Promise<void> }>();
  const add = (id: string) => {
    if (ids.has(id)) return;
    ids.add(id);
    try { writeFileSync(file, JSON.stringify([...ids])); } catch (e) { console.error("[app-typed] write failed:", e); }
  };
  const scan = (id: string, path: string): Promise<void> => {
    if (ids.has(id)) return Promise.resolve();
    const k = read.get(id) ?? { at: 0, busy: Promise.resolve() };
    read.set(id, k);
    k.busy = k.busy.then(async () => { // one reader per chat
      const { found, end } = await search(path, k.at);
      k.at = end;
      if (found) { add(id); read.delete(id); }
    }).catch((e) => console.error("[app-typed] scan failed:", id, e));
    return k.busy;
  };
  return { has: (id) => ids.has(id), add, scan };
}
