// Plug-in loader and widget round trip (plugins.ts, app-runner show_widget). Fixtures: plugin-fixtures/.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { join } from "path";
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";

import { discoverPlugins, loadPlugins, pluginInfos, pluginMcpServers, pluginPrompt, pluginRoute, pluginOverlayJs, widgetSpec, pluginHooks, runPluginCollectors, providerForModel, providerForSession, providerModels, providerTranscriptRoots, pluginAsset, installPlugin, updatePlugin, removePlugin, setPluginEnabled, providerList } from "./plugins";
import { Conversation, widgetResultOf, replayTranscript } from "./app-runner";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

const FIX = join(import.meta.dir, "plugin-fixtures");
const EMPTY_REPO = tmp.dir("ct-plugins-repo-"); // no plugins/ folder
const STATE = tmp.dir("ct-plugins-state-");

beforeAll(async () => {
  await loadPlugins({ pluginDirs: [FIX], plugins: { echo: { greeting: "hi" } } }, EMPTY_REPO, STATE);
});

test("a good plug-in loads; a throwing one and a wrong api are reported, not fatal", () => {
  const by = Object.fromEntries(pluginInfos().map((p) => [p.id, p]));
  expect(by.echo.status).toBe("loaded");
  expect(by.echo.tools).toEqual(["ask_pad"]);
  expect(by.echo.widgets).toEqual(["pad"]);
  expect(by.echo.app).toBe(true);
  expect(by.broken.status).toBe("failed");
  expect(by.broken.error).toContain("boom");
  expect(by.badapi.status).toBe("failed");
  expect(by.badapi.error).toContain("api 99 not supported");
  expect(by["owner-only"].status).toBe("loaded");
});

test("guests load only plug-ins marked guests:true; pluginsDisabled skips by id", () => {
  const g = discoverPlugins({ pluginDirs: [FIX] }, EMPTY_REPO, true).found.map((f) => ("m" in f ? f.m.id : f.id));
  expect(g).toContain("echo");
  expect(g).not.toContain("owner-only");
  expect(discoverPlugins({ pluginDirs: [FIX], pluginsDisabled: ["echo"] }, EMPTY_REPO).disabled.has("echo")).toBe(true);
});

test("a duplicate id is refused", () => {
  const dup = tmp.dir("ct-plugins-dup-");
  mkdirSync(join(dup, "echo2"));
  writeFileSync(join(dup, "echo2", "plugin.json"), JSON.stringify({ id: "echo", name: "Echo 2", version: "1", api: 1 }));
  const found = discoverPlugins({ pluginDirs: [FIX, dup] }, EMPTY_REPO).found;
  expect(found.some((f) => !("m" in f) && f.error === "duplicate id echo")).toBe(true);
});

test("routes, prompt, overlay and MCP servers", async () => {
  const r = await pluginRoute(new Request("http://x/app/api/p/echo/ping"), "/app/api/p/echo/ping");
  expect(await r!.json()).toEqual({ pong: "echo", config: { greeting: "hi" } });
  expect((await pluginRoute(new Request("http://x/app/api/p/echo/nope"), "/app/api/p/echo/nope"))!.status).toBe(404);
  expect(await pluginRoute(new Request("http://x/app/api/other"), "/app/api/other")).toBeNull();
  const p = pluginPrompt();
  expect(p).toContain("- echo: test plug-in");
  expect(p).toContain('widget "pad": A text box; returns {text}. Props: hint: placeholder text.');
  expect(pluginOverlayJs()).toContain("window.__echoOverlay = 1;");
  const servers = pluginMcpServers({ conversationId: "c", cwd: "/tmp", requestWidget: async () => ({ cancelled: true }) });
  expect(Object.keys(servers).sort()).toEqual(["plugin-echo", "plugin-echo-files"]);
  expect(servers["plugin-echo-files"]).toEqual({ type: "stdio", command: "bun", args: ["run", join(FIX, "echo", "mcp.ts")] });
  expect(widgetSpec("echo", "pad")?.description).toBe("A text box; returns {text}.");
  expect(widgetSpec("echo", "nope")).toBeUndefined();
});

test("a widget blocks until answered, then returns the data; close cancels an open one", async () => {
  const c = new Conversation("t-widget", { cwd: "/tmp" });
  const events: unknown[] = [];
  c.subscribe((e) => events.push(e));
  const p = c.requestWidget("echo", "pad", { hint: "x" }, "Pad");
  const open = c.listPendingWidgets();
  expect(open).toHaveLength(1);
  expect(c.statusInfo().waiting).toBe(true);
  expect(c.answerWidget("nope", { data: 1 })).toBe(false);
  expect(c.answerWidget(open[0].widgetId, { data: { text: "hello" } })).toBe(true);
  expect(await p).toEqual({ data: { text: "hello" } });
  expect(c.listPendingWidgets()).toHaveLength(0);
  expect(events).toContainEqual(expect.objectContaining({ t: "widget", widgetId: open[0].widgetId, plugin: "echo", widget: "pad", props: { hint: "x" }, title: "Pad" }));
  expect(events).toContainEqual(expect.objectContaining({ t: "widget_done", widgetId: open[0].widgetId, result: { data: { text: "hello" } } }));
  const p2 = c.requestWidget("echo", "pad", {});
  c.close();
  expect(await p2).toEqual({ cancelled: true });
});

