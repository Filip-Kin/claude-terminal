// The `chats` MCP server: every /app chat, Claude or a model provider's, can list the running chats,
// start one on any model and ask one a question. One server per chat (the handlers know the caller),
// given to Claude chats in process and to provider chats through mcp-bridge.ts. What needs the app's
// state (titles, models, plans, rations, starting a chat) is the host app-server.ts registers.
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AppEvent, Conversation } from "./app-runner.ts";
import { FROM_CHAT_RE } from "./user-rows.ts";

export type ChatRow = { id: string; title: string; provider: string; model: string; busy: boolean; waiting: boolean; cwd: string; name: string | null };
export type ChatModel = { id: string; label: string; provider: string };
export type SpawnRequest = { prompt: string; model: string; name?: string; cwd: string; onCreated: (conv: Conversation) => void };
export interface ChatsHost {
  list(): Promise<ChatRow[]>;
  open(): Conversation[]; // the running chats, oldest first
  title(conv: Conversation): Promise<string>;
  models(): Promise<ChatModel[]>;
  spawn(o: SpawnRequest): Promise<{ id: string; name: string } | { error: string }>;
  refusal(conv: Conversation): string | null; // why a message to this chat would not run
}
let host: ChatsHost | null = null;
export function setChatsHost(h: ChatsHost): void { host = h; }

// The first line of a message one chat sends another. It is what the target's notice shows.
export const fromChat = (title: string, message: string): string => `From chat "${title}": ${message}`;
const DEFAULT_TIMEOUT_S = 600, MAX_TIMEOUT_S = 3600, KEPT_REPLIES = 5;

export type Reply = { ok: boolean; text: string };
type Exchange = { targetId: string; name: string | null; title: string; reply: Promise<Reply> };

// #region one turn's reply
// The final assistant text of the turn that starts next: what follows its last tool call. Subscribe
// before the turn is started.
export function turnReply(target: Conversation): Promise<Reply> {
  return new Promise((resolve) => {
    const blocks = new Map<string, string>();
    const joined = () => [...blocks.values()].map((t) => t.trim()).filter(Boolean).join("\n\n");
    let earlier = "", note = "", failed = false, ending = false;
    const off = target.onEvent((e: AppEvent) => {
      if (e.t === "text_delta") blocks.set(e.bid ?? "", (blocks.get(e.bid ?? "") ?? "") + e.text);
      else if (e.t === "tool_start") { earlier = joined() || earlier; blocks.clear(); }
      else if (e.t === "error") { note = e.message; failed = true; }
      else if (e.t === "notice" && (e.kind === "info" || e.kind === "error") && !FROM_CHAT_RE.test(e.text)) note = e.text;
      else if (e.t === "plan_reauth") { note = `${e.name}: sign-in needed`; failed = true; }
      else if (e.t === "result") failed ||= e.subtype !== "success";
      // idle comes just before the turn's result event, in the same tick
      if (!ending && (e.t === "closed" || (e.t === "status" && e.phase === "idle"))) {
        ending = true;
        setTimeout(() => {
          off();
          const text = joined() || earlier;
          if (text && !failed) resolve({ ok: true, text });
          else resolve({ ok: false, text: [text, note || (failed ? "Turn failed" : "No reply")].filter(Boolean).join("\n") });
        }, 0);
      }
    });
  });
}

// Resolves when the chat can take a message as its own turn.
function whenFree(target: Conversation): Promise<void> {
  const free = () => target.isClosed() || (!target.midTurn && target.heldMessages().length === 0);
  if (free()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = target.onEvent((e) => {
      if (e.t === "status" || e.t === "closed") setTimeout(() => { if (free()) { off(); resolve(); } }, 0);
    });
  });
}

// One queue per target: each message gets a turn of its own, so each asker gets its own answer.
const tails = new Map<string, Promise<unknown>>();
function queueTurn(targetId: string, reply: Promise<Reply>): void {
  const tail: Promise<void> = reply.then(() => {}, () => {}).then(() => { if (tails.get(targetId) === tail) tails.delete(targetId); });
  tails.set(targetId, tail);
}
function deliver(target: Conversation, text: string): Promise<Reply> {
  const reply = (tails.get(target.id) ?? Promise.resolve()).then(async (): Promise<Reply> => {
    await whenFree(target);
    if (target.isClosed()) return { ok: false, text: "Chat closed" };
    const refusal = host?.refusal(target); // a ration can run out while the message waits
    if (refusal) return { ok: false, text: refusal };
    const turn = turnReply(target);
    target.send(text, undefined, false, undefined, true);
    return turn;
  }).catch((e: unknown): Reply => {
    console.error(`[chats] delivery to ${target.id} failed:`, e);
    return { ok: false, text: `Not delivered: ${e instanceof Error ? e.message : String(e)}` };
  });
  queueTurn(target.id, reply);
  return reply;
}
// #endregion

