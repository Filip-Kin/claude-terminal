// The Gemini provider (plugins/gemini) against a fake agy: no Google account, no network.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { join } from "path";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { loadPlugins, providerForModel, providerModels, providerForSession, needsApproval, type LoadedProvider, type ProviderQueryArgs } from "./plugins";
import { replayTranscript } from "./app-runner";
import { bridgeMcp } from "./mcp-bridge";
import { errorLine } from "./plugins/gemini/chat";
import { parseUsage, publishShared, sharedProblem, tokenFileOf, type AuthDeps } from "./plugins/gemini/auth";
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
  await loadPlugins({ plugins: { gemini: { bin: FAKE, guestShareDir: join(HOME, "no-share") } } }, import.meta.dir, STATE);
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
    options: { cwd: "/tmp", sessionId, systemPrompt: "APP-INSTRUCTIONS", mcpServers: {}, env: { ...process.env }, transcriptDir: p.transcriptDir, approve: async () => ({ allow: true }), done: async () => {}, ...opts },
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
  expect((await providerModels(undefined, 30_000)).models.map((m) => m.id)).toEqual(["gemini-fake-pro", "gemini-fake-flash", "agy-claude-opus-5-5-high"]);
  expect(providerForModel("agy-claude-opus-5-5-high")?.spec.id).toBe("gemini");
  expect(providerForModel("claude-opus-5-5")).toBeUndefined();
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
  expect(ms.map((m) => m.event?.delta?.thinking ?? "").join("")).toContain("hm");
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
  const c = chat();
  c.send("hang");
  await c.until((m) => m.type === "assistant");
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
  expect((await replayTranscript(file(c.sessionId))).some((e) => e.t === "notice" && String((e as { text: string }).text).includes("exhausted"))).toBe(true);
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
  expect(await p.spec.plans!.limits!(null, "agy-claude-opus-5-5-high")).toEqual({ sevenDay: { utilization: 0, resetsAt: null }, fiveHour: { utilization: 10, resetsAt: null } });
  expect(parseUsage({ command: { data: {} } })).toBeNull();
});

test("the shared token file is copied for guests only into an existing folder, and removed with the login", () => {
  const share = join(HOME, "share");
  const d = { sharedMount: join(HOME, "no-mount"), log: () => {} } as unknown as AuthDeps;
  publishShared(share, d);
  expect(existsSync(share)).toBe(false);
  mkdirSync(share);
  publishShared(share, d);
  const copy = join(share, "antigravity-oauth-token-unified");
  expect(readFileSync(copy, "utf8")).toBe("owner@example.test\n");
  expect(statSync(copy).mode & 0o777).toBe(0o640);
  rmSync(tokenFileOf(HOME));
  publishShared(share, d);
  expect(existsSync(copy)).toBe(false);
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

test("a shared plan with no token file says so: guest and host; a box that shares nothing is silent", () => {
  const dir = tmp.dir("ct-gemini-share-"), mount = join(dir, "mount"), share = join(dir, "share"), said: string[] = [];
  const d = { sharedMount: mount, log: (...a: unknown[]) => { said.push(a.join(" ")); } } as unknown as AuthDeps;
  const old = process.env.HOME;
  process.env.HOME = join(dir, "home"); // no login here
  try {
    expect(sharedProblem(share, d)).toBeNull();
    mkdirSync(mount); // a guest with an empty mount
    expect(sharedProblem(share, d)).toBe("Shared sign-in missing");
    rmSync(mount, { recursive: true });
    mkdirSync(share); // a host that shares, not signed in
    expect(sharedProblem(share, d)).toBe("Shared sign-in missing");
    expect(said.length).toBe(2);
    signIn(join(dir, "home"), "owner@example.test");
    expect(sharedProblem(share, d)).toBeNull();
    expect(existsSync(join(share, "antigravity-oauth-token-unified"))).toBe(true);
  } finally { process.env.HOME = old; }
});
