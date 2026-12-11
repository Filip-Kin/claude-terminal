// plugins.ts
// Plug-ins for the chat app. A plug-in is a folder with a plugin.json manifest and optional
// server.ts (tools, routes, prompt lines), app.tsx (widgets, tool cards; bundled by app/build.ts),
// styles.css (appended to the app stylesheet) and overlay.js (appended to the terminal overlay).
//
// Where plug-ins come from: <repo>/plugins (first-party) and every folder in config.json
// `pluginDirs`. A plug-in id in `pluginsDisabled` is skipped. In a guest container only plug-ins
// whose manifest says `"guests": true` load.
//
// Trust: a plug-in runs in this process with the same rights as the core. Only the owner of an
// install adds plug-in folders. A plug-in that throws while loading is turned off and reported
// (GET /app/api/plugins); the rest of the server keeps running.
//
// Plug-in server code gets everything through ctx (zod included), so it needs no imports and can
// live in any folder without node_modules. Types for authors: `import type { PluginCtx } from "<repo>/plugins"`
// (erased at run time). Front-end types: app/plugin-api.ts.

import { join, resolve } from "path";
import { existsSync, readdirSync, readFileSync, statSync, mkdirSync } from "fs";
import { createSdkMcpServer, tool, type McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

export const PLUGIN_API = 1; // bump on a breaking change to PluginCtx or the app plug-in shape
export const PLUGIN_API_MIN = 1; // oldest api a manifest may declare and still load
const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const WIDGET_DATA_MAX = 1024 * 1024; // bytes of JSON a widget may send back

// #region types
export type WidgetSpec = { description: string; props?: Record<string, string> }; // props: name -> one-line description
export type StdioMcp = { command: string; args?: string[]; env?: Record<string, string> };
export type PluginManifest = {
  id: string;
  name: string;
  version: string;
  api: number;
  description?: string;
  server?: string; // default "server.ts" when the file exists
  app?: string; // default "app.tsx" when the file exists
  styles?: string; // default "styles.css" when the file exists
  overlay?: string; // default "overlay.js" when the file exists
  mcp?: Record<string, StdioMcp>; // stdio MCP servers; "${dir}" in command/args/env is the plug-in folder
  widgets?: Record<string, WidgetSpec>;
  guests?: boolean; // load in guest containers too
};
export type WidgetResult = { data: unknown } | { cancelled: true };
export type ToolCall = {
  conversationId: string;
  cwd: string;
  // Show one of this plug-in's widgets in the chat and wait until the person submits or cancels.
  showWidget: (widget: string, props?: Record<string, unknown>, title?: string) => Promise<WidgetResult>;
};
type ToolText = { content: { type: "text"; text: string }[]; isError?: boolean };
export type ToolHandler = (args: Record<string, unknown>, call: ToolCall) => Promise<ToolText | string> | ToolText | string;
export type RouteHandler = (req: Request, info: { sub: string; url: URL }) => Promise<Response> | Response;
export interface PluginCtx {
  id: string;
  dir: string;
  config: Record<string, unknown>; // config.json plugins.<id>
  stateDir: string; // writable folder for this plug-in's state, created on load
  z: typeof z;
  log: (...a: unknown[]) => void;
  tool: (name: string, description: string, shape: Record<string, z.ZodTypeAny>, fn: ToolHandler) => void;
  route: (method: string, sub: string, fn: RouteHandler) => void; // served at /app/api/p/<id>/<sub>
  prompt: (...lines: string[]) => void; // added to every chat's system prompt
}
export type PluginInfo = {
  id: string; name: string; version: string; dir: string;
  status: "loaded" | "failed" | "disabled";
  error?: string;
  app: boolean; widgets: string[]; tools: string[];
};
type ToolDef = { name: string; description: string; shape: Record<string, z.ZodTypeAny>; fn: ToolHandler };
type Loaded = {
  m: PluginManifest; dir: string;
  tools: ToolDef[];
  routes: Map<string, RouteHandler>; // "<METHOD> <sub>"
  prompt: string[];
  info: PluginInfo;
};
// #endregion

// #region discovery (also used by app/build.ts, so no server state here)
export type PluginConfig = { pluginDirs?: string[]; pluginsDisabled?: string[]; plugins?: Record<string, Record<string, unknown>> };
export type Found = { m: PluginManifest; dir: string } | { error: string; dir: string; id?: string };

function readManifest(dir: string): Found {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8")); }
  catch (e) { return { dir, error: `plugin.json: ${errText(e)}` }; }
  const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id : undefined;
  if (!id || !ID_RE.test(id)) return { dir, id, error: "plugin.json: id must be lowercase letters, digits and dashes" };
  if (typeof m.name !== "string" || !m.name) return { dir, id, error: "plugin.json: name missing" };
  if (typeof m.api !== "number" || m.api < PLUGIN_API_MIN || m.api > PLUGIN_API) return { dir, id, error: `plugin.json: api ${String(m.api)} not supported (this build: ${PLUGIN_API_MIN}-${PLUGIN_API})` };
  const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : undefined);
  const widgets = obj(m.widgets) as Record<string, WidgetSpec> | undefined;
  const mcp = obj(m.mcp) as Record<string, StdioMcp> | undefined;
  for (const k of Object.keys(widgets || {})) if (!NAME_RE.test(k) || typeof widgets![k]?.description !== "string") return { dir, id, error: `plugin.json: widget ${k} needs a name of letters, digits, _ or - and a description` };
  for (const k of Object.keys(mcp || {})) if (!NAME_RE.test(k) || typeof mcp![k]?.command !== "string") return { dir, id, error: `plugin.json: mcp ${k} needs a name of letters, digits, _ or - and a command` };
  const pick = (key: "server" | "app" | "styles" | "overlay", file: string) => {
    const v = m[key];
    if (typeof v === "string") return existsSync(join(dir, v)) ? v : undefined;
    return existsSync(join(dir, file)) ? file : undefined;
  };
  const man: PluginManifest = {
    id, name: m.name, version: String(m.version || "0.0.0"), api: m.api,
    ...(typeof m.description === "string" ? { description: m.description } : {}),
    server: pick("server", "server.ts"), app: pick("app", "app.tsx"), styles: pick("styles", "styles.css"), overlay: pick("overlay", "overlay.js"),
    mcp, widgets, guests: m.guests === true,
  };
  return { m: man, dir };
}