// #region who waits on whom
// caller id -> target id -> open waits. A wait that would close a loop is refused.
const waits = new Map<string, Map<string, number>>();
function waitsOn(from: string, to: string, seen = new Set<string>()): boolean {
  if (from === to) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return [...(waits.get(from)?.keys() ?? [])].some((next) => waitsOn(next, to, seen));
}
function addWait(from: string, to: string, n: number): void {
  const m = waits.get(from) ?? new Map<string, number>();
  const left = (m.get(to) ?? 0) + n;
  if (left > 0) m.set(to, left); else m.delete(to);
  if (m.size) waits.set(from, m); else waits.delete(from);
}
// Replies not yet handed to their asker (a wait that timed out or was stopped).
const pending = new Map<string, Exchange[]>();
function keep(callerId: string, ex: Exchange): void {
  pending.set(callerId, [...(pending.get(callerId) ?? []), ex].slice(-KEPT_REPLIES));
}
function drop(callerId: string, ex: Exchange): void {
  const left = (pending.get(callerId) ?? []).filter((x) => x !== ex);
  if (left.length) pending.set(callerId, left); else pending.delete(callerId);
}

type Answer = { content: { type: "text"; text: string }[]; isError?: boolean };
const say = (text: string): Answer => ({ content: [{ type: "text", text }] });
const refuse = (text: string): Answer => ({ content: [{ type: "text", text }], isError: true });

// Waits for one reply. Ends early when the time is up or the asking turn is stopped; the reply is then
// kept for a later ask_chat with an empty message.
async function await_(caller: Conversation, ex: Exchange, timeoutS: number, signal: AbortSignal | undefined): Promise<Answer> {
  const callerId = caller.id;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let off = () => {};
  let stop: () => void = () => {};
  addWait(callerId, ex.targetId, 1);
  try {
    const early = new Promise<null>((resolve) => {
      stop = () => resolve(null);
      timer = setTimeout(stop, timeoutS * 1000);
      signal?.addEventListener("abort", stop, { once: true });
      off = caller.onEvent((e) => { if (e.t === "closed" || (e.t === "status" && e.phase === "idle")) stop(); });
    });
    const r = await Promise.race([ex.reply, early]);
    if (!r) return say(`Still working: "${ex.title}" (${ex.targetId}). ask_chat with an empty message returns the reply.`);
    drop(callerId, ex);
    return r.ok ? say(r.text) : refuse(r.text);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    off();
    addWait(callerId, ex.targetId, -1);
  }
}
const LOOP = "Refused: that chat is waiting on this one";
// #endregion

// #region the tools
const running = (ref: string): Conversation | undefined => {
  const open = host?.open() ?? [];
  return open.find((c) => c.id === ref) ?? [...open].reverse().find((c) => c.spawnName === ref);
};
const clean = (title: string): string => title.replace(/^(?:From chat "[^"]*": )+/, "").replace(/"/g, "'").replace(/\s+/g, " ").trim().slice(0, 60) || "Chat";
const signalOf = (extra: unknown): AbortSignal | undefined => (extra as { signal?: AbortSignal } | undefined)?.signal;
const timeoutArg = z.number().positive().max(MAX_TIMEOUT_S).optional().describe(`Seconds to wait for the reply (default ${DEFAULT_TIMEOUT_S})`);

export async function listChats(caller: Conversation): Promise<Answer> {
  if (!host) return refuse("Chats unavailable");
  const rows = await host.list();
  return say(JSON.stringify({ chats: rows.map((r) => (r.id === caller.id ? { ...r, you: true } : r)), models: await host.models() }));
}