test("a plug-in tool's showWidget goes through the conversation", async () => {
  const seen: string[] = [];
  const servers = pluginMcpServers({ conversationId: "c", cwd: "/tmp", requestWidget: async (pl, w) => { seen.push(`${pl}/${w}`); return { data: { text: "ok" } }; } });
  const srv = servers["plugin-echo"] as { instance?: { _registeredTools?: Record<string, { handler?: (a: unknown, x: unknown) => Promise<{ content: { text: string }[] }>; callback?: (a: unknown, x: unknown) => Promise<{ content: { text: string }[] }> }> } };
  const t = srv.instance?._registeredTools?.ask_pad;
  const fn = t?.handler || t?.callback;
  expect(typeof fn).toBe("function");
  const out = await fn!({ hint: "h" }, {});
  expect(out.content[0].text).toBe('{"text":"ok"}');
  expect(seen).toEqual(["echo/pad"]);
});

test("widgetResultOf reads a transcript tool result", () => {
  expect(widgetResultOf('{"data":{"a":1}}')).toEqual({ data: { a: 1 } });
  expect(widgetResultOf('{"cancelled":true}')).toEqual({ cancelled: true });
  expect(widgetResultOf("No widget x/y in this app.")).toEqual({ data: "No widget x/y in this app." });
});

test("themes are listed and validated", () => {
  const echo = pluginInfos().find((p) => p.id === "echo")!;
  expect(echo.themes).toEqual([{ id: "echo-retro", label: "Echo retro", base: "light" }]);
  const d = tmp.dir("ct-plugins-theme-");
  mkdirSync(join(d, "t1"));
  writeFileSync(join(d, "t1", "plugin.json"), JSON.stringify({ id: "t1", name: "T1", version: "1", api: 1, themes: [{ id: "dark", label: "X" }] }));
  const f = discoverPlugins({ pluginDirs: [d] }, EMPTY_REPO).found[0];
  expect("error" in f && f.error).toContain("a theme needs an id");
  mkdirSync(join(d, "t2"));
  writeFileSync(join(d, "t2", "plugin.json"), JSON.stringify({ id: "t2", name: "T2", version: "1", api: 1, themes: [{ id: "echo-retro", label: "Copy" }] }));
  writeFileSync(join(d, "t1", "plugin.json"), JSON.stringify({ id: "t1", name: "T1", version: "1", api: 1 }));
  const all = discoverPlugins({ pluginDirs: [FIX, d] }, EMPTY_REPO).found;
  expect(all.some((x) => "error" in x && x.error === "theme echo-retro already used by echo")).toBe(true);
});

test("a pre tool hook refuses a matching call and leaves others alone", async () => {
  const hooks = pluginHooks({ conversationId: "c", cwd: "/tmp", requestWidget: async () => ({ cancelled: true }) });
  const m = hooks.PreToolUse!.find((h) => h.matcher === "^Bash$")!;
  const ev = (command: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "t1", session_id: "s", transcript_path: "", cwd: "/tmp" });
  const sig = { signal: new AbortController().signal };
  expect(await m.hooks[0](ev("ls echo-forbidden") as never, "t1", sig)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "echo fixture refuses it" } });
  expect(await m.hooks[0](ev("ls") as never, "t1", sig)).toEqual({});
});

test("plug-in collectors run with the db and their own state dir", async () => {
  const { Database } = await import("bun:sqlite");
  const db = new Database(":memory:");
  const st = tmp.dir("ct-plugins-coll-");
  await runPluginCollectors({ pluginDirs: [FIX] }, EMPTY_REPO, st, db);
  expect(readFileSync(join(st, "echo", "collected"), "utf8")).toBe("1");
});

test("a provider model runs through the plug-in's engine and its transcript is found again", async () => {
  expect(providerForModel("fake-1")?.spec.id).toBe("fake-llm");
  expect(providerForModel("claude-opus-5-5")).toBeUndefined();
  expect((await providerModels()).models.map((m) => m.id)).toEqual(["fake-1"]);
  const id = crypto.randomUUID();
  const c = new Conversation(id, { cwd: "/tmp/ct-fake", model: "fake-1" });
  expect(c.providerId()).toBe("fake-llm");
  const events: { t: string; text?: string }[] = [];
  c.subscribe((e) => events.push(e as { t: string; text?: string }));
  const done = new Promise<void>((res) => c.subscribe((e) => { if ((e as { t: string }).t === "result") res(); }));
  void c.run("hello", "cid1", true);
  await done;
  const text = events.filter((e) => e.t === "text_delta" || e.t === "text").map((e) => e.text).join("");
  expect(text).toContain("echo: hello");
  expect(providerForSession(id)?.spec.id).toBe("fake-llm");
  const tdir = providerTranscriptRoots()[0];
  const replay = await replayTranscript(join(tdir, "-tmp-ct-fake", `${id}.jsonl`));
  expect(replay.some((e) => e.t === "text" && String(e.text).startsWith("echo: hello"))).toBe(true);
  c.close();
});

