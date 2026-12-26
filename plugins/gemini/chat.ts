// One /app chat on Gemini: the ProviderQuery the core drives like the Agent SDK. ACP session/update
// notifications from `agy acp` become SDK messages, and each finished block goes into a Claude-format
// transcript.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import type { ProviderQuery, ProviderQueryArgs, GateAgent, GateCall } from "../../plugins";
import { AcpClient, RpcError, arr, obj, str, type Json } from "./acp";
import { chatDir, dropChatDir, signedIn, skillsDir, type AuthDeps, type Env, type HttpServer } from "./auth";
import { openBridge } from "./hook-bridge";
import { FIELD, longWords, shorten } from "./long-message";
import { copyUpTo, lastPoint, pointRow, stepOf } from "./history";
import { subagentUsage, toolRecord } from "./record";
import { Subagents, logOf, readSteps } from "./subagents";

export type ChatDeps = {
  auth: AuthDeps;
  onModels: (home: string | null, models: unknown) => void;
  stateDir: string;
  log: (...a: unknown[]) => void;
  startTimeoutMs: number;
  heartbeatMs: number;
  modelRetries: number;
  subagentPollMs?: number;
};

type Msg = Record<string, unknown>;
type Block = { type: "text"; text: string } | { type: "thinking"; thinking: string };
type Tool = { id: string; name: string; done: boolean; call: GateCall };
type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; output_tokens_details: { thinking_tokens: number } };

export const childEnv = (env: Env, retries: number): Env => ({ ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true", AGY_CLI_MODEL_API_MAX_RETRIES: String(retries) });
export const acpArgs = (geminiDir: string): string[] => ["--gemini-dir", geminiDir, "--disable-telemetry"];
export const INIT = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } };

// #region mapping
// The plan also serves Claude and GPT models. Their ids get an `agy-` prefix so none of them reads as
// one of the app's own Claude models (the usage side tells providers apart by the id).
export const appId = (agyId: string): string => (agyId.startsWith("gemini-") ? agyId : `agy-${agyId}`);
export const agyId = (id: string): string => (id.startsWith("agy-") ? id.slice(4) : id);
const stripMeta = (a: Json): Json => { const { toolSummary: _s, toolAction: _a, ...rest } = a; return rest; };

// agy's own words: "set to 500 for commands intended to run in the background". agy holds the turn open for
// such a command, minutes or hours, unless IsDaemon is set: the app sets it, so the turn ends as Claude's does,
// and agy starts a turn by itself when the command ends.
const inBackground = (a: Json): boolean => a.IsDaemon === true || (typeof a.WaitMsBeforeAsync === "number" && a.WaitMsBeforeAsync <= 500);

// An agy tool call -> the Claude name and input the chat already has cards for. MCP tools are either
// eager (mcp_<server>_<tool>) or lazy (call_mcp_tool).
export function chatTool(name: string, raw: Json, servers: string[]): { name: string; input: Json } {
  const a = stripMeta(raw);
  if (name === "call_mcp_tool") return { name: `mcp__${str(a.ServerName)}__${str(a.ToolName)}`, input: obj(a.Arguments) };
  const server = [...servers].sort((x, y) => y.length - x.length).find((s) => name.startsWith(`mcp_${s}_`));
  if (server) return { name: `mcp__${server}__${name.slice(server.length + 5)}`, input: a };
  switch (name) {
    case "search_web": return { name: "WebSearch", input: { query: str(a.query) } };
    case "run_command": return { name: "Bash", input: { command: str(a.CommandLine), ...(str(raw.toolSummary) ? { description: str(raw.toolSummary) } : {}), ...(inBackground(a) ? { run_in_background: true } : {}) } };
    case "read_file": {
      const skill = /\/config\/skills\/([^/]+)\/SKILL\.md$/.exec(str(a.Path))?.[1]; // how agy loads a skill
      if (skill) return { name: "Skill", input: { skill } };
      return { name: "Read", input: { file_path: str(a.Path) } };
    }
    case "write_file": return { name: "Write", input: { file_path: str(a.Path), content: str(a.Content) } };
    case "edit_file": return { name: "Edit", input: { file_path: str(a.Path), ...(str(a.Target) ? { old_string: str(a.Target), new_string: str(a.Replacement) } : { edits: arr(a.Edits).map(obj).map((e) => ({ old_string: str(e.Target), new_string: str(e.Replacement) })) }) } };
    // the name and fields of Claude's subagent tool: the chat draws the same card
    case "invoke_subagent": return { name: "Agent", input: { description: str(a.Role), subagent_type: str(a.TypeName), prompt: str(a.Prompt), model: str(a.Model) || "inherit" } };
    case "send_message": return { name: "SendMessage", input: { to: str(a.Recipient), message: str(a.Message) } };
    default: return { name, input: a };
  }
}
// The other way, for an input a hook changed: the fields of agy's call that differ.
export function agyInput(name: string, raw: Json, was: Json, now: Json): Json {
  const FIELDS: Record<string, Record<string, string>> = {
    search_web: { query: "query" }, run_command: { command: "CommandLine", description: "toolSummary" }, read_file: { file_path: "Path" },
    write_file: { file_path: "Path", content: "Content" }, edit_file: { file_path: "Path", old_string: "Target", new_string: "Replacement" },
    invoke_subagent: { description: "Role", subagent_type: "TypeName", prompt: "Prompt" }, send_message: { to: "Recipient", message: "Message" },
  };
  if (name === "call_mcp_tool") return { Arguments: now };
  const fields = FIELDS[name], out: Json = {};
  for (const [k, v] of Object.entries(now)) {
    if (JSON.stringify(v) === JSON.stringify(was[k])) continue;
    if (name === "edit_file" && k === "edits") out.Edits = arr(v).map(obj).map((e) => ({ Target: e.old_string, Replacement: e.new_string }));
    else if (!fields) out[k] = v;
    else if (fields[k] && !(k !== "file_path" && name === "edit_file" && arr(raw.Edits).length)) out[fields[k]] = v;
  }
  return out;
}

