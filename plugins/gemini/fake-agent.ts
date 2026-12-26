// Test stand-in for `agy`: `acp` (the same JSON-RPC, scripted by words in the prompt), `login`,
// `login --status` and `usage --json`. The message shapes are copied from agy 1.6.4.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { execSync, spawn } from "child_process";
import { join } from "path";

type Json = Record<string, unknown>;
const argv = process.argv.slice(2);
const home = process.env.HOME || "/nonexistent";
const flag = argv.indexOf("--gemini-dir");
const geminiDir = flag >= 0 ? argv[flag + 1] : join(home, ".gemini");
const own = join(geminiDir, "antigravity-cli");
const token = join(own, "antigravity-oauth-token-unified");
const marker = `${token}-session`;
const trace = process.env.FAKE_TRACE;
const note = (o: Json) => { if (trace) appendFileSync(trace, JSON.stringify({ pid: process.pid, ...o }) + "\n"); };
const account = () => (existsSync(token) && existsSync(marker) ? readFileSync(token, "utf8").trim() : "");

async function login() {
  if (argv.includes("--status")) {
    if (!account()) { console.error("Error: not signed in; run 'agy login' to sign in"); process.exit(1); }
    console.log(`Signed in as ${account()} (Google OAuth).`);
    return process.exit(0);
  }
  note({ login: home, keyringOff: process.env.DBUS_SESSION_BUS_ADDRESS, fileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE });
  console.log("Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=fake&state=1\n\nPaste the authorization code (or full callback URL) and press Enter:");
  for await (const line of console) {
    const code = line.trim();
    if (!code.startsWith("good-")) { console.log('Error: token exchange failed: oauth2: "invalid_grant" "Bad Request"'); process.exit(1); }
    mkdirSync(own, { recursive: true });
    writeFileSync(token, `${code.slice(5)}@example.test\n`);
    writeFileSync(marker, "");
    process.exit(0);
  }
}

function usage() {
  const bucket = (window: string, remaining_fraction: number) => ({ window, remaining_fraction, reset_time: "2027-01-01T00:00:00Z" });
  console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [bucket("weekly", 0.75), bucket("5h", 0.5)] },
    { name: "Claude and GPT models", buckets: [{ window: "weekly", remaining_fraction: 1 }, { window: "5h", remaining_fraction: 0.9 }] },
  ] } } }));
}