test("a plug-in front end is compiled on load and served against the page's React", async () => {
  const echo = pluginInfos().find((p) => p.id === "echo")!;
  expect(echo.appUrl).toMatch(/^\/app\/api\/p-asset\/echo\/app-[a-z0-9]+\.js$/);
  expect(echo.stylesUrl).toMatch(/^\/app\/api\/p-asset\/echo\/styles-[a-f0-9]+\.css$/);
  const js = await pluginAsset(echo.appUrl!)!.text();
  expect(js).toContain("globalThis.__ct");
  expect(js).toContain("__ct.jsxRuntime"); // JSX goes through the page's own runtime
  expect(js).not.toContain("react.production"); // React itself is not bundled into the plug-in
  expect(await pluginAsset(echo.stylesUrl!)!.text()).toContain(".echo-card");
  expect(pluginAsset("/app/api/p-asset/echo/nope.js")!.status).toBe(404);
});

test("install from git, update, switch off and on, remove: all without a restart", async () => {
  const G = ["-c", "user.name=t", "-c", "user.email=t@t"];
  const src = tmp.dir("ct-plugins-src-");
  const sh = (args: string[]) => { const r = Bun.spawnSync(["git", ...args], { cwd: src }); if (r.exitCode !== 0) throw new Error(r.stderr.toString()); };
  writeFileSync(join(src, "plugin.json"), JSON.stringify({ id: "gitplug", name: "Git plug", version: "1.0.0", api: 1 }));
  writeFileSync(join(src, "server.ts"), 'export default function (ctx) { ctx.route("GET", "v", () => new Response("one")); }');
  sh(["init", "-q", "-b", "main"]); sh(["add", "-A"]); sh([...G, "commit", "-qm", "v1"]);
  const ask = async () => (await pluginRoute(new Request("http://x/app/api/p/gitplug/v"), "/app/api/p/gitplug/v"))!.text();

  await expect(installPlugin("not a url")).rejects.toThrow("Git URL needed");
  const info = await installPlugin(`file://${src}`);
  expect(info).toMatchObject({ id: "gitplug", source: "installed", status: "loaded" });
  expect(await ask()).toBe("one");
  await expect(installPlugin(`file://${src}`)).rejects.toThrow("Plug-in gitplug already installed");

  writeFileSync(join(src, "server.ts"), 'export default function (ctx) { ctx.route("GET", "v", () => new Response("two")); }');
  sh([...G, "commit", "-qam", "v2"]);
  await updatePlugin("gitplug");
  expect(await ask()).toBe("two"); // the reload imported the new server.ts, not the cached one

  await setPluginEnabled("gitplug", false);
  expect(pluginInfos().find((p) => p.id === "gitplug")?.status).toBe("disabled");
  expect((await pluginRoute(new Request("http://x/app/api/p/gitplug/v"), "/app/api/p/gitplug/v"))!.status).toBe(404);
  await setPluginEnabled("gitplug", true);
  expect(await ask()).toBe("two");

  await expect(removePlugin("echo")).rejects.toThrow("echo was not installed from Settings");
  await setPluginEnabled("gitplug", false);
  await removePlugin("gitplug");
  expect(pluginInfos().some((p) => p.id === "gitplug")).toBe(false);
  // switched off, removed, installed again: it comes back on (2026-12-10: it came back off)
  expect((await installPlugin(`file://${src}`)).status).toBe("loaded");
  await removePlugin("gitplug");
  expect(pluginInfos().find((p) => p.id === "echo")?.status).toBe("loaded");
});

test("a provider is its plug-in: another id, or a second provider, fails that plug-in's load", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ct-provid-"));
  const one = (id: string, body: string) => {
    mkdirSync(join(repo, "plugins", id), { recursive: true });
    writeFileSync(join(repo, "plugins", id, "plugin.json"), JSON.stringify({ api: 1, id, name: id, version: "1.0.0", server: "server.ts" }));
    writeFileSync(join(repo, "plugins", id, "server.ts"), `export default function (ctx) { const p = (id) => ctx.provider({ id, label: id, owns: () => false, models: () => [], query: () => {} }); ${body} }`);
  };
  one("mismatch", 'p("other");');
  one("twice", 'p("twice"); p("twice");');
  const infos = await loadPlugins({}, repo, mkdtempSync(join(tmpdir(), "ct-provid-state-")));
  expect(infos.map((i) => [i.id, i.status, i.error])).toEqual([["mismatch", "failed", "provider id other must be the plug-in id mismatch"], ["twice", "failed", "one provider per plug-in"]]);
  expect(providerList()).toEqual([]);
  rmSync(repo, { recursive: true, force: true });
});