// Every plug-in folder in the repo's plugins/ and the configured dirs, in that order. A folder is a
// plug-in when it holds plugin.json; a dir may also hold a repo of several plug-ins one level down.
export function discoverPlugins(cfg: PluginConfig, repoDir: string, inGuest = false): { found: Found[]; disabled: Set<string> } {
  const roots = [join(repoDir, "plugins"), ...(cfg.pluginDirs || [])].map((d) => resolve(d));
  const disabled = new Set(cfg.pluginsDisabled || []);
  const out: Found[] = [];
  const seen = new Set<string>();
  const visit = (dir: string, depth: number) => {
    if (existsSync(join(dir, "plugin.json"))) {
      const f = readManifest(dir);
      const id = "m" in f ? f.m.id : f.id;
      if (id && seen.has(id)) { out.push({ dir, id, error: `duplicate id ${id}` }); return; }
      if (id) seen.add(id);
      if ("m" in f && inGuest && !f.m.guests) return; // owner-only plug-in in a guest container
      out.push(f);
      return;
    }
    if (depth >= 2) return;
    let names: string[] = [];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const n of names) {
      if (n.startsWith(".") || n === "node_modules") continue;
      const p = join(dir, n);
      try { if (statSync(p).isDirectory()) visit(p, depth + 1); } catch { /* vanished */ }
    }
  };
  for (const r of roots) visit(r, 0);
  return { found: out, disabled };
}
// #endregion

// #region registry
const loaded = new Map<string, Loaded>();
const infos: PluginInfo[] = [];

function errText(e: unknown): string { return e instanceof Error ? e.message : String(e); }
function sub$(s: string, dir: string) { return s.replaceAll("${dir}", dir); }

export async function loadPlugins(cfg: PluginConfig, repoDir: string, stateRoot: string, inGuest = false): Promise<PluginInfo[]> {
  loaded.clear(); infos.length = 0;
  const { found, disabled } = discoverPlugins(cfg, repoDir, inGuest);
  for (const f of found) {
    if (!("m" in f)) {
      console.error(`[plugin] ${f.id || f.dir}: ${f.error}`);
      infos.push({ id: f.id || f.dir, name: f.id || f.dir, version: "", dir: f.dir, status: "failed", error: f.error, app: false, widgets: [], tools: [] });
      continue;
    }
    const { m, dir } = f;
    const info: PluginInfo = { id: m.id, name: m.name, version: m.version, dir, status: "loaded", app: !!m.app, widgets: Object.keys(m.widgets || {}), tools: [] };
    if (disabled.has(m.id)) { infos.push({ ...info, status: "disabled" }); continue; }
    const L: Loaded = { m, dir, tools: [], routes: new Map(), prompt: [], info };
    const stateDir = join(stateRoot, m.id);
    try {
      mkdirSync(stateDir, { recursive: true });
      if (m.server) {
        const ctx: PluginCtx = {
          id: m.id, dir, config: cfg.plugins?.[m.id] || {}, stateDir, z,
          log: (...a) => console.log(`[plugin ${m.id}]`, ...a),
          tool: (name, description, shape, fn) => {
            if (!NAME_RE.test(name)) throw new Error(`bad tool name ${name}`);
            if (L.tools.some((t) => t.name === name)) throw new Error(`duplicate tool ${name}`);
            L.tools.push({ name, description, shape, fn });
          },
          route: (method, sub, fn) => { L.routes.set(`${method.toUpperCase()} ${sub.replace(/^\/+/, "")}`, fn); },
          prompt: (...lines) => { L.prompt.push(...lines); },
        };
        const mod = await import(join(dir, m.server));
        const init = mod.default;
        if (typeof init !== "function") throw new Error(`${m.server} must export a default function (ctx) => void`);
        await init(ctx);
      }
      info.tools = L.tools.map((t) => t.name);
      loaded.set(m.id, L);
      console.log(`[plugin] ${m.id} ${m.version} loaded (${L.tools.length} tools, ${L.routes.size} routes, ${info.widgets.length} widgets)`);
    } catch (e) {
      info.status = "failed"; info.error = errText(e).slice(0, 300);
      console.error(`[plugin] ${m.id}: failed to load: ${info.error}`);
    }
    infos.push(info);
  }
  return infos;
}

