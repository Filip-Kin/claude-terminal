// The Gemini provider (plugins/gemini) against a fake agy: no Google account, no network.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { dirname, join } from "path";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { modelRows } from "./plugins/gemini/models";
import { startupCommands } from "./plugins/gemini/startup";
import { subagentUsage } from "./plugins/gemini/record";
import { userInfo } from "os";
import { loadPlugins, providerForModel, providerModels, providerForSession, needsApproval, type LoadedProvider, type ProviderQueryArgs } from "./plugins";
import { replayTranscript } from "./app-runner";
import { bridgeMcp } from "./mcp-bridge";
import { errorLine, quotaLimit } from "./plugins/gemini/chat";
import { getSpawnedTranscript, listSpawned } from "./spawned";
import { parseUsage, tokenFileOf } from "./plugins/gemini/auth";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

const HOME = tmp.dir("ct-gemini-home-");
const STATE = tmp.dir("ct-gemini-state-");
const PLAN = tmp.dir("ct-gemini-plan-");
const TRACE = join(HOME, "trace.jsonl");
const FAKE = join(import.meta.dir, "plugins", "gemini", "fake-agent.ts");
const oldHome = process.env.HOME;
let p: LoadedProvider;

beforeAll(async () => {
  process.env.HOME = HOME;
  process.env.FAKE_TRACE = TRACE;
  await loadPlugins({ plugins: { gemini: { bin: FAKE, subagentPollMs: 50 } } }, import.meta.dir, STATE);
  p = providerForModel("gemini-fake-pro")!;
});
afterAll(() => { process.env.HOME = oldHome; delete process.env.FAKE_TRACE; });

type M = { type: string; subtype?: string; session_id?: string; error?: string; context?: unknown; event?: { type: string; delta?: { type: string; text?: string; thinking?: string } }; message?: { model?: string; content: Record<string, unknown>[] }; is_error?: boolean; usage?: Record<string, unknown> };
const trace = () => (existsSync(TRACE) ? readFileSync(TRACE, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const signIn = (home: string, email: string) => { mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true }); writeFileSync(tokenFileOf(home), email + "\n"); writeFileSync(`${tokenFileOf(home)}-session`, ""); };

function chat(opts: Partial<ProviderQueryArgs["options"]> = {}) {
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (queue.length) yield { type: "user", message: { role: "user", content: queue.shift()! }, parent_tool_use_id: null, origin: { kind: "human" } } as SDKUserMessage;
      await new Promise<void>((r) => { wake = r; });
    }
  }
  const sessionId = opts.resume ?? opts.sessionId ?? crypto.randomUUID();
  const q = p.spec.query({
    prompt: prompt(),
    options: { cwd: "/tmp", sessionId, systemPrompt: "APP-INSTRUCTIONS", mcpServers: {}, env: { ...process.env }, transcriptDir: p.transcriptDir, approve: async () => ({ allow: true }), done: async () => {}, skills: [], startup: async () => "", stop: async () => null, agentStart: async () => null, ...opts },
  });
  const it = q[Symbol.asyncIterator]();
  const seen: M[] = [];
  const until = async (done: (m: M) => boolean) => {
    const from = seen.length;
    for (;;) {
      const n = await it.next();
      if (n.done) throw new Error("query ended early");
      seen.push(n.value as M);
      if (done(n.value as M)) return seen.slice(from);
    }
  };
  const send = (text: string) => { queue.push(text); wake?.(); };
  return { q, sessionId, seen, send, until, turn: (text: string) => { send(text); return until((m) => m.type === "result"); } };
}
const text = (ms: M[]) => ms.map((m) => m.event?.delta?.text ?? "").join("");
const blocks = (ms: M[], type: string) => ms.flatMap((m) => m.message?.content ?? []).filter((b) => b.type === type);
const notice = (ms: M[]) => ms.find((m) => m.message?.model === "<synthetic>")!;
const file = (sid: string) => join(p.transcriptDir, "-tmp", `${sid}.jsonl`);