// #region acp
const store = join(own, "conversations");
const record = (sid: string) => join(store, `${sid}.db`);
const send = (m: Json) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const update = (sessionId: string, u: Json) => send({ method: "session/update", params: { sessionId, update: u } });
// What each session was told: two steps a turn (the prompt, the answer), as in agy's log.
const told = (sid: string): string[] => { try { return JSON.parse(readFileSync(`${record(sid)}.turns`, "utf8")) as string[]; } catch { return []; } };
const tell = (sid: string, turns: string[]) => writeFileSync(`${record(sid)}.turns`, JSON.stringify(turns));
const chunk = (sid: string, text: string, kind = "agent_message_chunk") => update(sid, { sessionUpdate: kind, content: { type: "text", text }, messageId: `step-${told(sid).length * 2 - 1}` });
const models = { availableModels: [{ modelId: "gemini-fake-pro", name: "Gemini Fake Pro" }, { modelId: "gemini-fake-flash", name: "Gemini Fake Flash" }, { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" }], currentModelId: "gemini-fake-pro" };

let cancel: (() => void) | undefined;
const servers = new Map<string, { url: string; headers: Record<string, string> }>();

const mcpSession = new Map<string, string>();
async function mcp(server: string, method: string, params: Json): Promise<Json> {
  const s = servers.get(server)!;
  const had = method === "initialize" ? undefined : mcpSession.get(server);
  const res = await fetch(s.url, { method: "POST", headers: { ...s.headers, ...(had ? { "mcp-session-id": had } : {}), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const session = res.headers.get("mcp-session-id");
  if (session) mcpSession.set(server, session);
  const data = (await res.text()).split("\n").find((l) => l.startsWith("data: "));
  return data ? (JSON.parse(data.slice(6)) as { result: Json }).result : { status: res.status };
}

// The app's hooks in the gemini dir ("app-permissions"), run as agy runs them. A subagent's call has the
// ACP id "<conversation>:<call>" and runs its hooks under that conversation.
let refusal = "";
async function hook(event: string, sessionId: string, fields: Json, conversationId = sessionId): Promise<Json> {
  const dir = join(geminiDir, "config");
  if (!existsSync(join(dir, "hooks.json"))) return {};
  const h = (JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")) as Record<string, Record<string, { command: string; hooks?: { command: string }[] }[]>>)["app-permissions"]?.[event]?.[0];
  if (!h) return {};
  const p = Bun.spawn(["sh", "-c", h.hooks?.[0].command ?? h.command], { cwd: dir, stdin: new Blob([JSON.stringify({ conversationId, rootConversationId: sessionId, hookEventName: event, terminationReason: "NO_TOOL_CALL", ...fields })]), stdout: "pipe" });
  return JSON.parse(await new Response(p.stdout).text()) as Json;
}
// The permission hook of the gemini dir: with it every tool asks over ACP before it runs.
let askId = 1000;
const answers = new Map<number, (allow: boolean) => void>();
async function permit(sessionId: string, toolCallId: string, name: string, args: Json, kind: string): Promise<boolean> {
  if (!existsSync(join(geminiDir, "config", "hooks.json"))) return true;
  refusal = `permission check failed: user denied permission for ${name}`;
  const r = await hook("PreToolUse", sessionId, { toolCall: { id: toolCallId.split(":").at(-1), name, args } }, toolCallId.includes(":") ? toolCallId.split(":")[0] : sessionId);
  if (r.decision === "deny") { refusal = `tool call denied by pre-tool hook: ${r.reason}`; return false; }
  Object.assign(args, r.overwrite ?? {});
  const id = askId++;
  send({ id, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId, name, rawInput: args, kind, status: "pending" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
  return new Promise((resolve) => answers.set(id, resolve));
}
// The gemini dir's PreInvocation hooks, run as agy runs them before a model call: the messages they add.
function preInvocation(conversationId: string): string[] {
  const dir = join(geminiDir, "config");
  if (!existsSync(join(dir, "hooks.json"))) return [];
  const all = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")) as Record<string, { PreInvocation?: { command: string }[] }>;
  return Object.values(all).flatMap((h) => h.PreInvocation ?? []).flatMap((h) => {
    const out = JSON.parse(execSync(h.command, { cwd: dir, input: JSON.stringify({ invocationNum: 1, conversationId }) }).toString()) as { injectSteps?: { userMessage: string }[] };
    return (out.injectSteps ?? []).map((s) => s.userMessage);
  });
}
const KINDS: Record<string, string> = { run_command: "execute", call_mcp_tool: "execute", write_file: "edit", read_file: "read", search_web: "search" };

async function prompt(id: unknown, sid: string, text: string) {
  tell(sid, [...told(sid), text]);
  // a compaction: a CHECKPOINT step in the log and a token count, no words; agy answers what follows the command
  const checkpoint = () => {
    const log = join(own, "brain", sid, ".system_generated", "logs");
    mkdirSync(log, { recursive: true });
    appendFileSync(join(log, "transcript_full.jsonl"), JSON.stringify({ step_index: told(sid).length * 2 - 1, type: "CHECKPOINT", content: "summary" }) + "\n");
  };
  const used = (n: number) => update(sid, { sessionUpdate: "usage_update", used: n, size: 1000 });
  if (/^\/compact(\s|$)/.test(text)) {
    note({ compact: text });
    if (process.env.FAKE_COMPACT === "fails") { chunk(sid, "What do you mean?"); return send({ id, result: { stopReason: "end_turn" } }); }
    checkpoint();
    let stopped = false;
    cancel = () => { stopped = true; };
    used(700);
    await Bun.sleep(60);
    if (text !== "/compact" && !stopped) chunk(sid, `answer to ${text}`);
    return send({ id, result: { stopReason: stopped ? "cancelled" : "end_turn", usage: { inputTokens: 700, outputTokens: 9 } } });
  }
  if (text.includes("fillup")) { used(800); chunk(sid, "full "); checkpoint(); used(90); chunk(sid, "again"); return send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 890, outputTokens: 9 } } }); }
  if (text.includes("recall")) { chunk(sid, `recall: ${told(sid).join(" | ")}`); return send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 6, outputTokens: 7 } } }); }
  const turnId = crypto.randomUUID().slice(0, 8); // agy's tool call ids never repeat
  const usage = { inputTokens: 6, outputTokens: 7, cachedReadTokens: 4, cachedWriteTokens: 0, thoughtTokens: 2, totalTokens: 17 };
  const end = async (stopReason = "end_turn") => {
    // before each model call the text hooks added; at the end the Stop hook, which can keep the turn going
    for (let n = 0; stopReason === "end_turn" && n < 20; n++) {
      for (const s of ((await hook("PreInvocation", sid, {})).injectSteps ?? []) as { systemMessage: { systemMessage: string } }[]) chunk(sid, `\n[added: ${s.systemMessage.systemMessage}]`);
      const r = await hook("Stop", sid, { continuationActive: n > 0 });
      if (r.decision !== "continue") break;
      chunk(sid, `\n[told: ${r.reason}]`);
    }
    send({ id, result: { stopReason, usage } });
  };
  const fail = (why: string) => { chunk(sid, `\n⚠ agent executor error: generating and executing: ${why}, Details: []\n`); send({ id, result: { stopReason: "end_turn" } }); };
  const tool = (_id: string, name: string, args: Json, status: string, output?: string) =>
    update(sid, { sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update", toolCallId: `${_id}_${turnId}`, name, kind: KINDS[name] ?? "other", rawInput: args, status, ...(output === undefined ? {} : { rawOutput: output }) });
  // announce, ask, and report the refusal the way agy does; true when the tool may run
  const start = async (_id: string, name: string, args: Json): Promise<boolean> => {
    tool(_id, name, args, "in_progress");
    const ok = await permit(sid, `${_id}_${turnId}`, name, args, KINDS[name] ?? "other");
    note({ permission: name, allowed: ok });
    if (!ok) tool(_id, name, args, "failed", refusal);
    return ok;
  };
  // the setup message is long prose that holds many of the words below
  if (text.startsWith("You are setting up")) { chunk(sid, "set up"); return end(); }
  // `<<call TOOL {json}>>`: a tool of the app's `chats` server; `<<browser TOOL {json}>>`, `<<terminal TOOL {json}>>`: one of the browser or the terminal, with its card. `<<slow MS>>`: a turn that takes that long.
  const call = /<<call (\w+) (\{.*?\})>>/.exec(text), slow = /<<slow (\d+)>>/.exec(text), panel = /<<(browser|terminal) (\w+) (\{.*?\})>>/.exec(text);
  const daemon = /<<daemon (\d+)>>/.exec(text); // a command that outlives the turn; agy then calls the model by itself
  if (daemon) {
    await start("call_1", "run_command", { CommandLine: "serve", toolSummary: "x", WaitMsBeforeAsync: 500 });
    chunk(sid, "started");
    await end();
    await Bun.sleep(Number(daemon[1]));
    await hook("PostToolUse", sid, { toolCall: { id: `call_1_${turnId}`, name: "run_command", args: { CommandLine: "serve", IsDaemon: true } }, result: "Command exited with code 0." });
    await hook("PreInvocation", sid, {});
    chunk(sid, "it ended");
    if (text.includes("stuck")) return; // never says it is over
    const log = join(own, "brain", sid, ".system_generated", "logs");
    mkdirSync(log, { recursive: true });
    appendFileSync(join(log, "transcript_full.jsonl"), JSON.stringify({ step_index: 90, type: "PLANNER_RESPONSE", content: "it ended", input_tokens: 21, output_tokens: 3, cache_read_tokens: 2 }) + "\n");
    return void (await hook("Stop", sid, { fullyIdle: true }));
  }
  const skill = /<<skill (\S+)>>/.exec(text); // the model loads a skill the way agy's does
  if (skill) {
    const args = { Path: join(geminiDir, "config", "skills", skill[1], "SKILL.md") };
    if (await start("call_1", "read_file", args)) tool("call_1", "read_file", args, "completed", readFileSync(args.Path, "utf8"));
    chunk(sid, "loaded");
    return end();
  }
  const write = /<<write (\S+) (.*?)>>/.exec(text); // `<<write PATH TEXT>>`: a file write
  if (write) {
    const args = { Path: write[1], Content: write[2] };
    if (!(await start("call_1", "write_file", args))) { chunk(sid, "refused"); return end(); }
    writeFileSync(write[1], write[2]);
    tool("call_1", "write_file", args, "completed", "written");
    chunk(sid, "written");
    end();
  } else if (call) {
    await mcp("chats", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
    note({ chatTools: ((await mcp("chats", "tools/list", {})).tools as Json[]).map((t) => t.name) });
    const r = await mcp("chats", "tools/call", { name: call[1], arguments: JSON.parse(call[2]) });
    chunk(sid, `tool said: ${(r.content as { text: string }[])[0].text}`);
    end();
  } else if (panel) {
    const [, server, toolName, json] = panel;
    if (!mcpSession.has(server)) await mcp(server, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
    const args = JSON.parse(json) as Json;
    const call = { ServerName: server, ToolName: toolName, Arguments: args };
    await start("call_1", "call_mcp_tool", call);
    const r = await mcp(server, "tools/call", { name: toolName, arguments: args });
    const said = ((r.content as { text?: string }[] | undefined) ?? []).map((x) => x.text ?? "").join("\n");
    tool("call_1", "call_mcp_tool", call, "completed", said);
    chunk(sid, `${server} said: ${said}`);
    end();
  } else if (slow) {
    // steps of half a second, each a model call: its usage first, then what the hooks added
    for (let left = Number(slow[1]), n = 1; left > 0; left -= 500, n++) {
      update(sid, { sessionUpdate: "usage_update", used: 12, size: 1000, _meta: { antigravity: { turnUsage: { ...usage, inputTokens: 40_000 * n, outputTokens: 500 * n } } } });
      await Bun.sleep(Math.min(left, 500));
      for (const m of preInvocation(crypto.randomUUID())) chunk(sid, `WRONG CONVERSATION ${m}`);
      for (const m of preInvocation(sid)) chunk(sid, `got: ${m}\n`);
    }
    chunk(sid, "slow answer");
    end();
  } else if (text.includes("die")) {
    chunk(sid, "partial");
    process.stderr.write("fatal error: out of fake memory\n");
    setTimeout(() => process.exit(3), 30);
  } else if (text.includes("refused-by-proxy")) { chunk(sid, "\n⚠ request failed (code 429): Ration spent · next at 15:00\n"); end(); }
  else if (text.includes("quota")) fail("Error 429, Message: You have exhausted your capacity on this model. Your quota will reset after 3h2m., Status: RESOURCE_EXHAUSTED");
  else if (text.includes("authfail")) fail("Error 401, Message: Request had invalid authentication credentials., Status: UNAUTHENTICATED");
  else if (text.includes("hang")) {
    const sleeper = spawn("sleep", ["60"], { stdio: "ignore", detached: true });
    note({ sleeper: sleeper.pid });
    cancel = () => end("cancelled");
    await start("call_1", "run_command", { CommandLine: "sleep 60", toolSummary: "Sleep" });
  } else if (text.includes("shell") || text.includes("ungated")) {
    const args = { CommandLine: "touch ran.txt", toolSummary: "Touch" };
    if (text.includes("ungated")) tool("call_1", "run_command", args, "in_progress");
    else if (!(await start("call_1", "run_command", args))) { chunk(sid, "refused"); return end(); }
    writeFileSync(join(process.cwd(), "ran.txt"), "ran");
    tool("call_1", "run_command", args, "completed", "ran");
    chunk(sid, "done");
    end();
  } else if (text.includes("search")) {
    const args = { query: "newest bun" };
    if (!(await start("call_1", "search_web", args))) return end();
    tool("call_1", "search_web", args, "completed"); // no output over ACP, as agy does it
    const log = join(own, "brain", sid, ".system_generated", "logs");
    mkdirSync(log, { recursive: true });
    writeFileSync(join(log, "transcript_full.jsonl"), [
      { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "search_web", args }] },
      { step_index: 2, type: "GENERIC", content: "Created At: now\nCompleted At: now\nVersion 9.9[1]\n\nSources:\n[1] Releases (https://example.test/releases)" },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    chunk(sid, "Version 9.9, https://example.test/releases");
    end();
  } else if (text.includes("individual")) {
    chunk(sid, "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 27m24s.\n");
    end();
  } else if (text.includes("delegate")) {
    // two subagents of one role, as agy logs them: only the brief tells them apart
    const gen = (id: string) => join(own, "brain", id, ".system_generated");
    const put = (id: string, rows: Json[]) => { mkdirSync(join(gen(id), "logs"), { recursive: true }); writeFileSync(join(gen(id), "logs", "transcript_full.jsonl"), rows.map((r, i) => JSON.stringify({ step_index: i, status: "DONE", created_at: new Date().toISOString(), ...r })).join("\n") + "\n"); };
    const kids = ["first brief", "second brief"].map((p) => ({ p, id: crypto.randomUUID() }));
    const said = (p: string) => ({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=now sender=${sid} priority=MESSAGE_PRIORITY_HIGH content=${p}\n</SYSTEM_MESSAGE>` });
    const read = { type: "PLANNER_RESPONSE", model: "gemini-fake-flash", input_tokens: 10, output_tokens: 5, tool_calls: [{ name: "read_file", args: { Path: "/x/a.md" } }] };
    const got = { type: "GENERIC", content: "Created At: now\nCompleted At: now\nfile text" };
    for (const [i, k] of kids.entries()) {
      const args = { Prompt: k.p, Role: "Reader", TypeName: "research" };
      if (!(await start(`call_${i}`, "invoke_subagent", args))) return end();
      put(k.id, [said(k.p)]);
      mkdirSync(join(gen(sid), "subagents"), { recursive: true });
      writeFileSync(join(gen(sid), "subagents", `${k.id}.json`), JSON.stringify({ conversationId: k.id, subagentDescriptor: { typeName: "research", role: "Reader" } }));
      tool(`call_${i}`, "invoke_subagent", args, "completed");
    }
    for (const k of kids) {
      if (!(await start(`${k.id}:call_9`, "read_file", { Path: "/x/a.md" }))) return end();
      put(k.id, [said(k.p), read, got]);
      tool(`${k.id}:call_9`, "read_file", { Path: "/x/a.md" }, "completed", "file text");
    }
    const report = { type: "PLANNER_RESPONSE", model: "gemini-fake-flash", input_tokens: 10, output_tokens: 5, tool_calls: [{ name: "send_message", args: { Recipient: sid, Message: `report on ${kids[0].p}` } }] };
    put(kids[0].id, [said(kids[0].p), read, got, report, { type: "GENERIC", content: "sent" }, { type: "PLANNER_RESPONSE", model: "gemini-fake-flash", content: "Finished." }]);
    await Bun.sleep(200);
    chunk(sid, "both started");
    if (text.includes("limit")) chunk(sid, "\n⚠ Individual quota reached. Resets in 1h.\n");
    end();
  } else if (text.includes("nametitle")) {
    chunk(sid, "named");
    update(sid, { sessionUpdate: "session_info_update", title: "Fake agy title" });
    end();
    if (text.includes("latename")) update(sid, { sessionUpdate: "session_info_update", title: "A later name" });
  } else if (text.includes("ask")) {
    const args = { question: "Colour?", options: [{ label: "Blue" }] };
    await mcp("app-ui", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
    note({ tools: ((await mcp("app-ui", "tools/list", {})).tools as Json[]).map((t) => t.name) });
    const lazy = { ServerName: "app-ui", ToolName: "ask_user", Arguments: args };
    const schema = { Path: join(own, "mcp", "app-ui", "ask_user.json") };
    if (await start("call_0", "read_file", schema)) tool("call_0", "read_file", schema, "completed", "{}"); // the schema read
    if (!(await start("call_1", "call_mcp_tool", lazy))) return end();
    const r = await mcp("app-ui", "tools/call", { name: "ask_user", arguments: args });
    const answer = (r.content as { text: string }[])[0].text;
    tool("call_1", "call_mcp_tool", lazy, "completed", answer);
    chunk(sid, `answer: ${answer}`);
    end();
  } else {
    chunk(sid, "**Thinking**\nhm\n\n", "agent_thought_chunk"); // agy ends some in a blank line
    chunk(sid, "echo: ");
    chunk(sid, text);
    update(sid, { sessionUpdate: "usage_update", used: 12, size: 1000, _meta: { antigravity: { turnUsage: usage } } });
    end();
  }
}

function handle(m: Json) {
  const params = (m.params ?? {}) as Json;
  const sid = String(params.sessionId ?? "");
  if (!m.method) {
    const outcome = ((m.result ?? {}) as { outcome?: { optionId?: string } }).outcome;
    answers.get(Number(m.id))?.(outcome?.optionId === "allow");
    return void answers.delete(Number(m.id));
  }
  note({ method: m.method, params });
  // like agy, the servers of the gemini dir's mcp_config.json are loaded with a session
  const open = () => {
    servers.clear(); mcpSession.clear();
    for (const s of (params.mcpServers ?? []) as { type?: string; name: string; url: string; headers?: { name: string; value: string }[] }[]) if (s.type === "http") servers.set(s.name, { url: s.url, headers: Object.fromEntries((s.headers ?? []).map((h) => [h.name, h.value])) });
    const cfg = join(geminiDir, "config", "mcp_config.json");
    if (!existsSync(cfg)) return;
    const config = (JSON.parse(readFileSync(cfg, "utf8")) as { mcpServers: Record<string, { serverUrl: string; headers: Record<string, string> }> }).mcpServers;
    note({ config });
    for (const [name, s] of Object.entries(config)) servers.set(name, { url: s.serverUrl, headers: s.headers });
  };
  const signedIn = () => !!account() || !!process.env.FAKE_KEYRING;
  switch (m.method) {
    case "initialize": return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
    case "session/new": {
      if (!signedIn()) return send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
      const sessionId = crypto.randomUUID();
      mkdirSync(store, { recursive: true });
      writeFileSync(record(sessionId), sessionId);
      open();
      return send({ id: m.id, result: { sessionId, models } });
    }
    case "session/resume": {
      if (!existsSync(record(sid))) return send({ id: m.id, error: { code: -32603, message: `Failed to read session ${sid}` } });
      open();
      return send({ id: m.id, result: { sessionId: sid, models } });
    }
    case "session/fork": {
      const at = /^step-(\d+)$/.exec(String(((params._meta as { jetbrains?: { air?: { fork?: { messageId?: string } } } })?.jetbrains?.air?.fork?.messageId) ?? ""));
      const turns = told(sid);
      if (!existsSync(record(sid)) || !at || Number(at[1]) >= turns.length * 2) return send({ id: m.id, error: { code: -32602, message: `conversation ${sid} has no such step to fork at` } });
      const sessionId = crypto.randomUUID();
      writeFileSync(record(sessionId), sessionId);
      tell(sessionId, turns.slice(0, Math.floor(Number(at[1]) / 2) + 1));
      open();
      return send({ id: m.id, result: { sessionId, models } });
    }
    case "session/set_model": return send({ id: m.id, result: {} });
    case "session/cancel": return cancel?.();
    case "session/prompt": return void prompt(m.id, sid, String((params.prompt as Json[]).at(-1)?.text ?? ""));
    default: return send({ id: m.id, error: { code: -32601, message: "Method not found" } });
  }
}

function acp() {
  note({ argv, account: account(), env: { keyringOff: process.env.DBUS_SESSION_BUS_ADDRESS ?? "", providerPlan: process.env.CT_PROVIDER_PLAN ?? "" } });
  let buf = "";
  process.stdin.on("data", (d) => {
    buf += d.toString();
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) handle(JSON.parse(line) as Json);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
// #endregion

if (argv[0] === "login") void login();
else if (argv[0] === "usage") usage();
else acp();
