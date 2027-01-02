// The subagents a chat runs inside itself (the Agent tool, workflow agents), for the chat map: which are
// running or just ended, and the last lines of each. Their folder is read behind the polls, each
// transcript's appended bytes only.
import { readdir, readFile, stat } from "fs/promises";
import { dirname, join } from "path";
import type { AppEvent } from "./app-runner";
import { tailRows, type LineKind } from "./chat-tail.ts";
import { touchesIn, type Touch } from "./map-scan.ts";
import { behind, failed } from "./map-run.ts";
import { scanParent } from "./spawned.ts";
import { newState, readAppended, type ReadState } from "./transcript-lines.ts";
import { HIDDEN_STRIP, shortTitle } from "./user-rows.ts";

// key: what /app/api/spawned/transcript takes for it.
export type Inner = { agent: string; key: string; label: string; model: string; startedAt: number; at: number; endedAt?: number; lines: string[]; ops: LineKind[]; touches: Touch[]; cwd: string | null };

const EVERY_MS = 2000, QUIET_MS = 15 * 60_000, UNUSED_MS = 10 * 60_000, EVENTS_KEPT = 200, TOUCHES_KEPT = 60, LINES = 48; // lines: as many as a large window shows (app-server.ts cuts)
export const LINGER_MS = 10 * 60_000; // an ended one stays this long, dim: long enough to see its result come in

type Agent = { st: ReadState; events: AppEvent[]; touches: Touch[]; model: string; cwd: string | null; asked: string; ended: boolean };
const newAgent = (): Agent => ({ st: newState(), events: [], touches: [], model: "", cwd: null, asked: "", ended: false });

// One transcript line of an agent, into the events a chat's tail is made of. It has ended when its last
// word is a reply that ends its turn.
export function agentLine(a: Agent, line: string): void {
  let row: { type?: string; cwd?: string; message?: { model?: string; stop_reason?: string | null; content?: unknown } };
  try { row = JSON.parse(line); }
  catch (e) { console.error("[map-inner] line not read:", (e as Error).message); return; }
  if (row.type !== "user" && row.type !== "assistant") return;
  a.cwd = row.cwd ?? a.cwd;
  const content = row.message?.content;
  const blocks = (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []) as { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown }[];
  if (row.type === "user") {
    a.ended = false;
    const text = blocks.map((b) => (b.type === "text" ? b.text ?? "" : "")).join("").replace(HIDDEN_STRIP, "").trim();
    if (text && !text.startsWith("<")) { a.asked ||= shortTitle(text); a.events.push({ t: "user", text }); }
  } else {
    a.model = row.message?.model || a.model;
    a.ended = row.message?.stop_reason === "end_turn";
    for (const b of blocks) {
      if (b.type === "text" && b.text) a.events.push({ t: "text", text: b.text });
      else if (b.type === "thinking" && b.thinking) a.events.push({ t: "thinking", text: b.thinking });
      else if (b.type === "tool_use" && b.id && b.name) a.events.push({ t: "tool_use", id: b.id, name: b.name, input: b.input });
    }
    a.touches = [...a.touches, ...touchesIn(line)].slice(-TOUCHES_KEPT);
  }
  if (a.events.length > EVENTS_KEPT) a.events.splice(0, a.events.length - EVENTS_KEPT);
}

const names = async (dir: string): Promise<string[]> => {
  try { return await readdir(dir); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; } // unreadable is not empty: the last list stays
};
const optional = async (path: string): Promise<string> => {
  try { return await readFile(path, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") failed("map-inner", path, (e as Error).message); return ""; }
};

// The running and just ended agents of the chat whose transcript is `path`.
async function readInner(path: string, chat: string, agents: Map<string, Agent>, now: number): Promise<Inner[]> {
  const top = join(dirname(path), chat, "subagents");
  const runs = (await names(join(top, "workflows"))).map((run) => ({ dir: join(top, "workflows", run), run }));
  const out: Inner[] = [];
  let parent: Awaited<ReturnType<typeof scanParent>> | null = null;
  for (const { dir, run } of [{ dir: top, run: "" }, ...runs]) {
    let journal: string | null = null;
    for (const file of await names(dir)) {
      const agent = /^agent-([A-Za-z0-9]{4,64})\.jsonl$/.exec(file)?.[1];
      if (!agent) continue;
      const transcript = join(dir, file);
      let mtime: number;
      try { mtime = (await stat(transcript)).mtimeMs; } catch { continue; } // removed while listing
      if (now - mtime > QUIET_MS) { agents.delete(agent); continue; } // over, or its process is gone
      const a = agents.get(agent) ?? newAgent();
      agents.set(agent, a);
      try { await readAppended(transcript, a.st, (l) => agentLine(a, l), () => Object.assign(a, { ...newAgent(), st: a.st })); }
      catch (e) { failed("map-inner", transcript, (e as Error).message); continue; }
      // the ends that its own transcript does not say: a notification to the parent (stopped, failed), a workflow's journal
      parent ??= await scanParent(path);
      if (run) journal ??= await optional(join(dir, "journal.jsonl"));
      const told = parent.notifs.get(agent);
      const over = told && !/^(running|in_progress)$/i.test(told.status) && mtime <= told.ts + 5000; // written later: resumed
      const done = !!journal && journal.split("\n").some((l) => l.includes(`"agentId":"${agent}"`) && l.includes('"type":"result"'));
      const endedAt = a.ended || done ? mtime : over ? told.ts : undefined;
      if (endedAt !== undefined && now - endedAt > LINGER_MS) continue;
      let meta: { description?: unknown } = {}, startedAt = mtime;
      const side = join(dir, `agent-${agent}.meta.json`), raw = await optional(side);
      if (raw) {
        try { meta = JSON.parse(raw); startedAt = (await stat(side)).mtimeMs; }
        catch (e) { failed("map-inner", side, (e as Error).message); }
      }
      const tail = tailRows(a.events, LINES);
      out.push({
        agent, key: run ? `wf:${run}:${agent}` : `sub:${agent}`, label: String(meta.description || a.asked || "Subagent"), model: a.model,
        startedAt: Math.round(startedAt), at: Math.round(mtime), ...(endedAt === undefined ? {} : { endedAt: Math.round(endedAt) }),
        lines: tail.lines, ops: tail.ops, touches: a.touches, cwd: a.cwd,
      });
    }
  }
  return out.sort((a, b) => a.startedAt - b.startedAt);
}

export function innerStore(clock: () => number = Date.now) {
  const chats = new Map<string, { source: ReturnType<typeof behind<Inner[]>>; used: number }>();
  return {
    // Starts the read that is due; never waits. `first`: only until the chat has been read once.
    read(chat: string, path: string): Promise<void> | null {
      const now = clock();
      for (const [other, old] of chats) if (now - old.used > UNUSED_MS) chats.delete(other);
      let k = chats.get(chat);
      if (!k) {
        const agents = new Map<string, Agent>();
        chats.set(chat, (k = { source: behind(EVERY_MS, () => readInner(path, chat, agents, clock()), clock, `map-inner ${chat}`), used: now }));
      }
      k.used = now;
      k.source.poke();
      return k.source.get() === undefined ? k.source.first() : null;
    },
    list: (chat: string, now = clock()): Inner[] => (chats.get(chat)?.source.get() ?? []).filter((a) => a.endedAt === undefined || now - a.endedAt <= LINGER_MS),
  };
}
