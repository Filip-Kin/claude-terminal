// The tokens each reply of a chat took, its subagents' included, read from the chat's own transcripts. It
// needs no usage database, so it is the same in a guest's container. Only appended bytes are read again.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { newState, readAppended, type ReadState } from "./transcript-lines.ts";
import type { TokenSet } from "./wrapped-stats.ts";

export type Reply = TokenSet & { ts: number; model: string };
type Ledger = { files: Map<string, ReadState>; replies: Map<string, Reply>; startedAt: number | null; busy: Promise<void> };
const ledgers = new Map<string, Ledger>(); // by transcript path
const KEPT = 200;

function subagentFiles(dir: string): string[] {
  let out: string[] = [];
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) out = out.concat(subagentFiles(join(dir, e.name)));
      else if (e.name.endsWith(".jsonl")) out.push(join(dir, e.name));
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; } // no subagents yet
  return out;
}

const n = (v: unknown): number => (typeof v === "number" && v > 0 ? v : 0);
function take(l: Ledger, line: string): void {
  const usage = line.includes('"usage"');
  if (!usage && l.startedAt !== null) return;
  let r: { type?: string; uuid?: string; timestamp?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> } };
  try { r = JSON.parse(line); } catch { return; } // a cut line of a crashed writer
  const ts = Date.parse(r.timestamp ?? "");
  if (isFinite(ts) && l.startedAt === null) l.startedAt = ts;
  const u = r.message?.usage, model = r.message?.model;
  if (r.type !== "assistant" || !u || !model || model === "<synthetic>" || !isFinite(ts)) return;
  // One reply is written once per content block, each time with the reply's whole usage: counted once.
  const key = r.message?.id ?? r.uuid ?? line, had = l.replies.get(key);
  const now: Reply = { ts: had?.ts ?? ts, model, input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens) };
  if (!had || now.output >= had.output) l.replies.set(key, now);
}

async function refresh(path: string, l: Ledger): Promise<void> {
  for (const f of [path, ...subagentFiles(path.replace(/\.jsonl$/, ""))]) {
    let st = l.files.get(f);
    if (!st) l.files.set(f, (st = newState()));
    try { if (statSync(f).size === st.at) continue; } catch { continue; } // removed since the listing
    // A shortened file (delete-from-here) is read again from its start; what was spent stays counted.
    await readAppended(f, st, (line) => take(l, line), () => {});
  }
}

export async function chatReplies(path: string): Promise<{ replies: Reply[]; startedAt: number | null }> {
  const l = ledgers.get(path) ?? { files: new Map(), replies: new Map(), startedAt: null, busy: Promise.resolve() };
  ledgers.delete(path); ledgers.set(path, l);
  while (ledgers.size > KEPT) ledgers.delete(ledgers.keys().next().value!);
  l.busy = l.busy.catch(() => {}).then(() => refresh(path, l));
  await l.busy;
  return { replies: [...l.replies.values()], startedAt: l.startedAt };
}
