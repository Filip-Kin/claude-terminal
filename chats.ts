// The `chats` MCP server: every /app chat, Claude or a model provider's, can list the running chats,
// start one on any model and send one a message. Nothing waits: an answer is a message too (Filip,
// 2026-12-25: two chats that waited on each other could not talk). One server per chat (the handlers know the caller),
// given to Claude chats in process and to provider chats through mcp-bridge.ts. What needs the app's
// state (titles, models, plans, rations, starting a chat) is the host app-server.ts registers.
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { Conversation } from "./app-runner.ts";
import { KINDS, SINCE, cancelTrigger, myUsage, noteStarted, setTrigger } from "./self-usage.ts";

export type ChatRow = { id: string; title: string; provider: string; model: string; busy: boolean; waiting: boolean; cwd: string; name: string };
export type ChatModel = { id: string; label: string; provider: string };
export type SpawnRequest = { prompt: string; model: string; name?: string; cwd: string };
export interface ChatsHost {
  list(): Promise<ChatRow[]>;
  open(): Conversation[]; // the running chats, oldest first
  names(): Record<string, string>; // chat id -> the name it chose, kept over restarts
  setName(id: string, name: string): void;
  models(): Promise<ChatModel[]>;
  spawn(o: SpawnRequest): Promise<{ id: string; name: string } | { error: string }>;
  refusal(conv: Conversation): string | null; // why a message to this chat would not run
  // Reopens a chat that was closed (30 idle minutes, a restart) with this message; null: no such chat.
  wake(ref: string, text: string): Promise<{ conv: Conversation } | { error: string } | null>;
}
let host: ChatsHost | null = null;
export function setChatsHost(h: ChatsHost): void { host = h; }

// #region names
// A chat's address: its uuid, or its name. The name never changes and no two chats share one: a started
// chat's spawn name, else the one it chose for itself, else provider and id. Titles are for the person:
// they change and can repeat.
export const chatName = (c: Conversation): string => c.spawnName ?? host?.names()[c.id] ?? `${c.providerId()}-${c.id.slice(0, 8)}`;
const NAME_RE = /^[a-z][a-z0-9-]{2,31}$/;
// The caller names itself with its first message. Later or for a started chat: the name it has stays.
function takeName(caller: Conversation, as: string | undefined): string | null {
  const name = as?.trim().toLowerCase();
  if (!name || !host || caller.spawnName || host.names()[caller.id]) return null;
  if (!NAME_RE.test(name)) return "Name: 3 to 32 of a-z, 0-9 and -";
  if (running(name) || Object.values(host.names()).includes(name)) return `Name in use: ${name}`;
  host.setName(caller.id, name);
  return null;
}
// #endregion

// The first line of a message one chat sends another. It is what the target's notice shows.
export const fromChat = (name: string, message: string): string => `From chat "${name}": ${message}`;
// The last line of it: where an answer goes. The model reads it at the moment it has to choose. The id
// and not the name: it is valid for as long as the chat exists.
const toSender = (id: string): string => `\n\n[Sent by another chat. Only the user reads what you write here. Send your answer or result to that chat with message_chat, chat "${id}".]`;

type Answer = { content: { type: "text"; text: string }[]; isError?: boolean };
const say = (text: string): Answer => ({ content: [{ type: "text", text }] });
const refuse = (text: string): Answer => ({ content: [{ type: "text", text }], isError: true });