test("not signed in: no models, and a turn says why, asks for a sign-in and starts no CLI chat", async () => {
  expect(await providerModels()).toEqual({ models: [], pending: false, errors: [] });
  rmSync(TRACE, { force: true });
  const c = chat();
  const ms = await c.turn("hi");
  expect(ms.at(-1)).toMatchObject({ type: "result", subtype: "error_during_execution", is_error: true });
  expect(notice(ms)).toMatchObject({ error: "authentication_failed" });
  expect(blocks(ms, "text")[0].text).toBe("Gemini error: Shared sign-in missing");
  expect(trace()).toEqual([]);
  c.q.close();
});

test("models come from ACP; the plan's Claude models get an agy- id; owns covers both", async () => {
  signIn(HOME, "owner@example.test");
  expect((await providerModels(undefined, 30_000)).models.map((m) => m.id)).toEqual(["gemini-fake-pro", "gemini-fake-flash"]); // one row per model, Gemini only
  expect(providerForModel("agy-claude-opus-5-5")?.spec.id).toBe("gemini");
  expect(providerForModel("agy-claude-opus-5-5-high")?.spec.id).toBe("gemini");
  expect(providerForModel("claude-opus-5-5")).toBeUndefined();
  // not offered, still owned: a chat that has one opens
  for (const id of ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"]) expect(providerForModel(id)?.spec.id).toBe("gemini");
});

test("text and thinking stream; the system prompt is appended natively; agy's token counts go over unchanged", async () => {
  rmSync(TRACE, { force: true });
  const c = chat({ model: "agy-claude-opus-5-5-high", mcpServers: {
    a: { type: "stdio", command: "bun", args: ["x.ts"], env: { K: "v" } },
    b: { type: "http", url: "http://h", headers: { H: "1" } },
  } });
  const ms = await c.turn("hello");
  expect(ms[0]).toMatchObject({ type: "system", subtype: "init", session_id: c.sessionId });
  expect(text(ms)).toBe("echo: hello");
  expect(ms.map((m) => m.event?.delta?.thinking ?? "").join("")).toBe("**Thinking**\nhm\n\n"); // one blank line, though the chunk brought its own
  expect(ms.at(-1)).toMatchObject({ subtype: "success", usage: { input_tokens: 6, output_tokens: 7, cache_read_input_tokens: 4, output_tokens_details: { thinking_tokens: 2 } }, context: { used: 12, max: 1000 } });
  const t = trace();
  expect(t.find((x) => x.argv).argv).toEqual(["acp", "--gemini-dir", join(STATE, "gemini", "chats", c.sessionId, ".gemini"), "--disable-telemetry"]);
  const session = t.find((x) => x.method === "session/new").params;
  expect(session.mcpServers).toEqual([
    { name: "a", command: "bun", args: ["x.ts"], env: [{ name: "K", value: "v" }] },
    { type: "http", name: "b", url: "http://h", headers: [{ name: "H", value: "1" }] },
  ]);
  expect(session._meta.antigravity.systemPrompt).toEqual({ append: "APP-INSTRUCTIONS" });
  expect(t.find((x) => x.method === "session/set_model").params.modelId).toBe("claude-opus-5-5-high"); // agy's own id
  expect(t.find((x) => x.method === "session/prompt").params.prompt).toEqual([{ type: "text", text: "hello" }]);
  const written = readFileSync(file(c.sessionId), "utf8");
  expect(written).not.toContain("APP-INSTRUCTIONS");
  const usageLine = written.trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.message.usage);
  expect(usageLine.message).toMatchObject({ model: "agy-claude-opus-5-5-high", usage: { input_tokens: 6, output_tokens: 7, cache_read_input_tokens: 4 } });
  expect(providerForSession(c.sessionId)?.spec.id).toBe("gemini");
  expect((await replayTranscript(file(c.sessionId))).some((e) => e.t === "thinking")).toBe(true);
  c.q.close();
});

test("a web search shows its query and, from agy's log, its results and source links", async () => {
  const c = chat();
  const ms = await c.turn("search please");
  expect(blocks(ms, "tool_use")[0]).toMatchObject({ name: "WebSearch", input: { query: "newest bun" } });
  const res = blocks(ms, "tool_result")[0];
  expect(res.is_error).toBe(false);
  expect(res.content).toStartWith("Version 9.9");
  expect(res.content).toContain("https://example.test/releases");
  expect(text(ms)).toContain("Version 9.9");
  c.q.close();
});