export function pluginInfos(): PluginInfo[] { return infos.map((i) => ({ ...i })); }
export function widgetSpec(plugin: string, widget: string): WidgetSpec | undefined { return loaded.get(plugin)?.m.widgets?.[widget]; }

// MCP servers for one conversation: an in-process server per plug-in with tools (bound to this
// conversation, so a tool can show a widget in it) and every manifest stdio server.
export function pluginMcpServers(bind: { conversationId: string; cwd: string; requestWidget: (plugin: string, widget: string, props: Record<string, unknown>, title?: string) => Promise<WidgetResult> }): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const L of loaded.values()) {
    const id = L.m.id;
    if (L.tools.length) {
      const call: ToolCall = {
        conversationId: bind.conversationId, cwd: bind.cwd,
        showWidget: (widget, props, title) => {
          if (!L.m.widgets?.[widget]) return Promise.reject(new Error(`unknown widget ${id}/${widget}`));
          return bind.requestWidget(id, widget, props || {}, title);
        },
      };
      out[`plugin-${id}`] = createSdkMcpServer({
        name: `plugin-${id}`,
        tools: L.tools.map((t) => tool(t.name, t.description, t.shape, async (args: Record<string, unknown>) => {
          try {
            const r = await t.fn(args, call);
            return typeof r === "string" ? { content: [{ type: "text" as const, text: r }] } : r;
          } catch (e) {
            console.error(`[plugin ${id}] tool ${t.name} failed:`, errText(e));
            return { content: [{ type: "text" as const, text: `${t.name} failed: ${errText(e)}` }], isError: true };
          }
        })),
      });
    }
    for (const [name, s] of Object.entries(L.m.mcp || {})) {
      out[`plugin-${id}-${name}`] = {
        type: "stdio", command: sub$(s.command, L.dir), args: (s.args || []).map((a) => sub$(a, L.dir)),
        ...(s.env ? { env: Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, sub$(v, L.dir)])) } : {}),
      };
    }
  }
  return out;
}

// Lines for the chat system prompt: each plug-in's own lines, then one line per widget so Claude
// knows what show_widget can open.
export function pluginPrompt(): string {
  const lines: string[] = [];
  for (const L of loaded.values()) {
    lines.push(...L.prompt);
    for (const [w, spec] of Object.entries(L.m.widgets || {})) {
      const props = Object.entries(spec.props || {}).map(([k, d]) => `${k}: ${d}`).join("; ");
      lines.push(`- show_widget plugin "${L.m.id}" widget "${w}": ${spec.description}${props ? ` Props: ${props}.` : ""}`);
    }
  }
  if (!lines.length) return "";
  return ["", "Plug-ins in this app (mcp__app-ui__show_widget opens a card in the chat and returns what the person submits, as JSON):", ...lines].join("\n");
}

// /app/api/p/<id>/<sub> -> the plug-in's route, or null when no plug-in route matches.
export async function pluginRoute(req: Request, path: string): Promise<Response | null> {
  const m = /^\/app\/api\/p\/([a-z0-9-]+)\/(.*)$/.exec(path);
  if (!m) return null;
  const L = loaded.get(m[1]);
  const fn = L?.routes.get(`${req.method} ${m[2]}`);
  if (!fn) return new Response(JSON.stringify({ error: "no such plug-in route" }), { status: 404, headers: { "Content-Type": "application/json" } });
  try { return await fn(req, { sub: m[2], url: new URL(req.url) }); }
  catch (e) {
    console.error(`[plugin ${m[1]}] route ${req.method} ${m[2]} failed:`, errText(e));
    return new Response(JSON.stringify({ error: errText(e) }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
}

// The terminal overlay scripts of every loaded plug-in, appended to /_ct/overlay.js.
export function pluginOverlayJs(): string {
  let s = "";
  for (const L of loaded.values()) {
    if (!L.m.overlay) continue;
    try { s += `\n;/* plugin ${L.m.id} */\n(function(){try{\n${readFileSync(join(L.dir, L.m.overlay), "utf8")}\n}catch(e){console.error("[plugin ${L.m.id}] overlay",e)}})();\n`; }
    catch (e) { console.error(`[plugin ${L.m.id}] overlay unreadable: ${errText(e)}`); }
  }
  return s;
}
// #endregion