// agy's kinds, with its own harmless tools (a checklist, MCP resource reads) put where they belong.
const KIND: Record<string, string> = { update_steps: "think", list_resources: "read", read_resource: "read" };
// The kinds ACP gives agy's tools, for a call its hook announces.
const HOOK_KIND: Record<string, string> = { run_command: "execute", call_mcp_tool: "execute", write_file: "edit", edit_file: "edit", read_file: "read", search_web: "search", ...KIND };
const toolKind = (u: Json): string => KIND[str(u.name)] ?? (str(u.kind) || "other");

function toolOutput(u: Json): string {
  const raw = u.rawOutput;
  if (typeof raw === "string") return raw;
  if (str(obj(raw).output)) return str(obj(raw).output);
  const text = arr(u.content).map(obj).map((c) => {
    if (c.type === "content") return str(obj(c.content).text);
    if (c.type === "diff") return `${str(c.path)}\n${str(c.newText)}`;
    return "";
  }).filter(Boolean).join("\n");
  return text || (raw === undefined ? "" : JSON.stringify(raw));
}

// ACP McpServer entries. In-process (type "sdk") servers never reach here: the core bridges them to http.
export function mcpForAcp(servers: Record<string, unknown>): Json[] {
  const pairs = (v: unknown) => Object.entries(obj(v)).map(([name, value]) => ({ name, value: String(value) }));
  const out: Json[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    const s = obj(raw);
    if (s.type === "http" || s.type === "sse") out.push({ type: s.type, name, url: str(s.url), headers: pairs(s.headers) });
    else if ((s.type === undefined || s.type === "stdio") && str(s.command)) out.push({ name, command: str(s.command), args: arr(s.args).map(String), env: pairs(s.env) });
  }
  return out;
}

// The app's bridged servers (http, from the core) go into the chat's mcp_config.json (auth.chatDir);
// the rest go over ACP.
const isApp = (name: string) => name === "app-ui" || name === "chats" || name === "terminal" || name.startsWith("plugin-");
export function splitServers(servers: Record<string, unknown>): { app: HttpServer[]; acp: Record<string, unknown> } {
  const app: HttpServer[] = [], acp: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(servers)) {
    const s = obj(raw);
    if (s.type === "http" && isApp(name)) app.push({ name, url: str(s.url), headers: Object.fromEntries(Object.entries(obj(s.headers)).map(([k, v]) => [k, String(v)])) });
    else acp[name] = raw;
  }
  return { app, acp };
}

function appendedPrompt(systemPrompt: string, app: HttpServer[]): string {
  if (!app.length) return systemPrompt;
  const ask = app.some((s) => s.name === "app-ui") ? " To ask the person a question, call ask_user on server app-ui, never ask_question." : "";
  return `${systemPrompt}\nIn this session call a tool written mcp__<server>__<tool> with call_mcp_tool (ServerName <server>, ToolName <tool>).${ask}`;
}

function promptBlocks(content: unknown): Json[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  const out: Json[] = [];
  for (const b of arr(content).map(obj)) {
    if (b.type === "text") out.push({ type: "text", text: str(b.text) });
    else if (b.type === "image" && str(obj(b.source).data)) out.push({ type: "image", mimeType: str(obj(b.source).media_type), data: str(obj(b.source).data) });
  }
  return out;
}

// "/compact" as agy takes it: the command first and nothing after it but the person's own words, since
// agy answers whatever follows. Null: another message. The app puts hidden blocks around a message.
export function compactCommand(content: unknown): string | null {
  const text = (typeof content === "string" ? content : arr(content).map(obj).map((b) => str(b.text)).join("\n"))
    .replace(/<(turn-context|prior-conversation|system-reminder)\b[^>]*>[\s\S]*?<\/\1>/g, "").trim();
  return /^\/compact(?=\s|$)/.test(text) ? text : null;
}

// agy reports a model API failure as reply text, not as a protocol error: its own failures, and a
// refused call (the shared plan proxy's ration or limit line comes this way).
const AGENT_ERROR_RE = /^\s*⚠ (?:(?:agent (?:executor )?error|request failed \(code \d+\)):\s*|(?=Individual quota reached))/;
// The plan's limit is used up: "Individual quota reached. … Resets in 27m24s." or "You have exhausted
// your capacity on this model. Your quota will reset after 3h2m." Null: not a limit.
export function quotaLimit(text: string, now = Date.now()): { resetsAt: number | null } | null {
  if (!/quota reached|exhausted your capacity|RESOURCE_EXHAUSTED/i.test(text)) return null;
  const span = /resets? (?:in|after)\s+((?:\d+(?:\.\d+)?\s*[dhms]\s*)+)/i.exec(text)?.[1];
  if (!span) return { resetsAt: null };
  const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
  let ms = 0;
  for (const [, n, u] of span.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) ms += Number(n) * unit[u.toLowerCase()];
  return { resetsAt: now + ms };
}
export const isAuthFailure = (text: string): boolean => /\b401\b|UNAUTHENTICATED|invalid_grant|not logged into|Authentication required|sign-?in missing/i.test(text);

// One short line with the provider's own reason.
export function errorLine(e: unknown): string {
  let text = (e instanceof Error ? e.message : String(e)).replace(AGENT_ERROR_RE, "");
  const api = /Message:\s*([\s\S]*?)(?:,\s*Status:|$)/.exec(text);
  if (api?.[1].trim()) text = api[1];
  return `Gemini error: ${text.replace(/\s+/g, " ").trim()}`.slice(0, 300);
}

