// Reading a chat's .jsonl without reading it whole each time (2026-12-23). A long chat with screenshots reaches 750 MB, 95 % of it
// base64 image data the app never shows, and it changes with every message: every list refresh and every open chat read and parsed the
// whole file, which held the one event loop for seconds (a request took 14 to 20 s) and swung the process between 5 and 13 GB.
// Here a file is read once in small steps, the loop runs between two steps, the image data is dropped before a line is parsed, and
// afterwards only the appended bytes are read. A file that shrank, was replaced or was changed before the read end starts over.
import { open } from "node:fs/promises";

const STEP = 2 * 1048576;
const SIG = 256; // bytes before the read end that must still be there: an append never touches them
const IMAGE = /"(data|base64)":"[A-Za-z0-9+/=]{1000,}"/g;

export interface ReadState { ino: number; at: number; sig: string }
export const newState = (): ReadState => ({ ino: 0, at: 0, sig: "" });

// Calls onLine for every complete line behind st.at and moves st there. onReset runs first when the file is not the one read before.
// Returns a last line that has no newline yet ("" when there is none): it is read again next time.
export async function readAppended(path: string, st: ReadState, onLine: (line: string) => void, onReset: () => void): Promise<string> {
  const f = await open(path, "r");
  try {
    const { size, ino } = await f.stat();
    if (st.at > 0) {
      const n = Math.min(SIG, st.at);
      const b = Buffer.alloc(n);
      const same = ino === st.ino && size >= st.at && (await f.read(b, 0, n, st.at - n)).bytesRead === n && b.toString("latin1") === st.sig;
      if (!same) { st.at = 0; st.sig = ""; onReset(); }
    }
    st.ino = ino;
    let open: Buffer[] = [];
    let last = Buffer.alloc(0) as Buffer;
    for (let pos = st.at; pos < size;) {
      const b = Buffer.allocUnsafe(Math.min(STEP, size - pos));
      const { bytesRead } = await f.read(b, 0, b.length, pos);
      if (!bytesRead) break;
      const part = b.subarray(0, bytesRead);
      pos += bytesRead;
      const nl = part.lastIndexOf(10);
      if (nl < 0) { open.push(part); continue; }
      const done = Buffer.concat([...open, part.subarray(0, nl + 1)]);
      open = [part.subarray(nl + 1)];
      for (const line of done.toString("utf8").replace(IMAGE, '"$1":""').split("\n")) if (line.trim()) onLine(line);
      st.at += done.length;
      last = Buffer.concat([last, done.subarray(-SIG)]).subarray(-SIG);
      if (st.at < size) await new Promise((r) => setImmediate(r)); // requests and streams run between two steps
    }
    if (last.length) st.sig = (last.length < SIG && st.sig ? st.sig + last.toString("latin1") : last.toString("latin1")).slice(-SIG);
    return Buffer.concat(open).toString("utf8").replace(IMAGE, '"$1":""').trim();
  } finally { await f.close(); }
}

// #region the lines of the chats in use
interface Kept { st: ReadState; lines: string[]; chars: number; busy: Promise<unknown> }
const MAX_CHARS = 400 * 1048576;
const kept = new Map<string, Kept>();

// Every line of the file without image data; `chars` is their total length. The array is the caller's own.
export async function transcriptLines(path: string): Promise<{ lines: string[]; chars: number }> {
  let k = kept.get(path);
  if (!k) k = { st: newState(), lines: [], chars: 0, busy: Promise.resolve() };
  kept.delete(path); kept.set(path, k); // LRU touch
  const me = k;
  const run = me.busy.catch(() => {}).then(async () => { // one reader per file
    const tail = await readAppended(path, me.st, (l) => { me.lines.push(l); me.chars += l.length; }, () => { me.lines = []; me.chars = 0; });
    return { lines: tail ? [...me.lines, tail] : me.lines.slice(), chars: me.chars + tail.length };
  });
  me.busy = run;
  try { return await run; } catch (e) { kept.delete(path); throw e; } finally {
    let total = 0;
    for (const v of kept.values()) total += v.chars;
    for (const [p, v] of kept) { if (total <= MAX_CHARS || v === me) break; kept.delete(p); total -= v.chars; }
  }
}
// #endregion
