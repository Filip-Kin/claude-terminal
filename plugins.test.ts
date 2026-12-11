// Plug-in loader and widget round trip (plugins.ts, app-runner show_widget). Fixtures: plugin-fixtures/.
import { test, expect, beforeAll } from "bun:test";
import { join } from "path";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { discoverPlugins, loadPlugins, pluginInfos, pluginMcpServers, pluginPrompt, pluginRoute, pluginOverlayJs, widgetSpec } from "./plugins";
import { Conversation, widgetResultOf } from "./app-runner";

const FIX = join(import.meta.dir, "plugin-fixtures");
const EMPTY_REPO = mkdtempSync(join(tmpdir(), "ct-plugins-repo-")); // no plugins/ folder
const STATE = mkdtempSync(join(tmpdir(), "ct-plugins-state-"));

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
  const dup = mkdtempSync(join(tmpdir(), "ct-plugins-dup-"));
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