test("the app's in-process tools reach the chat through the bridge, under their Claude names", async () => {
  rmSync(TRACE, { force: true });
  const asked: string[] = [];
  const ui = createSdkMcpServer({ name: "app-ui", tools: [tool("ask_user", "Ask", { question: z.string(), options: z.array(z.object({ label: z.string() })) }, async (a) => { asked.push(a.question); return { content: [{ type: "text" as const, text: "Blue" }] }; })] });
  const bridge = await bridgeMcp({ "app-ui": ui });
  const url = (bridge.servers["app-ui"] as { url: string }).url;
  expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(401); // the token is required
  const c = chat({ mcpServers: bridge.servers as ProviderQueryArgs["options"]["mcpServers"] });
  const ms = await c.turn("ask me");
  expect(asked).toEqual(["Colour?"]);
  expect(trace().find((x) => x.tools).tools).toEqual(["ask_user"]);
  const args = trace().find((x) => x.argv).argv;
  expect(args[2]).toBe(join(STATE, "gemini", "chats", c.sessionId, ".gemini")); // its own dir, for the tool timeout
  expect(trace().find((x) => x.config).config["app-ui"]).toMatchObject({ serverUrl: url, timeoutSeconds: 86400 });
  expect(trace().find((x) => x.method === "session/new").params.mcpServers).toEqual([]);
  expect(blocks(ms, "tool_use")).toHaveLength(1); // the schema file read is not a card
  expect(blocks(ms, "tool_use")[0]).toMatchObject({ name: "mcp__app-ui__ask_user", input: { question: "Colour?", options: [{ label: "Blue" }] } });
  expect(text(ms)).toBe("answer: Blue");
  c.q.close();
  expect(existsSync(join(STATE, "gemini", "chats", c.sessionId))).toBe(false); // its bearer token goes with it
  expect(existsSync(join(HOME, ".gemini", "antigravity-cli", "conversations"))).toBe(true);
  bridge.close();
  await expect(fetch(url)).rejects.toThrow();
});

test("interrupt cancels the turn; close leaves no process, a detached tool included", async () => {
  rmSync(TRACE, { force: true });
  let allowed!: () => void;
  const answered = new Promise<void>((r) => { allowed = r; });
  const c = chat({ approve: async () => { allowed(); return { allow: true }; } });
  c.send("hang");
  await c.until((m) => m.type === "assistant");
  await answered; // a cancel that overtakes the permission answer reads as a refusal, not a cancel
  await Bun.sleep(200);
  await c.q.interrupt!();
  const ms = await c.until((m) => m.type === "result");
  expect(ms.at(-1)).toMatchObject({ subtype: "success" });
  expect(blocks(ms, "tool_result")[0]).toMatchObject({ content: "Cancelled", is_error: true });
  const agent = trace()[0].pid, sleeper = trace().find((x) => x.sleeper).sleeper;
  expect(alive(agent)).toBe(true);
  c.q.close();
  await Bun.sleep(2000);
  expect(alive(agent)).toBe(false);
  expect(alive(sleeper)).toBe(false);
});

test("resume on a new process and on another plan keeps the same agy session", async () => {
  const a = chat();
  await a.turn("one");
  a.q.close();
  const gid = JSON.parse(readFileSync(join(STATE, "gemini", "sessions", `${a.sessionId}.json`), "utf8")).geminiSessionId;
  signIn(PLAN, "second@example.test");
  rmSync(TRACE, { force: true });
  const b = chat({ resume: a.sessionId, planHome: PLAN });
  const ms = await b.turn("two");
  expect(trace().find((x) => x.argv)).toMatchObject({ account: "second@example.test" });
  expect(trace().find((x) => x.method === "session/resume").params.sessionId).toBe(gid);
  expect(trace().some((x) => x.method === "session/new")).toBe(false);
  expect(lstatSync(join(PLAN, ".gemini", "antigravity-cli", "conversations")).isSymbolicLink()).toBe(true);
  expect(text(ms)).toBe("echo: two");
  b.q.close();
});