export async function spawnChatTool(caller: Conversation, a: { model: string; prompt: string; name?: string; cwd?: string; wait?: boolean; timeout_s?: number }, signal?: AbortSignal): Promise<Answer> {
  if (!host) return refuse("Chats unavailable");
  const prompt = a.prompt.trim(), name = a.name?.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  if (!prompt) return refuse("Empty prompt");
  if (name && running(name)?.spawnName === name) return refuse(`Name in use: ${name}`);
  const brief = fromChat(clean(await host.title(caller)), prompt);
  let ex: Exchange | undefined;
  const made = await host.spawn({
    prompt: brief, model: a.model, name, cwd: a.cwd || caller.cwd,
    // before the chat runs, so no event of its first turn is missed
    onCreated: (conv) => {
      const reply = turnReply(conv);
      queueTurn(conv.id, reply);
      ex = { targetId: conv.id, name: conv.spawnName ?? null, title: clean(prompt), reply };
    },
  });
  if ("error" in made || !ex) return refuse("error" in made ? made.error : "Chat not started");
  ex.name = made.name;
  keep(caller.id, ex);
  const head = { id: made.id, name: made.name, title: ex.title };
  if (!a.wait) return say(JSON.stringify(head));
  const r = await await_(caller, ex, a.timeout_s ?? DEFAULT_TIMEOUT_S, signal);
  return { ...r, content: [{ type: "text", text: `${JSON.stringify(head)}\n\n${r.content[0].text}` }] };
}

export async function askChat(caller: Conversation, a: { chat: string; message?: string; timeout_s?: number }, signal?: AbortSignal): Promise<Answer> {
  if (!host) return refuse("Chats unavailable");
  const ref = a.chat.trim(), message = (a.message ?? "").trim(), timeout = a.timeout_s ?? DEFAULT_TIMEOUT_S;
  const target = running(ref);
  if (target === caller || ref === caller.id) return refuse("A chat cannot ask itself");
  if (!message) {
    const ex = (pending.get(caller.id) ?? []).find((x) => x.targetId === (target?.id ?? ref) || x.name === ref);
    if (!ex) return refuse(`No reply pending from "${ref}"`);
    if (waitsOn(ex.targetId, caller.id)) return refuse(LOOP);
    return await_(caller, ex, timeout, signal);
  }
  if (!target) return refuse(`No running chat "${ref}"`);
  const from = clean(await host.title(caller)), to = clean(await host.title(target));
  const refusal = host.refusal(target);
  if (refusal) return refuse(refusal);
  // check and register in one tick, so two chats asking each other cannot both pass
  if (waitsOn(target.id, caller.id)) return refuse(LOOP);
  const ex: Exchange = { targetId: target.id, name: target.spawnName ?? null, title: to, reply: deliver(target, fromChat(from, message)) };
  keep(caller.id, ex);
  return await_(caller, ex, timeout, signal);
}

export function chatsServer(caller: Conversation) {
  return createSdkMcpServer({
    name: "chats",
    tools: [
      tool(
        "list_chats",
        "List the running chats of this app (every model provider; yours is marked `you`) and the model ids spawn_chat accepts.",
        {},
        async () => listChats(caller),
      ),
      tool(
        "spawn_chat",
        "Start a new chat on any model (a Claude alias or id, or another provider's model id such as a gemini-* one; list_chats names them). The user sees it in the chat list and can open it. Use wait:true to get its first reply back, for example to ask another model for input. The new chat sees nothing of this one: put everything it needs in the prompt.",
        {
          model: z.string().describe("Model id"),
          prompt: z.string().describe("The first message: the whole task or question"),
          name: z.string().optional().describe("Short name to address it by later"),
          cwd: z.string().optional().describe("Working directory (default: this chat's)"),
          wait: z.boolean().optional().describe("Wait for the first reply and return it"),
          timeout_s: timeoutArg,
        },
        async (a, extra) => spawnChatTool(caller, a, signalOf(extra)),
      ),
      tool(
        "ask_chat",
        "Send a message to another running chat and wait for its answer: the final text of the turn your message starts. A busy chat takes it after its current turn. If the wait times out, call again with an empty message to get the reply.",
        {
          chat: z.string().describe("Chat id or spawn name from list_chats"),
          message: z.string().optional().describe("Empty: fetch the reply of an earlier message that timed out"),
          timeout_s: timeoutArg,
        },
        async (a, extra) => askChat(caller, a, signalOf(extra)),
      ),
    ],
  });
}
// #endregion

export const CHATS_PROMPT = [
  "",
  "- mcp__chats__list_chats, mcp__chats__spawn_chat, mcp__chats__ask_chat: the chats of this app on every",
  "  model. When the user wants another model's input (\"ask Gemini about X\"), call spawn_chat with that",
  "  model and wait:true, then report its answer as that model's.",
  "- A message that starts with `From chat \"...\":` comes from another chat, not from the user. Answer it",
  "  in your reply: your final text is returned to that chat. Do not call ask_chat back to it.",
].join("\n");