// The fallback when the saved session cannot be resumed: the earlier chat, as text.
export function transcriptRecap(file: string, max = 200_000): string {
  if (!existsSync(file)) return "";
  const out: string[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let row: Json;
    try { row = obj(JSON.parse(line)); } catch { continue; }
    const m = obj(row.message);
    if (m.model === "<synthetic>") continue;
    const who = row.type === "user" ? "User" : "Assistant";
    if (typeof m.content === "string") { out.push(`${who}: ${m.content}`); continue; }
    for (const b of arr(m.content).map(obj)) {
      if (b.type === "text") out.push(`${who}: ${str(b.text)}`);
      else if (b.type === "tool_use") out.push(`Tool call ${str(b.name)}: ${JSON.stringify(b.input).slice(0, 500)}`);
      else if (b.type === "tool_result") out.push(`Tool result: ${String(b.content).slice(0, 2000)}`);
    }
  }
  return out.join("\n").slice(-max);
}

// agy's counts: inputTokens excludes the cached ones, outputTokens includes the thinking ones, so
// each goes over as it is.
export function claudeUsage(u: Json): Usage {
  const n = (v: unknown) => Number(v) || 0;
  return {
    input_tokens: n(u.inputTokens), output_tokens: n(u.outputTokens),
    cache_read_input_tokens: n(u.cachedReadTokens), cache_creation_input_tokens: n(u.cachedWriteTokens),
    output_tokens_details: { thinking_tokens: n(u.thoughtTokens) },
  };
}
// #endregion

// app session id -> agy session id. Without the file a chat continues from what its transcript names.
export const sessionMapFile = (stateDir: string, sid: string): string => join(stateDir, "sessions", `${sid.replace(/[^A-Za-z0-9-]/g, "_")}.json`);