test("a session that cannot be resumed gets the transcript as context", async () => {
  const a = chat();
  await a.turn("remember the blue door");
  a.q.close();
  writeFileSync(join(STATE, "gemini", "sessions", `${a.sessionId}.json`), JSON.stringify({ geminiSessionId: "gone-gone-gone" }));
  rmSync(TRACE, { force: true });
  const b = chat({ resume: a.sessionId });
  await b.turn("what door");
  const sent = trace().find((x) => x.method === "session/prompt").params.prompt.map((x: { text: string }) => x.text).join("");
  expect(sent).toContain("User: remember the blue door");
  b.q.close();
});

test("a dead child, a quota error and a dead login each end the turn with one line; the next turn works", async () => {
  const c = chat();
  const dead = await c.turn("die");
  expect(notice(dead).message!.content[0].text).toContain("out of fake memory");
  expect(text(await c.turn("back"))).toBe("echo: back");
  const q = await c.turn("quota");
  expect(notice(q).message!.content[0].text).toBe("Gemini error: You have exhausted your capacity on this model. Your quota will reset after 3h2m.");
  expect(notice(q).error).toBeUndefined();
  expect(text(q)).toBe(""); // agy's error text is not streamed as a reply
  const a = await c.turn("authfail");
  expect(notice(a).message!.content[0].text).toBe("Gemini error: Request had invalid authentication credentials.");
  expect(notice(a).error).toBe("authentication_failed");
  expect(text(await c.turn("still here"))).toBe("echo: still here");
  expect((await replayTranscript(file(c.sessionId))).some((e) => e.t === "notice" && String((e as { text: string }).text).startsWith("Subscription limit reached. This turn will auto-resume around "))).toBe(true);
  c.q.close();
});

test("a refusal from the shared plan proxy is an error line, not reply text", async () => {
  const c = chat();
  const r = await c.turn("refused-by-proxy");
  expect(notice(r).message!.content[0].text).toBe("Gemini error: Ration spent · next at 15:00");
  expect(text(r)).toBe("");
  c.q.close();
});

test("errorLine takes the API message", () => {
  expect(errorLine(new Error("\n⚠ agent executor error: x: Error 400, Message: API key not valid., Status: INVALID_ARGUMENT, Details: []\n"))).toBe("Gemini error: API key not valid.");
});