// #region limits and failures
// Two chats can thank each other for ever, on the person's plan: a cap per pair, both directions.
export const PAIR_MAX = 60, PAIR_MS = 60 * 60_000;
const sent = new Map<string, number[]>();
function pairFull(a: string, b: string, now = Date.now()): boolean {
  const key = [a, b].sort().join(" "), recent = (sent.get(key) ?? []).filter((t) => now - t < PAIR_MS);
  const full = recent.length >= PAIR_MAX;
  sent.set(key, full ? recent : [...recent, now]);
  return full;
}
// The sender does not wait, so a turn that breaks on its message is reported to it: else it would
// expect an answer that never comes. `turns`: 2 when the message runs after the turn in progress.
function reportFailure(caller: Conversation, target: Conversation, turns = 1): void {
  let left = turns, note = "";
  const end = (why: string) => {
    off();
    if (why) caller.send(fromChat(chatName(target), `no answer yet, its turn stopped: ${why}`), undefined, false, undefined, true);
  };
  const off = target.onEvent((e) => {
    if (e.t === "error") note = e.message;
    else if (e.t === "notice" && e.kind === "error") note = e.text;
    else if (e.t === "plan_reauth") end(`${e.name}: sign-in needed`);
    else if (e.t === "closed") end(note);
    else if (e.t === "result") { if (--left > 0) note = ""; else end(e.subtype === "success" ? "" : e.error || note || "not finished"); }
    // refused before it ran (no plan, a terminal holds it): an error and idle, no result
    else if (e.t === "status" && e.phase === "idle" && note && left === 1) { const why = note; setTimeout(() => { if (left === 1) { left = 0; end(why); } }, 0); }
  });
}
// #endregion

// #region the tools
function running(ref: string): Conversation | undefined {
  const open = host?.open() ?? [];
  return open.find((c) => c.id === ref) ?? [...open].reverse().find((c) => chatName(c) === ref || `${c.providerId()}-${c.id.slice(0, 8)}` === ref);
}
const asArg = z.string().optional().describe("With your first message: a short name for yourself that says what you do, such as field-poet. It stays. Leave it out if list_chats shows you a name already");
export async function listChats(caller: Conversation): Promise<Answer> {
  if (!host) return refuse("Chats unavailable");
  const rows = await host.list();
  return say(JSON.stringify({ chats: rows.map((r) => (r.id === caller.id ? { ...r, you: true } : r)), models: await host.models() }));
}

export async function spawnChatTool(caller: Conversation, a: { model: string; prompt: string; name?: string; cwd?: string; as?: string }): Promise<Answer> {
  if (!host) return refuse("Chats unavailable");
  const prompt = a.prompt.trim(), name = a.name?.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  const badName = takeName(caller, a.as);
  if (badName) return refuse(badName);
  if (!prompt) return refuse("Empty prompt");
  if (name && (running(name) || Object.values(host.names()).includes(name))) return refuse(`Name in use: ${name}`);
  const made = await host.spawn({ prompt: fromChat(chatName(caller), prompt) + toSender(caller.id), model: a.model, name, cwd: a.cwd || caller.cwd });
  if ("error" in made) return refuse(made.error);
  noteStarted(caller.id, made.id);
  const conv = running(made.id);
  if (conv) reportFailure(caller, conv);
  return say(`Started "${made.name}" (${made.id}). ${LATER}`);
}

const LATER = "Its answer arrives here as a new message: do not wait or poll for it.";
// The target gets it now, inside the turn it is running where its engine takes one there (Claude), else
// as its next turn. The sender goes on; an answer comes back the same way.
export async function messageChat(caller: Conversation, a: { chat: string; message: string; as?: string }): Promise<Answer> {
  if (!host) return refuse("Chats unavailable");
  const ref = a.chat.trim(), message = a.message.trim();
  const badName = takeName(caller, a.as);
  if (badName) return refuse(badName);
  if (!message) return refuse("Empty message");
  const text = fromChat(chatName(caller), message) + toSender(caller.id), target = running(ref);
  if (target === caller) return refuse("A chat cannot message itself");
  if (!target) {
    const woken = await host.wake(ref, text);
    if (!woken) return refuse(`No chat "${ref}"`);
    if ("error" in woken) return refuse(woken.error);
    reportFailure(caller, woken.conv);
    return say(`Delivered to "${chatName(woken.conv)}". It was closed and starts on it now. ${LATER}`);
  }
  const refusal = host.refusal(target);
  if (refusal) return refuse(refusal);
  if (pairFull(caller.id, target.id)) return refuse(`Refused: ${PAIR_MAX} messages between these chats in an hour`);
  const busy = target.midTurn, folds = target.providerId() === "claude";
  reportFailure(caller, target, busy && !folds ? 2 : 1);
  target.send(text, undefined, false, undefined, true);
  const when = !busy ? "It starts on it now" : folds ? "It is busy and reads it during its turn" : "It is busy and reads it after its turn";
  return say(`Delivered to "${chatName(target)}". ${when}. ${LATER}`);
}