export function geminiQuery(args: ProviderQueryArgs, deps: ChatDeps): ProviderQuery {
  const o = args.options;
  const planHome = o.planHome ?? null;
  const forked = !!(o.resume && o.forkSession); // an edit: the history of `resume` up to a row, under a new id
  const sid = (forked ? "" : o.resume) || o.sessionId || crypto.randomUUID();
  const dir = join(o.transcriptDir, o.cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const file = join(dir, `${sid}.jsonl`);
  const mapDir = join(deps.stateDir, "sessions");
  const mapOf = (id: string) => sessionMapFile(deps.stateDir, id);
  const mapFile = mapOf(sid);
  const split = splitServers(o.mcpServers);
  const servers = mcpForAcp(split.acp);
  const serverNames = [...servers.map((s) => str(s.name)), ...split.app.map((s) => s.name)];
  const chatId = sid.replace(/[^A-Za-z0-9-]/g, "_");
  let geminiDir = "";

  // #region output channel
  const out: Msg[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (m: Msg) => { if (!closed) { out.push(m); wake?.(); } };
  async function* drain(): AsyncGenerator<Msg> {
    for (;;) {
      while (out.length) yield out.shift() as Msg;
      if (closed) return;
      await new Promise<void>((r) => { wake = r; });
      wake = undefined;
    }
  }
  // #endregion

  let client: AcpClient | undefined;
  let launched = "";           // the folder's startup commands the process was launched with (their key)
  let gid = "";                 // agy's session id
  let model = o.model;          // the chat's pick
  let liveModel = "";           // what the session runs
  let recap = "";               // earlier chat, when the session could not be resumed
  let busy = false;
  let step = -1;                // agy's last step of this turn
  let sent = false;             // this turn reached agy
  let prompting = false;        // updates count only during a prompt
  let cancelled = false;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  // A turn agy starts by itself: a daemon command ended or a timer fired after the last turn. No request
  // answers it, so agy's hooks tell its start and its end.
  let byItself: null | { end: (e?: Error) => void } = null;
  let current: Promise<void> = Promise.resolve();

  const init = () => push({ type: "system", subtype: "init", session_id: sid, cwd: o.cwd, model: model || liveModel || "gemini", tools: [], mcp_servers: [] });
  const line = (row: Msg, uuid: string = crypto.randomUUID()) => {
    mkdirSync(dir, { recursive: true });
    appendFileSync(file, JSON.stringify({ ...row, sessionId: sid, cwd: o.cwd, timestamp: new Date().toISOString(), uuid, entrypoint: "sdk-ts" }) + "\n");
  };

  const agents = new Subagents({
    dir: join(dir, sid), cwd: o.cwd, push: (m) => push({ ...m, session_id: sid }), line: (row) => line(row), log: deps.log,
    mapTool: (name, a) => chatTool(name, a, serverNames), modelId: appId, pollMs: deps.subagentPollMs,
  });

  // #region streamed blocks
  let msgId = "";
  let blocks: Block[] = [];
  let openKind: "" | "text" | "thinking" = "";
  let tools = new Map<string, Tool>();
  let said = false;             // this turn produced text or a tool call
  let agentError = "";          // the model API's failure, as agy reported it
  let turnUsage: Json | undefined;
  let context: { used: number; max: number } | undefined;
  let chain: Promise<void> = Promise.resolve(); // a tool without ACP output waits on agy's log; updates stay in order
  const asked = new Set<string>(); // tool ids that went through the permission gate
  const gated = new Map<string, Promise<Answer>>(); // the gate's answers, by tool id: agy's hook asks first, then ACP
  const notes = new Map<string, string[]>(); // hook text a conversation's model gets before its next call
  const allowed = new Map<string, Json | undefined>(); // the tools that may run, with the input a hook changed
  let compacting: null | { from: number; words: boolean; started: number } = null; // a /compact turn; from: the context before it
  let checkpoint = -1;             // agy's last compaction step that was told
  let commands: string[] | null = null; // the slash commands this session offers
  let ungated = "";                // a tool that ran without asking: the gate is not working


  const stream = (event: Msg) => push({ type: "stream_event", event, parent_tool_use_id: null, session_id: sid });
  const startMessage = () => {
    if (msgId) return;
    msgId = `msg_${crypto.randomUUID()}`;
    stream({ type: "message_start", message: { id: msgId } });
  };
  const closeBlock = () => {
    if (!openKind) return;
    stream({ type: "content_block_stop", index: blocks.length - 1 });
    openKind = "";
  };
  const delta = (kind: "text" | "thinking", text: string) => {
    if (!text) return;
    startMessage();
    if (openKind !== kind) {
      closeBlock();
      openKind = kind;
      blocks.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
      stream({ type: "content_block_start", index: blocks.length - 1, content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" } });
    }
    const b = blocks[blocks.length - 1];
    if (b.type === "text") { b.text += text; said = true; } else b.thinking += text;
    stream({ type: "content_block_delta", index: blocks.length - 1, delta: kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text } });
  };
  // Ends the message being streamed: one assistant message, live and in the transcript.
  const flush = (toolUse?: Msg, usage?: Usage) => {
    closeBlock();
    const content: unknown[] = [...blocks, ...(toolUse ? [toolUse] : [])];
    if (!content.length && !usage) return;
    const message = { id: msgId || `msg_${crypto.randomUUID()}`, role: "assistant", model: model || liveModel || "gemini", content, ...(usage ? { usage } : {}) };
    line({ type: "assistant", message });
    push({ type: "assistant", message, parent_tool_use_id: null, session_id: sid });
    msgId = "";
    blocks = [];
  };
  const gateCall = (u: Json): GateCall => ({ id: str(u.toolCallId), ...chatTool(str(u.name) || str(u.title) || str(u.kind) || "tool", obj(u.rawInput ?? u.args), serverNames), kind: toolKind(u) });
  const startTool = (u: Json): Tool => {
    const id = str(u.toolCallId);
    const known = tools.get(id);
    if (known) return known;
    const mapped = gateCall(u);
    const t: Tool = { id, name: mapped.name, done: false, call: mapped };
    tools.set(id, t);
    said = true;
    startMessage();
    closeBlock();
    const use = { type: "tool_use", id, name: t.name, input: mapped.input };
    const index = blocks.length;
    stream({ type: "content_block_start", index, content_block: { ...use, input: {} } });
    stream({ type: "content_block_stop", index });
    flush(use);
    return t;
  };
  const endTool = (t: Tool, content: string, isError: boolean) => {
    if (t.done) return;
    t.done = true;
    const message = { role: "user", content: [{ type: "tool_result", tool_use_id: t.id, content, is_error: isError }] };
    line({ type: "user", message });
    push({ type: "user", message, parent_tool_use_id: null, session_id: sid });
  };

  // A compaction shows as Claude's card, live and in the transcript.
  const lastCheckpoint = (): number => Math.max(-1, ...readSteps(logOf(geminiDir, gid)).filter((s) => s.type === "CHECKPOINT").map((s) => Number(s.step_index)));
  const boundary = (trigger: "manual" | "auto", pre?: number, post?: number, ms?: number) => {
    line({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger, preTokens: pre, postTokens: post, durationMs: ms } });
    push({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger, pre_tokens: pre, post_tokens: post, duration_ms: ms }, session_id: sid });
  };
  // agy compacts by itself near the model's limit; ACP only shows the context getting smaller.
  const compactedMidTurn = (pre: number, post: number) => {
    const at = lastCheckpoint();
    if (at <= checkpoint) return;
    checkpoint = at;
    boundary("auto", pre, post);
  };

  const apply = async (u: Json) => {
    const kind = str(u.sessionUpdate);
    if (kind === "agent_message_chunk") {
      const text = str(obj(u.content).text);
      if (AGENT_ERROR_RE.test(text)) agentError = text; else delta("text", text);
    } else if (kind === "agent_thought_chunk") {
      const thought = str(obj(u.content).text).replace(/\n+$/, ""); // some end in a blank line of their own
      if (thought) delta("thinking", `${thought}\n\n`);
    }
    else if (kind === "tool_call" || kind === "tool_call_update") {
      // Before a lazy MCP call the model reads the tool's schema file: plumbing, not a card.
      if (str(u.name) === "read_file" && str(obj(u.rawInput ?? u.args).Path).startsWith(join(geminiDir, "antigravity-cli", "mcp") + "/")) return;
      const status = str(u.status), id = str(u.toolCallId);
      if (Subagents.owns(id)) { // its card and its own transcript show it, not this chat
        if (status !== "completed" && status !== "failed") return;
        if (status === "completed" && !asked.has(id)) {
          ungated = `permission gate not active: ${str(u.name)} ran without asking`;
          client?.kill();
        }
        await finish(id, gateCall(u), toolOutput(u), status === "failed");
        agents.poll();
        return;
      }
      const t = startTool(u);
      if (status !== "completed" && status !== "failed") return;
      let output = toolOutput(u);
      if (!output && str(u.name) === "search_web") {
        // the log is written just after the notification: wait briefly for it
        for (let i = 0; !output && i < 20; i++) {
          output = toolRecord(geminiDir, gid, "search_web", obj(u.rawInput ?? u.args)) ?? "";
          if (!output) await Bun.sleep(50);
        }
      }
      if (status === "completed" && !asked.has(t.id)) {
        ungated = `permission gate not active: ${t.name} ran without asking`;
        client?.kill();
      }
      if (status === "completed" && t.name === "Agent") output = agents.launched(t.id, obj(u.rawInput ?? u.args));
      if (t.name === "SendMessage") agents.watch();
      endTool(t, output || (status === "failed" ? "Tool failed" : "Done"), status === "failed");
      await finish(t.id, t.call, output, status === "failed");
    } else if (kind === "usage_update") {
      const turn = obj(obj(obj(u._meta).antigravity).turnUsage);
      if (Object.keys(turn).length) { turnUsage = turn; reportUsage(); }
      if (Number(u.used) > 0 && context && Number(u.used) < context.used) compactedMidTurn(context.used, Number(u.used));
      if (Number(u.used) > 0) context = { used: Number(u.used), max: Number(u.size) || 0 };
    }
  };
  // The turn's tokens so far, its subagents' included: the transcript gets them when the turn ends.
  let reportedAt = 0;
  const countedFile = `${mapFile}.subagents`;
  const countedSteps = (): Record<string, number> => { try { return JSON.parse(readFileSync(countedFile, "utf8")) as Record<string, number>; } catch { return {}; /* none yet */ } };
  const reportUsage = () => {
    if (!busy || Date.now() - reportedAt < 2000) return;
    reportedAt = Date.now();
    const subs = gid && geminiDir ? subagentUsage(geminiDir, gid, countedSteps()) : [];
    const rows = [...(turnUsage ? [{ model: model || liveModel || "gemini", usage: claudeUsage(turnUsage) }] : []), ...subs.map((s) => ({ model: appId(s.model), usage: claudeUsage({ inputTokens: s.input, outputTokens: s.output, cachedReadTokens: s.cacheRead }) }))];
    if (rows.length) push({ type: "system", subtype: "turn_usage", rows, session_id: sid });
  };
  type Answer = { allow: boolean; reason?: string; overwrite?: Json };
  const note = (conversation: string, text: string | undefined | null) => { if (text) notes.set(conversation, [...(notes.get(conversation) ?? []), text]); };
  // An allowed tool is done, as the hook or as ACP tells it first.
  let finishing: Promise<void> = Promise.resolve();
  const finish = (id: string, call: GateCall, result: string, failed: boolean): Promise<void> => {
    const input = allowed.get(id) ?? call.input;
    if (allowed.delete(id)) finishing = finishing.then(async () => {
      const r = await o.done({ ...call, input, agent: agentOf(id) }, result, failed || (call.name === "Bash" && /^Command exited with code [1-9]/.test(result)));
      note(Subagents.owns(id) ? id.split(":")[0] : gid, r?.context);
    }).catch((e) => deps.log("done:", e));
    return finishing;
  };
  const agentOf = (id: string): GateAgent | undefined => (Subagents.owns(id) ? agents.known(id.split(":")[0]) : undefined);
  const decide = async (u: Json): Promise<Answer> => {
    const id = str(u.toolCallId), args = obj(u.rawInput ?? u.args);
    if (str(u.name) === "ask_question") return { allow: false, reason: "Not available here. Ask the person with ask_user on server app-ui." };
    if (closed || cancelled) return { allow: false };
    await chain; // the tool card is on screen before its approval card
    const mapped = chatTool(str(u.name) || str(u.title) || "tool", args, serverNames);
    // agy's own files: MCP tool schemas, its bundled skills, and this chat's saved tool output.
    const own = join(geminiDir, "antigravity-cli");
    const r = await o.approve({ id, ...mapped, kind: toolKind(u), agent: agentOf(id), readRoots: [join(own, "mcp"), join(own, "builtin"), join(own, "brain", gid), skillsDir(geminiDir), ...o.skills.map((s) => s.dir)] });
    note(Subagents.owns(id) ? id.split(":")[0] : gid, r.context);
    if (!r.allow) { if (r.reason) deps.log(`${mapped.name} refused: ${r.reason}`); return { allow: false, reason: r.reason }; }
    if (closed || cancelled) return { allow: false };
    allowed.set(id, r.input);
    const overwrite = r.input ? agyInput(str(u.name), args, mapped.input, r.input) : {};
    const field = FIELD[str(u.name)], short = field ? shorten(str(overwrite[field] ?? args[field]), join(own, "brain", gid, "messages")) : null;
    if (short) overwrite[field] = short;
    if (!Subagents.owns(id) && str(u.name) === "run_command" && mapped.input.run_in_background && args.IsDaemon !== true) overwrite.IsDaemon = true;
    return { allow: true, ...(Object.keys(overwrite).length ? { overwrite } : {}) };
  };
  const gate = (u: Json): Promise<Answer> => {
    const id = str(u.toolCallId), have = gated.get(id);
    if (have) return have;
    const answer = decide(u);
    gated.set(id, answer);
    return answer;
  };
  const onPermission = async (u: Json): Promise<boolean> => {
    const id = str(u.toolCallId), hooked = gated.has(id);
    asked.add(id);
    const r = await gate(u);
    gated.delete(id);
    // asked here first (agy's hook had no answer): a changed input cannot reach the call any more
    if (r.overwrite && !hooked) { allowed.delete(id); return false; }
    return r.allow && !closed && !cancelled;
  };

  // Commands that outlive their turn: the app keeps a chat with one open.
  const background = new Map<string, string>();
  const tellBackground = () => push({ type: "system", subtype: "background_tasks_changed", tasks: [...background].map(([id, description]) => ({ task_id: id, task_type: "local_bash", description })), session_id: sid });

  // agy's own hooks (hook-bridge.ts). A subagent runs under its own conversation id.
  const onHook = async (e: Json): Promise<Json> => {
    const conversation = str(e.conversationId), root = str(e.rootConversationId) || conversation, sub = conversation !== root;
    if (closed || root !== gid) return str(e.hookEventName) === "PreToolUse" ? { decision: "force_ask" } : {};
    const tool = obj(e.toolCall), id = sub ? `${conversation}:${str(tool.id)}` : str(tool.id);
    const u: Json = { toolCallId: id, name: str(tool.name), rawInput: obj(tool.args) };
    switch (str(e.hookEventName)) {
      case "PreToolUse": {
        const r = await gate({ ...u, kind: HOOK_KIND[str(tool.name)] ?? "other" });
        if (r.allow) return { decision: "force_ask", ...(r.overwrite ? { overwrite: r.overwrite } : {}) };
        gated.delete(id);
        return { decision: "deny", reason: r.reason || "Refused by the user" };
      }
      case "PostToolUse": {
        if (background.delete(id)) tellBackground();
        if (allowed.has(id)) await finish(id, gateCall(u), str(e.result) || str(e.error), !!str(e.error));
        return {};
      }
      case "SessionStart": if (sub) note(conversation, await o.agentStart(agents.known(conversation))); return {};
      case "PreInvocation": {
        if (!sub && !busy && client) current = turn(null, undefined, undefined);
        await finishing;
        const texts = notes.get(conversation) ?? [];
        notes.delete(conversation);
        return texts.length ? { injectSteps: texts.map((text) => ({ systemMessage: { systemMessage: text } })) } : {};
      }
      case "Stop": {
        const over = () => { const t = byItself; if (!sub && t && e.fullyIdle !== false) setTimeout(() => t.end(), 300); return {}; }; // the last updates come first
        if (cancelled || str(e.terminationReason) !== "NO_TOOL_CALL") return over();
        await chain;
        if (!sub) flush(); // the last words are in the transcript when the hooks read it
        const steps = readSteps(logOf(geminiDir, conversation));
        const text = str(steps.filter((s) => s.type === "PLANNER_RESPONSE").at(-1)?.content);
        const why = await o.stop({ text, again: e.continuationActive === true, agent: sub ? agents.known(conversation) : undefined });
        if (sub && !why) note(gid, longWords(text, join(geminiDir, "antigravity-cli", "brain", gid, "messages")));
        if (!why || cancelled || closed) return over();
        if (!sub) line({ type: "user", isMeta: true, message: { role: "user", content: why } });
        return { decision: "continue", reason: why };
      }
    }
    return {};
  };
  const bridge = openBridge(onHook);
  const onUpdate = (u: Json, session: string) => {
    if (session !== gid) return;
    if (prompting) step = Math.max(step, stepOf(u.messageId));
    // agy's own name for the conversation. It can arrive after the reply, so it is not tied to the prompt.
    if (str(u.sessionUpdate) === "session_info_update") {
      if (str(u.title)) push({ type: "system", subtype: "title", title: str(u.title), session_id: sid });
      return;
    }
    if (str(u.sessionUpdate) === "available_commands_update") commands = arr(u.availableCommands).map((c) => str(obj(c).name));
    if (!prompting) return;
    // `/compact <words>`: the summary is done with its token count; agy would now answer the words
    if (compacting && str(u.sessionUpdate) === "usage_update" && client) {
      compacting.from ||= Number(u.used) || 0;
      if (compacting.words) client.notify("session/cancel", { sessionId: gid });
      return;
    }
    chain = chain.then(() => apply(u)).catch((e) => deps.log("update:", e instanceof Error ? e.stack : e));
  };
  // #endregion

  // #region session
  const stop = () => { if (background.size) { background.clear(); tellBackground(); } agents.stop(); client?.kill(); client = undefined; liveModel = ""; dropChatDir(chatId, deps.auth); };

  const saveMap = () => { mkdirSync(mapDir, { recursive: true }); writeFileSync(mapFile, JSON.stringify({ geminiSessionId: gid, cwd: o.cwd })); };
  const ensureSession = async () => {
    if (client && !client.dead) return;
    stop();
    const bin = deps.auth.bin();
    if (!bin) throw new Error("Antigravity CLI not found");
    if (!signedIn(planHome)) throw new Error(planHome ? "Google sign-in missing" : "Shared sign-in missing");
    geminiDir = chatDir(planHome, chatId, split.app, deps.auth, o.skills, bridge.url); // always: it carries the permission hook
    const c = new AcpClient({ bin, cwd: o.cwd, env: childEnv(o.env, deps.modelRetries), args: acpArgs(geminiDir), onUpdate, onPermission, log: deps.log });
    client = c;
    const wait = deps.startTimeoutMs;
    await c.request("initialize", INIT, wait);
    let saved = "";
    if (existsSync(mapFile)) {
      try { saved = str(obj(JSON.parse(readFileSync(mapFile, "utf8"))).geminiSessionId); } catch (e) { deps.log(`session map ${mapFile}:`, e); }
    }
    // The same _meta on resume: passing the append again replaces it, it does not stack.
    const session = { cwd: o.cwd, mcpServers: servers, _meta: { antigravity: { systemPrompt: { append: appendedPrompt(o.systemPrompt, split.app) } } } };
    let res: Json | undefined;
    const point = saved ? null : lastPoint(file); // the chat was edited or cut: continue from there
    if (point) {
      try {
        res = await c.request("session/fork", { sessionId: point.session, ...session, _meta: { ...session._meta, jetbrains: { air: { fork: { messageId: `step-${point.step}` } } } } }, wait);
        gid = str(res.sessionId);
        if (!gid) throw new Error("no session id");
        saveMap();
      } catch (e) {
        if (c.dead || (e instanceof RpcError && e.code === -32000)) throw e;
        res = undefined;
        deps.log(`session/fork ${point.session} at step ${point.step} failed, replaying the transcript:`, e instanceof Error ? e.message : e);
      }
    }
    if (saved) {
      try {
        res = await c.request("session/resume", { sessionId: saved, ...session }, wait);
        gid = saved;
      } catch (e) {
        if (c.dead || (e instanceof RpcError && e.code === -32000)) throw e;
        deps.log(`session/resume ${saved} failed, replaying the transcript:`, e instanceof Error ? e.message : e);
      }
    }
    if (!res) {
      res = await c.request("session/new", session, wait);
      gid = str(res.sessionId);
      if (!gid) throw new Error("Antigravity CLI returned no session id");
      recap = transcriptRecap(file);
      saveMap();
    }
    agents.open(geminiDir, gid);
    checkpoint = lastCheckpoint();
    const models = obj(res.models);
    deps.onModels(planHome, models.availableModels);
    liveModel = str(models.currentModelId) ? appId(str(models.currentModelId)) : "";
  };

  const applyModel = async () => {
    if (!client || !gid || !model || model === liveModel) return;
    await client.request("session/set_model", { sessionId: gid, modelId: agyId(model) }, deps.startTimeoutMs);
    liveModel = model;
  };
  // #endregion

  // #region turns
  // Names the point this turn ended at, for an edit or a delete later (history.ts). A turn cut short
  // before any words has its steps in agy's log only.
  const mark = () => {
    if (!sent) return;
    for (const s of readSteps(logOf(geminiDir, gid))) step = Math.max(step, Number(s.step_index) || 0);
    if (step >= 0) line(pointRow({ session: gid, step }));
  };
  const turn = async (content: unknown, origin: unknown, uuid: string | undefined, added = "") => {
    const started = Date.now(), own = content === null;
    cancelled = false;
    busy = true;
    said = false;
    agentError = "";
    step = -1;
    turnUsage = undefined;
    tools = new Map();
    ungated = "";
    sent = false;
    compacting = null;
    const command = own ? null : compactCommand(content);
    init(); // every turn, like the CLI: it also clears the app's hung-query watchdog
    const beat = setInterval(() => { push({ type: "system", subtype: "heartbeat", session_id: sid }); reportUsage(); }, deps.heartbeatMs);
    const alive = own ? setInterval(() => { if (!client || client.dead) byItself?.end(new Error("Antigravity CLI ended")); }, 1000) : undefined;
    let failure = "";
    let compactDone = false;
    let limit: { resetsAt: number | null } | null = null;
    let auth = false;
    let res: Json = {};
    let logged = own; // nobody's message
    const logUser = () => {
      if (logged) return;
      logged = true;
      if (command && !origin) return; // the app's compact button: no message of the person's
      line({ type: "user", message: { role: "user", content }, ...(origin ? { origin } : {}) }, uuid);
    };
    const fail = (e: unknown) => {
      const raw = e instanceof Error ? e.message : String(e);
      auth = isAuthFailure(raw) || (e instanceof RpcError && e.code === -32000);
      failure = errorLine(e);
      limit = quotaLimit(raw);
      deps.log(failure);
    };
    try {
      let refused = false;
      if (own) {
        prompting = true;
        sent = true;
        const calls = () => readSteps(logOf(geminiDir, gid)).filter((s) => s.output_tokens !== undefined), before = Number(calls().at(-1)?.step_index ?? -1);
        await new Promise<void>((resolve, reject) => { byItself = { end: (e) => (e ? reject(e) : resolve()) }; });
        // no answer brings the counts of such a turn: agy's log has them per call
        const n = (k: string) => calls().filter((s) => Number(s.step_index) > before).reduce((t, s) => t + (Number(s[k]) || 0), 0);
        res = { stopReason: "end_turn", usage: { inputTokens: n("input_tokens"), outputTokens: n("output_tokens"), cachedReadTokens: n("cache_read_tokens") } };
      } else try {
        // Before every turn, not only a launch: the folder's files can change under a live process.
        const key = await o.startup();
        refused = key === null;
        if (refused || key !== launched) stop();
        if (key !== null && !cancelled) {
          launched = key;
          await ensureSession();
          await applyModel();
        }
      } finally { logUser(); } // after ensureSession: the recap must not hold this turn
      if (refused) failure = "Folder hooks denied";
      if (!own && !cancelled && !refused) {
        if (command) {
          if (commands && !commands.includes("compact")) throw new Error("this Antigravity CLI session offers no /compact");
          compacting = { from: context?.used ?? 0, words: command !== "/compact", started: Date.now() };
          push({ type: "system", subtype: "status", status: "compacting", session_id: sid });
        }
        const extra: Json[] = recap ? [{ type: "text", text: `<earlier-conversation>\n${recap}\n</earlier-conversation>\n` }] : [];
        prompting = true;
        sent = true;
        res = await (client as AcpClient).request("session/prompt", { sessionId: gid, prompt: [...extra, ...(added && !command ? [{ type: "text", text: `${added}\n\n` }] : []), ...promptBlocks(command ?? content)] });
        recap = "";
      }
      await chain;
      if (ungated) throw new Error(ungated);
      const reason = str(res.stopReason);
      const at = compacting ? lastCheckpoint() : -1;
      compactDone = !!compacting && at > checkpoint;
      if (compactDone) checkpoint = at;
      else if (reason === "cancelled") cancelled = true;
      if (compactDone || cancelled || refused) { /* nothing more to report */ }
      else if (agentError) fail(new Error(agentError));
      else if (reason === "max_tokens") fail("token limit reached");
      else if (reason === "max_turn_requests") fail("turn limit or tool loop reached");
      else if (reason === "refusal") fail("request refused");
      else if (!said && !own) fail("no response from the model");
      if (auth) stop(); // the next turn starts over and reads the login again
    } catch (e) {
      await chain;
      if (!cancelled) {
        fail(ungated ? new Error(ungated) : e);
        // A request error leaves the session usable; anything else starts over next turn.
        if (!(e instanceof RpcError) || e.code === -32000) stop();
      }
    } finally {
      clearInterval(beat);
      clearInterval(alive);
      byItself = null;
      if (cancelTimer) clearTimeout(cancelTimer);
      busy = false;
      prompting = false;
    }
    if (!cancelled && !closed && client && !client.dead) {
      const left = [...tools.values()].filter((t) => !t.done && t.call.input.run_in_background);
      for (const t of left) background.set(t.id, str(t.call.input.command));
      if (left.length) tellBackground();
    }
    for (const t of tools.values()) endTool(t, cancelled || closed ? "Cancelled" : t.call.input.run_in_background ? "Running in the background" : "No result", cancelled || closed || !t.call.input.run_in_background); // transcript too
    if (cancelled || failure) agents.stop();
    if (closed) return mark();
    const counts = obj(res.usage ?? turnUsage);
    const usage = claudeUsage(counts);
    // Subagents' calls are not in agy's turn counts: one line per model they ran on, before the main one.
    const steps = countedSteps();
    const subs = gid && geminiDir ? subagentUsage(geminiDir, gid, steps) : [];
    for (const s of subs) {
      const own = claudeUsage({ inputTokens: s.input, outputTokens: s.output, cachedReadTokens: s.cacheRead });
      line({ type: "assistant", message: { id: `msg_${crypto.randomUUID()}`, role: "assistant", model: appId(s.model), content: [], usage: own } });
    }
    if (subs.length) { mkdirSync(mapDir, { recursive: true }); writeFileSync(countedFile, JSON.stringify(steps)); }
    const total = subs.reduce((t, s) => ({ ...t, input_tokens: t.input_tokens + s.input, output_tokens: t.output_tokens + s.output, cache_read_input_tokens: t.cache_read_input_tokens + s.cacheRead }), usage);
    flush(undefined, Object.keys(counts).length ? usage : undefined);
    if (compacting) {
      const c = compacting;
      compacting = null;
      if (compactDone) { boundary("manual", c.from || undefined, undefined, Date.now() - c.started); context = undefined; }
      else push({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: failure.replace(/^Gemini error: /, "") || (cancelled ? "cancelled" : "no summary"), session_id: sid });
    }
    mark(); // after the turn's last reply row
    if (failure) {
      const message = { id: `msg_${crypto.randomUUID()}`, role: "assistant", model: "<synthetic>", content: [{ type: "text", text: failure }] };
      line({ type: "assistant", message, ...(limit ? { limit } : {}) });
      // `limit` is the contract's used-up plan: the app says so and sends the turn again at the reset.
      // `error` is the contract's auth-failed signal: the app offers "Sign in again" for a connected plan
      push({ type: "assistant", message, parent_tool_use_id: null, session_id: sid, ...(limit ? { limit } : {}), ...(auth ? { error: "authentication_failed" } : {}) });
    }
    push({
      type: "result", subtype: failure ? "error_during_execution" : "success", is_error: !!failure, session_id: sid,
      duration_ms: Date.now() - started, total_cost_usd: 0, usage: total, modelUsage: {}, ...(context ? { context } : {}),
      ...(failure ? { errors: [failure] } : {}),
    });
  };
  // #endregion

  const close = () => {
    if (closed) return;
    if (busy && client && gid) client.notify("session/cancel", { sessionId: gid });
    closed = true;
    if (cancelTimer) clearTimeout(cancelTimer);
    agents.close();
    bridge.close();
    stop();
    wake?.();
  };

  void (async () => {
    try {
      if (forked) {
        const from = join(dir, `${o.resume}.jsonl`), counted = `${mapOf(o.resume!)}.subagents`;
        copyUpTo(from, file, o.resumeSessionAt ?? "", sid);
        if (existsSync(counted)) { mkdirSync(mapDir, { recursive: true }); copyFileSync(counted, `${mapFile}.subagents`); }
      }
      init();
      for await (const m of args.prompt) {
        while (busy) await current;
        if (closed) break;
        await turn(m.message.content, (m as { origin?: unknown }).origin, m.uuid, m.context);
      }
    } catch (e) {
      deps.log("chat loop:", e instanceof Error ? e.stack : e);
      push({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sid, errors: [errorLine(e)], usage: {}, modelUsage: {} });
    }
    close();
  })();

  const it = drain();
  return {
    [Symbol.asyncIterator]: () => it,
    close,
    interrupt: async () => {
      if (!busy) return;
      cancelled = true;
      if (!client || !gid) return; // still starting: the prompt is not sent
      const c = client;
      c.notify("session/cancel", { sessionId: gid });
      cancelTimer = setTimeout(() => c.kill(), 10_000); // no answer to the cancel
    },
    // Left for the hook that runs before each model call (auth.ts INBOX_HOOK).
    inject: async (text: string) => {
      if (!prompting || !gid || !geminiDir) return false;
      const box = join(geminiDir, "config", `inbox-${gid}.json`), sent = `${box}.sent`;
      rmSync(sent, { force: true });
      writeFileSync(`${box}.tmp`, JSON.stringify({ injectSteps: [{ userMessage: text }] }), { mode: 0o600 });
      renameSync(`${box}.tmp`, box);
      while (prompting && !existsSync(sent)) await Bun.sleep(200);
      rmSync(box, { force: true });
      if (!existsSync(sent)) return false;
      line({ type: "user", message: { role: "user", content: text }, origin: { kind: "channel", server: "chats" } });
      return true;
    },
    setModel: async (m: string) => {
      model = m;
      if (!busy) await applyModel();
    },
  };
}