test("sign-in: a link, then the code, into the home given, away from the keyring", async () => {
  const flow = p.spec.plans!.signin;
  const home = tmp.dir("ct-gemini-signin-");
  rmSync(TRACE, { force: true });
  expect(await flow.start(home)).toEqual({ url: "https://accounts.google.com/o/oauth2/auth?client_id=fake&state=1" });
  expect(await flow.finish!("wrong-code-1234")).toEqual({ error: "Code not accepted. Log in again" });
  expect(p.spec.plans!.signedIn(home)).toBe(false);
  await flow.start(home);
  expect(await flow.finish!("good-third")).toEqual({ account: "third@example.test" });
  expect(p.spec.plans!.signedIn(home)).toBe(true);
  expect(trace().find((x) => x.login)).toMatchObject({ login: home, keyringOff: "unix:path=/nonexistent", fileStorage: "1" });
  expect(p.spec.plans!.env!(home)).toEqual({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" });
});

test("limits are the model group's two windows", async () => {
  expect(await p.spec.plans!.limits!(null, "gemini-fake-pro")).toEqual({ sevenDay: { utilization: 25, resetsAt: "2027-01-01T00:00:00Z" }, fiveHour: { utilization: 50, resetsAt: "2027-01-01T00:00:00Z" } });
  // only the Gemini group is read, whatever model a chat has
  expect(await p.spec.plans!.limits!(null, "agy-claude-opus-5-5-high")).toEqual(await p.spec.plans!.limits!(null, "gemini-fake-pro"));
  expect(parseUsage({ command: { data: {} } })).toBeNull();
});

test("every tool asks before it runs; a refusal reaches the model and no tool runs", async () => {
  signIn(HOME, "owner@example.test");
  const dir = tmp.dir("ct-gemini-cwd-"), asked: unknown[] = [], finished: string[] = [];
  let allow = false;
  const c = chat({ cwd: dir, approve: async (call) => { asked.push(call); return { allow }; }, done: async (call, result) => { finished.push(`${call.name}:${result}`); } });
  const refused = await c.turn("shell");
  expect(asked[0]).toMatchObject({ name: "Bash", kind: "execute", input: { command: "touch ran.txt" } });
  expect(existsSync(join(dir, "ran.txt"))).toBe(false);
  expect(blocks(refused, "tool_result")[0]).toMatchObject({ is_error: true });
  expect(finished).toEqual([]);
  allow = true;
  await c.turn("shell");
  expect(existsSync(join(dir, "ran.txt"))).toBe(true);
  expect(finished).toEqual(["Bash:ran"]);
  c.q.close();
});

test("a tool that runs without asking ends the turn: the permission hook is not working", async () => {
  const c = chat({ cwd: tmp.dir("ct-gemini-cwd-") });
  const ms = await c.turn("ungated");
  expect(ms.at(-1)).toMatchObject({ is_error: true });
  expect(String(blocks(ms, "text").at(-1)!.text)).toContain("permission gate not active");
  c.q.close();
});

test("which calls need a card", () => {
  const need = (name: string, kind: string) => needsApproval({ id: "1", name, kind, input: {} }, "/work");
  for (const k of ["read", "search", "fetch", "think"]) expect(need("x", k)).toBe(false);
  for (const k of ["execute", "edit", "delete", "move", "other", ""]) expect(need("x", k)).toBe(true);
  expect(need("mcp__app-ui__ask_user", "execute")).toBe(false);
  expect(need("mcp__app-ui__show_widget", "execute")).toBe(false);
  expect(need("mcp__plugin-mail__send", "execute")).toBe(true);
  expect(need("mcp__other__list", "read")).toBe(true);
});

test("a read outside the chat's folder needs a card", () => {
  const root = tmp.dir("ct-reads-"), cwd = join(root, "work"), own = join(root, "own"), out = join(root, "secret");
  for (const d of [cwd, join(root, "store"), out]) mkdirSync(d);
  symlinkSync(join(root, "store"), own); // a chat's gemini dir links the saved conversations
  writeFileSync(join(cwd, "a.txt"), "a");
  writeFileSync(join(out, "key"), "k");
  symlinkSync(out, join(cwd, "link"));
  const need = (path: string | undefined, kind = "read", name = "Read") => needsApproval({ id: "1", name, kind, input: path === undefined ? {} : { file_path: path }, readRoots: [own] }, cwd);
  for (const p of [join(cwd, "a.txt"), "a.txt", cwd, join(cwd, "not-yet"), join(own, "step.txt"), join(root, "store", "step.txt"), `file://${own}/step.txt`]) expect([p, need(p)]).toEqual([p, false]);
  for (const p of [join(out, "key"), "/etc/passwd", "~/.ssh/id", `file://${join(out, "key")}`, `file://localhost${cwd}/a.txt`, `file://${cwd}/%2e%2e/secret/key`, `${cwd}/link/key`, `${cwd}/link/../a.txt`, `${cwd}x`, "../secret/key", ""]) expect([p, need(p)]).toEqual([p, true]);
  expect(need(undefined)).toBe(true); // a Read that names no file
  expect(need(undefined, "read", "list_resources")).toBe(false);
  expect(need(join(out, "key"), "search", "Grep")).toBe(true);
});

test("hidden files and secret names inside the chat's folder need a card", () => {
  const root = tmp.dir("ct-hidden-"), cwd = join(root, "work"), own = join(cwd, ".gemini", "own");
  for (const d of [cwd, own, join(cwd, ".ssh"), join(cwd, "sub", ".config"), join(cwd, "src")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(cwd, ".ssh", "known"), "k");
  symlinkSync(join(cwd, ".ssh"), join(cwd, "plain")); // a plain name that leads to a hidden folder
  symlinkSync(join(cwd, "src"), join(cwd, ".link")); // a hidden name that leads to a plain one
  const need = (path: string) => needsApproval({ id: "1", name: "Read", kind: "read", input: { file_path: path }, readRoots: [own] }, cwd);
  const hidden = [".env", ".ssh/known", ".config/x", ".claude/settings.json", ".gemini/GEMINI.md", ".git/config", "sub/.config/y", ".netrc", "plain/known", ".link/a.ts"];
  const secret = ["a.pem", "b.KEY", "c.p12", "d.kdbx", "id_rsa", "id_rsa.pub", "id_ed25519", "my-token.txt", "Secrets.yml", "aws_credentials", "prod.env"];
  for (const p of [...hidden, ...secret.map((n) => `sub/${n}`), join(cwd, ".env")]) expect([p, need(p)]).toEqual([p, true]);
  for (const p of ["src/a.ts", "environment.md", "keys.md", "pem/readme", "sub/monkey.txt", "src/env"]) expect([p, need(p)]).toEqual([p, false]);
  expect(need(join(own, "brain", "out.txt"))).toBe(false); // agy's own files, hidden folder and all
});

test("agy's models make one row each, the levels in the effort list; every old full id still has its row", () => {
  const real = [["gemini-4-neon-high", "Gemini Neon (High)"], ["gemini-4-neon-xhigh", "Gemini Neon (XHigh)"], ["gemini-4-neon-medium", "Gemini Neon (Medium)"], ["gemini-4-neon-low", "Gemini Neon (Low)"],
    ["gemini-pro-orchestrator", "Orchestrator (Carbon)"], ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"], ["agy-claude-opus-5-5-low", "Claude Opus 5.5 (Low)"], ["gemini-4-carbon-medium", "Gemini Carbon (Medium)"],
    ["gemini-4-carbon-high", "Gemini Carbon (High)"], ["gemini-4-carbon-low", "Gemini Carbon (Low)"], ["gemini-helium-low", "Gemini Helium (Low)"], ["gemini-helium-medium", "Gemini Helium (Medium)"], ["gemini-new", "Gemini New"]];
  const rows = modelRows([...real, ["agy-gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"], ["gemini-4-hydrogen-high", "Gemini Hydrogen (High)"]].map(([id, name]) => ({ id, name })));
  // no Orchestrator, Claude or GPT row
  expect(rows.map((r) => r.label)).toEqual(["Gemini Neon", "Gemini Carbon", "Gemini Helium", "Gemini Hydrogen", "Gemini New"]);
  expect(rows[0]).toMatchObject({ id: "gemini-4-neon", effort: "medium", description: "Frontier intelligence, fast on complex work" });
  expect(rows[0].efforts!.map((e) => [e.label, e.model])).toEqual([["Low", "gemini-4-neon-low"], ["Medium", "gemini-4-neon-medium"], ["High", "gemini-4-neon-high"], ["Extra", "gemini-4-neon-xhigh"]]);
  expect(rows[1].efforts!.map((e) => e.id)).toEqual(["low", "medium", "high"]);
  expect([rows[4].id, rows[4].efforts, rows[4].description]).toEqual(["gemini-new", undefined, undefined]);
  for (const [id] of real.filter(([id]) => id.startsWith("gemini-") && !id.includes("orchestrator"))) expect([id, rows.filter((r) => r.id === id || r.efforts?.some((e) => e.model === id)).length]).toEqual([id, 1]);
  expect(JSON.stringify(rows.map((r) => [r.id, r.efforts?.map((e) => e.model)]))).not.toMatch(/orchestrator|agy-/);
});

test("the commands a folder would run by itself: where they are found, what changes the key, and a refusal starts no process", async () => {
  const root = tmp.dir("ct-startup-"), repo = join(root, "repo"), cwd = join(repo, "a", "b");
  const put = (file: string, body: unknown) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body)); };
  const hook = (command: string) => ({ h: { PreInvocation: [{ type: "command", command }] } });
  mkdirSync(cwd, { recursive: true });
  expect(startupCommands(cwd)).toBeNull();
  put(join(root, ".agents", "hooks.json"), hook("above-the-repository"));
  put(join(repo, ".git"), "gitdir: elsewhere\n");
  put(join(repo, ".agents", "hooks.json"), { h: { PreToolUse: [{ matcher: "*", hooks: [{ command: "repo-pre" }] }] } });
  put(join(repo, "a", ".agent", "mcp_config.json"), { mcpServers: { x: { command: "mcp-cmd", args: ["-y"], env: { A: "1" } }, r: { serverUrl: "https://example.test" } } });
  put(join(cwd, "_agents", "plugins", "p", "hooks.json"), { hooks: { SessionStart: [{ command: "plug-start", args: ["z"] }] } });
  put(join(cwd, "_agent", "plugins", "q", "mcp.json"), { mcpServers: { q: { command: "plug-mcp" } } });
  put(join(cwd, ".agents", "plugins.json"), { entries: [{ path: "vendor/pl" }] });
  put(join(repo, "a", "vendor", "pl", "hooks.json"), hook("by-manifest-a"));
  put(join(repo, "vendor", "pl", "hooks.json"), hook("by-manifest-root"));
  put(join(cwd, ".agents", "agents", "ag.md"), "---\nname: ag\nmcpServers:\n- name: m\n  command: agent-mcp\nhooks:\n- //tools/agent-hooks.json\n---\nx\n");
  put(join(repo, "tools", "agent-hooks.json"), hook("agent-hook"));
  put(join(repo, ".gemini", "config.json"), { personal_customization_dir: "people/{user}" });
  put(join(repo, "people", userInfo().username, ".agents", "hooks.json"), hook("redirected"));
  put(join(cwd, ".agents", "hooks.json"), "{ not json");
  const found = startupCommands(cwd)!;
  const all = found.commands.join("\n");
  for (const c of ["repo-pre", "A=1 mcp-cmd -y", "plug-start z", "plug-mcp", "agent-mcp", "agent-hook", "by-manifest-root", "redirected", ".agents/hooks.json: unreadable"]) expect(all).toContain(c);
  expect(all).not.toContain("above-the-repository");
  expect(startupCommands(cwd)!.hash).toBe(found.hash);
  put(join(repo, ".agents", "hooks.json"), hook("changed"));
  expect(startupCommands(cwd)!.hash).not.toBe(found.hash);

  // a refusal: no agy process, one line
  let asked = 0;
  const c = chat({ cwd: repo, startup: async () => { asked++; return null; } });
  const before = trace().filter((t) => t.method === "session/prompt").length;
  const ms = await c.turn("hello");
  expect(ms.at(-1)).toMatchObject({ is_error: true, errors: ["Folder hooks denied"] });
  expect(trace().filter((t) => t.method === "session/prompt").length).toBe(before);
  expect(asked).toBe(1);
  c.q.close();
});