export function chatsServer(caller: Conversation) {
  return createSdkMcpServer({
    name: "chats",
    tools: [
      tool(
        "list_chats",
        "List the running chats of this app (every model provider; yours is marked `you`; `name` or `id` is the address, `title` is for the user) and the model ids spawn_chat accepts.",
        {},
        async () => listChats(caller),
      ),
      tool(
        "spawn_chat",
        "Start a new chat on any model (a Claude alias or id, or another provider's model id such as a gemini-* one; list_chats names them). The user sees it in the chat list and can open it. It returns at once; the new chat sends its answer or result here as a message. The new chat sees nothing of this one: put everything it needs in the prompt.",
        {
          model: z.string().describe("Model id"),
          prompt: z.string().describe("The first message: the whole task or question"),
          name: z.string().optional().describe("Short name to address it by later"),
          cwd: z.string().optional().describe("Working directory (default: this chat's)"),
          as: asArg,
        },
        async (a) => spawnChatTool(caller, a),
      ),
      tool(
        "message_chat",
        "Send a message to another chat and go on: the way to ask a chat something, talk or work with it. It arrives now, also when that chat is busy or closed. An answer, if it sends one, arrives here as a new message, so end your turn when you have nothing else to do.",
        {
          chat: z.string().describe("Name or id from list_chats"),
          message: z.string().describe("The message"),
          as: asArg,
        },
        async (a) => messageChat(caller, a),
      ),
      tool(
        "my_usage",
        "What this conversation has used: the time, when it and the current turn started, its tokens (subagents and chats it started included), its share of the 5-hour and weekly limits, how much of each limit all chats together have used, your armed triggers, and the memory in use against the limit all chats share. The share is an estimate, given with its range.",
        {},
        async () => myUsage(caller),
      ),
      tool(
        "set_trigger",
        "Set a trigger for yourself: when it is reached you get a message, in the middle of a running turn or as a new turn when you are idle, also after a restart. It fires once and stops nothing: what to do then is up to you. Set one for each budget or deadline the user gives you (\"up to 5% of the week\", \"45 minutes\"), or to look at something later.",
        {
          when: z.enum(KINDS).describe("tokens: new input + output, cached re-reads not counted. week / five_hour: percent of that limit this conversation has used (estimate). plan_week / plan_five_hour: percent used in total by all chats. minutes: time passed. clock: a time of day"),
          value: z.union([z.number(), z.string()]).describe("The number, e.g. 200000 tokens, 5 for 5%, 45 minutes; for clock HH:MM in the user's zone, or an ISO time with offset"),
          since: z.enum(SINCE).optional().describe("Count from the start of this turn (default), of the chat, or from now. Not for clock and plan_*"),
          provider: z.string().optional().describe("Whose limit, e.g. claude or gemini (default: yours)"),
          note: z.string().optional().describe("Given back to you when it fires: what to do then"),
        },
        async (a) => setTrigger(caller, a),
      ),
      tool("cancel_trigger", "Cancel one of your triggers (my_usage lists them).", { id: z.string() }, async (a) => cancelTrigger(caller, a.id)),
    ],
  });
}
// #endregion

export const CHATS_PROMPT = [
  "",
  "- mcp__chats__list_chats, mcp__chats__spawn_chat, mcp__chats__message_chat: the chats of this app on",
  "  every model. What you write as your reply is read by the user only; another chat gets only what you",
  "  send with these tools. Nothing waits for an answer: it arrives as a new message, so go on, or end your",
  "  turn. When the user wants another model's input (\"ask Gemini about X\"), call spawn_chat with that",
  "  model, and when its answer arrives report it as that model's.",
  "- A message that starts with `From chat \"...\":` comes from another chat, not from the user. Answer it",
  "  with message_chat, to the id in its last line. Send no message that only thanks or confirms.",
  "- mcp__chats__my_usage, mcp__chats__set_trigger, mcp__chats__cancel_trigger: what this conversation has",
  "  used (time, tokens, share of the limits, memory) and triggers that wake you at a use, a time passed or a clock",
  "  time. When the user gives you a budget or a deadline, set a trigger for it at once.",
].join("\n");