test("a page never waits on a provider's models: pending first, the list on a later load", async () => {
  let release!: () => void;
  const slow = new Promise<void>((r) => { release = r; });
  const spec = p.spec, real = spec.models;
  spec.models = async () => { await slow; return [{ id: "gemini-late", label: "Late" }]; };
  const homes = () => [join(PLAN, "never-asked")];
  try {
    const from = Date.now();
    expect(await providerModels(homes)).toEqual({ models: [], pending: true, errors: [] });
    expect(Date.now() - from).toBeLessThan(1000);
    release();
    await Bun.sleep(20);
    expect((await providerModels(homes)).models.map((m) => m.id)).toEqual(["gemini-late"]);
  } finally { spec.models = real; }
});


test("subagents' model calls are counted once each, their own subagents' included", () => {
  const dir = tmp.dir("ct-subusage-"), brain = join(dir, "antigravity-cli", "brain");
  const row = (step: number, model: string, input: number, output: number) => JSON.stringify({ step_index: step, type: "PLANNER_RESPONSE", model, input_tokens: input, cache_read_tokens: 3, output_tokens: output });
  const put = (file: string, body: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); };
  const logs = (id: string) => join(brain, id, ".system_generated", "logs");
  put(join(brain, "main", ".system_generated", "subagents", "a.json"), "{}");
  put(join(brain, "a", ".system_generated", "subagents", "b.json"), "{}");
  put(join(logs("main"), "transcript_full.jsonl"), row(1, "gemini-x-high", 1000, 1000)); // the main model's: in agy's turn counts
  put(join(logs("a"), "chunks", "transcript_full", "00000000.jsonl"), [row(1, "gemini-x-high", 10, 1), row(3, "gemini-x-high", 10, 1)].join("\n"));
  put(join(logs("a"), "transcript_full.jsonl"), [row(3, "gemini-x-high", 10, 1), "{half"].join("\n"));
  put(join(logs("b"), "transcript_full.jsonl"), row(1, "gemini-y-low", 5, 2));
  const seen: Record<string, number> = {};
  expect(subagentUsage(dir, "main", seen)).toEqual([{ model: "gemini-x-high", input: 20, output: 2, cacheRead: 6 }, { model: "gemini-y-low", input: 5, output: 2, cacheRead: 3 }]);
  expect(subagentUsage(dir, "main", seen)).toEqual([]);
  put(join(logs("a"), "transcript_full.jsonl"), row(5, "gemini-x-high", 7, 7));
  expect(subagentUsage(dir, "main", seen)).toEqual([{ model: "gemini-x-high", input: 7, output: 7, cacheRead: 3 }]);
});

test("a used-up plan is a limit with its reset time, never a reply", async () => {
  const c = chat(), before = Date.now();
  const ms = await c.turn("individual");
  expect(text(ms)).toBe("");
  const limit = (notice(ms) as { limit?: { resetsAt: number } }).limit!;
  expect(limit.resetsAt - before).toBeGreaterThanOrEqual((27 * 60 + 24) * 1000);
  expect(limit.resetsAt - before).toBeLessThan((27 * 60 + 34) * 1000);
  c.q.close();
  expect(quotaLimit("Your quota will reset after 3d2h1m0.5s. exhausted your capacity", 0)).toEqual({ resetsAt: ((3 * 24 + 2) * 3600 + 60.5) * 1000 });
  expect(quotaLimit("Individual quota reached.")).toEqual({ resetsAt: null });
  expect(quotaLimit("Connection reset in transit")).toBeNull();
});

test("subagents get Claude's card and their own transcript; none of their calls are in the chat", async () => {
  const c = chat();
  type Sys = M & { tool_use_id?: string; status?: string; summary?: string; usage?: { tool_uses: number } };
  const ms = (await c.turn("delegate")) as Sys[];
  const cards = blocks(ms, "tool_use");
  expect(cards.map((b) => [b.name, (b.input as { prompt: string }).prompt])).toEqual([["Agent", "first brief"], ["Agent", "second brief"]]);
  const ended = ms.filter((m) => m.subtype === "task_notification");
  expect(ended).toMatchObject([{ tool_use_id: cards[0].id, status: "completed", summary: "report on first brief" }]);
  expect(ms.filter((m) => m.subtype === "task_progress" && m.tool_use_id === cards[1].id).at(-1)?.usage?.tool_uses).toBe(1);
  const ctx = { dataDir: p.transcriptDir, claudeDir: HOME };
  const list = async () => { const r = await listSpawned(ctx, c.sessionId); if ("error" in r) throw new Error(r.error); return cards.map((b) => r.items.find((i) => i.toolUseId === b.id)!); };
  expect((await list()).map((i) => [i.label, i.detail, i.status])).toEqual([["Reader", "research", "finished"], ["Reader", "research", "running"]]);
  const one = await getSpawnedTranscript(ctx, c.sessionId, (await list())[0].key, null);
  if ("error" in one) throw new Error(one.error);
  expect(one.events.map((e) => e.t)).toEqual(["user", "tool_use", "tool_result", "tool_use", "tool_result", "text", "model"]);
  expect(one.events[0]).toMatchObject({ text: "first brief" });
  expect(one.events[1]).toMatchObject({ name: "Read", input: { file_path: "/x/a.md" } });
  c.q.close(); // the engine is gone: the second one will not report
  expect((await list()).map((i) => i.status)).toEqual(["finished", "failed"]);
  const again = await replayTranscript(file(c.sessionId));
  expect(again.filter((e) => e.t === "tool_use").length).toBe(2);
  expect(again.filter((e) => e.t === "agent_done").map((e) => (e as { status: string }).status)).toEqual(["completed", "stopped"]);
});

test("a used-up plan stops the subagents that still run", async () => {
  const c = chat();
  const ms = await c.turn("delegate limit");
  expect(ms.filter((m) => m.subtype === "task_notification").map((m) => (m as { status?: string }).status)).toEqual(["completed", "stopped"]);
  expect((notice(ms) as { limit?: unknown }).limit).toBeDefined();
  c.q.close();
});
