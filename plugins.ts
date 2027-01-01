// plugins.ts
// Plug-ins for the chat app. A plug-in is a folder with a plugin.json manifest and optional
// server.ts (tools, routes, prompt lines), app.tsx (front-end slots; compiled per plug-in by buildAssets below),
// styles.css (served per plug-in, linked by the page) and overlay.js (appended to the terminal overlay).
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

import { inGuest } from "./plan.ts";
import { guestLink } from "./shared-proxy-guest.ts";
// named here so a guest's copy of the server (built from server.ts's imports) holds what a plug-in's
// proxy half imports
export type { Schema } from "./shared-proxy-schema.ts";
import type { MemoryAccess } from "./provider-instructions.ts";
import type { ProviderSkill } from "./provider-claude-config.ts";
import { matches } from "./provider-hooks.ts";
import { basename, dirname, join, resolve } from "path";
import { existsSync, readdirSync, readFileSync, statSync, mkdirSync, writeFileSync, renameSync, rmSync, realpathSync } from "fs";
import { createSdkMcpServer, tool, type McpServerConfig, type HookCallbackMatcher, type HookEvent, type HookJSONOutput, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

export const PLUGIN_API = 1; // bump on a breaking change to PluginCtx or the app plug-in shape
export const PLUGIN_API_MIN = 1; // oldest api a manifest may declare and still load
const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const WIDGET_DATA_MAX = 1024 * 1024; // bytes of JSON a widget may send back

// #region types
export type WidgetSpec = { description: string; props?: Record<string, string> }; // props: name -> one-line description
export type ThemeSpec = { id: string; label: string; base: "dark" | "light" }; // body.theme-p-<id>; CSS in the plug-in styles.css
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
  collector?: string; // default "collector.ts" when the file exists; run by collector.ts every tick
  themes?: ThemeSpec[];
  mcp?: Record<string, StdioMcp>; // stdio MCP servers; "${dir}" in command/args/env is the plug-in folder
  widgets?: Record<string, WidgetSpec>;
  guests?: boolean; // load in guest containers too
};
export type WidgetResult = { data: unknown } | { cancelled: true };
export type ToolCall = {
  conversationId: string;
  run?: string; // the Claude process that calls, CT_RUN in its environment: two can run one conversation
  cwd: string;
  // Show one of this plug-in's widgets in the chat and wait until the person submits or cancels.
  showWidget: (widget: string, props?: Record<string, unknown>, title?: string) => Promise<WidgetResult>;
};
type ToolText = { content: { type: "text"; text: string }[]; isError?: boolean };
export type ToolHandler = (args: Record<string, unknown>, call: ToolCall) => Promise<ToolText | string> | ToolText | string;
// Tool hooks. A pre hook may refuse the call or rewrite its input, and may show a widget (call.showWidget)
// and wait for the person first, which is how an approval gate works. A post hook only observes.
export type ToolEvent = { tool: string; input: Record<string, unknown>; toolUseId: string; conversationId: string; cwd: string };
export type PreToolResult = void | { decision?: "allow" | "deny"; reason?: string; input?: Record<string, unknown> };
export type PreToolHook = (ev: ToolEvent, call: ToolCall) => Promise<PreToolResult> | PreToolResult;
export type PostToolHook = (ev: ToolEvent & { result: unknown }, call: ToolCall) => Promise<void> | void;
export type HookOpts = { timeoutSec?: number; failClosed?: boolean }; // failClosed: a throwing pre hook blocks the tool
export type CollectorCtx = { db: import("bun:sqlite").Database; config: Record<string, unknown>; stateDir: string; log: (...a: unknown[]) => void };
// A model provider (for example Codex). The core chat drives it exactly like the Agent SDK: query()
// returns an async iterable of SDK-shaped messages (system/init with session_id, stream_event,
// assistant, user tool_result, result), so streaming, asks, widgets and status all work unchanged.
// Its transcript goes to options.transcriptDir/<project>/<sessionId>.jsonl in Claude Code's JSONL
// format; the chat list, replay, search and delete read it from there, and so do the usage collectors.
// An engine that names its conversations may also send {type:"system", subtype:"title", title} during a
// new chat's first turn: the list shows it unless the person set a title. Without one the list cuts a
// title from the first message.
// A prompt message may carry `context`: text for the model with this turn (what hooks added). It is not
// the person's, so it stays out of the transcript's user row.
export type ProviderPrompt = SDKUserMessage & { context?: string };
export type ProviderQueryArgs = {
  prompt: AsyncIterable<ProviderPrompt>;
  options: {
    cwd: string; model?: string; resume?: string; sessionId?: string;
    systemPrompt: string; // the app's chat instructions and plug-in lines (the claude_code preset is Claude's own)
    mcpServers: Record<string, McpServerConfig>; // stdio/http servers; in-process (type "sdk") ones need the SDK
    env: Record<string, string | undefined>; // includes plans.env(planHome)
    transcriptDir: string;
    // The skills a Claude chat in this folder has: `dir` holds SKILL.md (Agent Skills format). The engine
    // lists them to its model and runs `/<name>`; a use shows as a tool_use "Skill" {skill: name}.
    skills: ProviderSkill[];
    planHome?: string | null; // the chat's plan: a connected plan's home, or null for the shared login
    // An edit and rerun, for a provider with `rewind`: continue the history of `resume` up to and with the
    // transcript row whose uuid is resumeSessionAt, under a new session id (send it in init) and in a new
    // transcript that starts with the kept rows. A copied row holds its counts in `copiedUsage`, not
    // message.usage: they are counted already. The old session stays as it is.
    resumeSessionAt?: string; forkSession?: boolean;
    // The permission gate. A provider asks approve() before every tool runs and runs it only on allow;
    // it calls done() after an allowed tool finished. Missing or failed answers count as a refusal.
    // The hooks of the person's Claude settings run in here (provider-hooks.ts), so a provider adds only
    // what its engine can take: `reason` goes to the model with a refusal; `input` replaces the call's
    // input (Claude's names, as in GateCall; an engine that cannot change a call refuses it); `context` is
    // text for the model before it goes on. Rows the call follows from are in the transcript by then.
    approve: (call: GateCall) => Promise<{ allow: boolean; reason?: string; input?: Record<string, unknown>; context?: string }>;
    done: (call: GateCall, result: string, failed?: boolean) => Promise<{ context?: string } | void>;
    // Call when the model ends its turn (or a subagent ends: `agent`), before the result is sent, with its
    // last words. A string back: write it as a user row with isMeta and hand it to the model, which goes on.
    // `again`: the model is working because of such a string.
    stop: (ev: { text: string; again: boolean; agent?: GateAgent }) => Promise<string | null>;
    // A subagent starts. The answer is text for it.
    agentStart: (agent: GateAgent) => Promise<string | null>;
    // Call before starting an engine process and before each turn. It shows the person what
    // startupCommands() found. The answer is a key for that set ("" nothing to run), which a live
    // process must have been started under, or null: refused, so no process and no turn.
    startup: () => Promise<string | null>;
  };
};
// Commands an engine would run by itself in a folder (hooks, servers its files name), without asking
// through approve(). hash changes whenever the files behind them do.
export type { ProviderSkill };
export type StartupCommands = { hash: string; commands: string[] };
// name and input as Claude Code names them ("Bash", "Write", "mcp__server__tool"); kind is the ACP
// tool kind: read, search, fetch, think, execute, edit, delete, move or other. readRoots: folders of
// the provider's own files for this chat (tool output, tool schemas), read with no card like the chat's.
// agent: the subagent that makes the call, absent for the chat's own model.
export type GateAgent = { id: string; type: string; transcript?: string };
export type GateCall = { id: string; name: string; input: Record<string, unknown>; kind: string; readRoots?: string[]; agent?: GateAgent };
// inject: puts a message in front of the running turn's next model call. Resolves true once the model has
// it, false when the turn ended first. Absent: a message for a busy chat waits for the turn to end.
// While a turn runs a provider may push { type: "system", subtype: "turn_usage", rows: { model, usage }[] },
// the turn's tokens so far that are in no transcript yet; the turn's result ends their count.
export type ProviderQuery = AsyncIterable<unknown> & { close: () => void; interrupt?: () => Promise<void>; setModel?: (model: string) => Promise<void>; inject?: (text: string) => Promise<boolean> };
// icon: the maker's mark as inline SVG (one colour; the page paints it in the text colour). A model
// without one takes its provider's.
// efforts: the reasoning levels of one row, lowest first, each with the id that runs the model at
// that level: that id is the chat's choice, what query() and setModel() get and what transcripts hold.
// effort: the level a new pick starts on. description: one short line under the name.
export type ModelEffort = { id: string; label: string; model: string };
export type ProviderModel = { id: string; label: string; icon?: string; description?: string; efforts?: ModelEffort[]; effort?: string };
// Plans. The core owns the plan records, their names, the selection and each chat's choice; the
// provider only knows how to sign an account in to a directory and how to use one. A "home" is that
// directory (the core makes one per connected plan); null is the shared plan, the provider's default
// login on this box.
export type LimitWindow = { utilization: number | null; resetsAt: string | null }; // utilization in percent, resetsAt ISO
export type ProviderLimits = { fiveHour?: LimitWindow | null; sevenDay?: LimitWindow | null }; // omit a window the provider lacks
export type QuotaTokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
// margin: the true value lies between points / margin and points * margin.
export type QuotaShare = { week: number | null; fiveHour: number | null; margin: number };
// Two sign-in shapes. Both show the link `start` returns, with its `userCode` when there is one to
// type there. Then either the person pastes a code back (`finish`), or nothing comes back and the
// core polls `status` until it stops saying pending, or gives up (device-code flows).
export type SigninResult = { account?: string } | { error: string }; // account identifies who signed in
export type ProviderSignin = {
  start: (home: string) => Promise<{ url: string; userCode?: string } | { error: string }>;
  cancel: () => void; // ends a started sign-in; safe with none running
} & (
  | { finish: (code: string) => Promise<SigninResult>; status?: never }
  | { status: () => Promise<{ pending: true } | SigninResult>; finish?: never }
);
// A shared plan that guest containers use without its login (docs/plugins.md, Shared plan proxy). Two
// halves. The host half (SharedProxy, in the owner's server) keeps the login and hands out short-lived
// credentials. The proxy half (ProxySide, the default export of `module`, a file that imports nothing
// from the server) runs in the proxy's own containers: it decides what a guest may send and see.
export type ProxyRequest = { method: string; path: string; query: string; body: Uint8Array };
export type ProxyFacts = Record<string, string>; // what the host tells the proxy about the login, for example a project
// refuse: one short line. model: the call draws on the plan (rationed, limited and counted for the
// guest). stream: a good answer is server-sent events, each passed through event(); any other answer
// goes through clean().
// input: about how many tokens the request holds, counted when its answer names no number.
export type ProxyAdmit = { refuse: string; status: number } | { body: string; model?: string; input?: number; stream?: boolean };
export type ProxyUsage = { input: number; output: number; cacheRead: number }; // input without the cached part
export type ProxySide = {
  upstream: string; // the only origin calls go to, https://host
  paths: readonly string[]; // the only paths, each with its exact query
  small?: readonly string[]; // those of them whose request is never over 64 KB
  headers?: readonly string[]; // request headers that go upstream beside user-agent and accept
  admit: (req: ProxyRequest, facts: ProxyFacts) => ProxyAdmit; // the allow-list: refuse all it does not know
  clean: (path: string, status: number, answer: string, facts: ProxyFacts) => string; // allow-list of an answer, errors included
  event: (path: string, event: unknown, facts: ProxyFacts) => unknown; // the same for one event of a stream; undefined drops it
  usage: (answer: unknown) => ProxyUsage | null; // of one event or one whole answer; the last one of a stream counts
  written?: (event: unknown) => number; // characters the model wrote in one event: a floor for the count while it runs
  limitGroup?: (model: string) => string;
};
export type ProxyCredential = { authorization: string; expiresAt: number; facts: ProxyFacts };
export type SharedProxyLink = { url: string; connectProxy: string };
export type SharedProxy = {
  // host side
  module: string; // absolute path of the proxy half
  files?: string[]; // other files of the plug-in's folder the module imports
  credential: () => Promise<ProxyCredential>; // the shared login's current access token, renewed before it ends
  // guest side
  headers?: readonly string[]; // request headers the guest's forwarder passes on beside user-agent and accept
  blockHosts?: string[]; // hosts the engine would call directly with no credential: refused to it by the forward proxy
  engine?: () => string | null; // the engine's binary: blockHosts holds for it alone, not for the commands it runs
  // Called at load in a linked guest: from then on the shared plan runs on link.url, with the engine's
  // HTTPS proxy set to link.connectProxy, and signedIn(null) is true.
  guest: (link: SharedProxyLink) => void;
};
export type ProviderPlans = {
  signedIn: (home: string | null) => boolean;
  signin: ProviderSignin;
  // One short line when the shared login cannot be used, here or by the guests it is shared with;
  // null when it works or this box shares none. The provider logs the reason.
  problem?: () => string | null;
  // Whether the shared plan (the box's own login) may be used inside a guest container. Absent: no.
  sharedInGuests?: boolean;
  sharedProxy?: SharedProxy; // guests use the shared plan through the host
  // Which limit a model draws on, for a provider with several; limits(home, model) reports that one.
  limitGroup?: (model: string) => string;
  env?: (home: string | null) => Record<string, string>; // added to a chat's env on that plan
  limits?: (home: string | null, model?: string) => Promise<ProviderLimits | null>; // model: limits differ by model group
  // The points of the plan's limits these tokens took, for a chat's own share (self-usage.ts). null: not
  // measured for this plan or model. Absent: never measured. The chat then sees its tokens only.
  share?: (plan: string, model: string, tokens: QuotaTokens) => QuotaShare | null;
};
export type ProviderSpec = {
  id: string; // short name, e.g. "codex"; "claude" is taken. Must equal the plug-in's id: one provider per plug-in.
  label: string;
  icon?: string; // the provider's mark as inline SVG, for its group heading and its models
  plans?: ProviderPlans; // absent: one login, no plan selector
  models: (home?: string | null) => Promise<ProviderModel[]> | ProviderModel[]; // what that plan can use
  // The rows to show a person who has no plan to list models with, so they can pick one and connect.
  offlineModels?: () => ProviderModel[];
  startupCommands?: (cwd: string) => StartupCommands | null; // null: nothing runs by itself there
  setupModel?: { id: string; effort?: string }; // runs the setup chat (provider-setup.ts); absent: the first model
  setupLines?: string[]; // added to the setup chat's message: what this engine has or lacks
  owns: (model: string) => boolean; // true when this provider runs that model id
  query: (args: ProviderQueryArgs) => ProviderQuery;
  // Its history can be cut at a message: options.resumeSessionAt and forkSession are honoured. Without
  // it the message menu has no Edit or Delete on this provider's chats.
  rewind?: boolean;
  // Delete: the core stopped this chat and cut its transcript. The next query() that resumes it must
  // continue from what the transcript holds now, not from the engine's longer history.
  cut?: (sessionId: string) => void;
};
export type LoadedProvider = { plugin: string; spec: ProviderSpec; transcriptDir: string };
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
  hooks: {
    preToolUse: (matcher: string, fn: PreToolHook, opts?: HookOpts) => void; // matcher: a tool name regex, as in Claude Code settings
    postToolUse: (matcher: string, fn: PostToolHook, opts?: HookOpts) => void;
  };
  provider: (spec: ProviderSpec) => void;
}
export type PluginSource = "repo" | "config" | "installed"; // <repo>/plugins, config pluginDirs, or installed from Settings
export type PluginInfo = {
  id: string; name: string; version: string; dir: string; source: PluginSource;
  appUrl?: string; stylesUrl?: string; // the compiled front end and stylesheet, served by /app/api/p-asset
  status: "loaded" | "failed" | "disabled";
  error?: string;
  app: boolean; widgets: string[]; tools: string[]; themes: ThemeSpec[];
};
type ToolDef = { name: string; description: string; shape: Record<string, z.ZodTypeAny>; fn: ToolHandler };
type Loaded = {
  m: PluginManifest; dir: string;
  assets: Map<string, string>; // served file name -> path on disk
  tools: ToolDef[];
  routes: Map<string, RouteHandler>; // "<METHOD> <sub>"
  prompt: string[];
  pre: { matcher: string; fn: PreToolHook; opts: HookOpts }[];
  post: { matcher: string; fn: PostToolHook; opts: HookOpts }[];
  info: PluginInfo;
};
// #endregion

// #region discovery (also used by collector.ts, so no server state here)
// providerApprovals "ask": a provider chat's tools, folder hooks and risky reads wait on an Allow / Deny
// card. Absent (the default): they run; plug-in hooks still see every call.
export type PluginConfig = { providerApprovals?: "ask"; pluginDirs?: string[]; pluginsDisabled?: string[]; plugins?: Record<string, Record<string, unknown>> };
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
  const themes: ThemeSpec[] = [];
  if (m.themes !== undefined) {
    if (!Array.isArray(m.themes)) return { dir, id, error: "plugin.json: themes must be a list" };
    for (const t of m.themes as Record<string, unknown>[]) {
      if (typeof t?.id !== "string" || !ID_RE.test(t.id) || ["dark", "light", "system"].includes(t.id) || typeof t.label !== "string") return { dir, id, error: "plugin.json: a theme needs an id (lowercase, not dark/light/system) and a label" };
      themes.push({ id: t.id, label: t.label, base: t.base === "light" ? "light" : "dark" });
    }
  }
  const pick = (key: "server" | "app" | "styles" | "overlay" | "collector", file: string) => {
    const v = m[key];
    if (typeof v === "string") return existsSync(join(dir, v)) ? v : undefined;
    return existsSync(join(dir, file)) ? file : undefined;
  };
  const man: PluginManifest = {
    id, name: m.name, version: String(m.version || "0.0.0"), api: m.api,
    ...(typeof m.description === "string" ? { description: m.description } : {}),
    server: pick("server", "server.ts"), app: pick("app", "app.tsx"), styles: pick("styles", "styles.css"), overlay: pick("overlay", "overlay.js"), collector: pick("collector", "collector.ts"), themes,
    mcp, widgets, guests: m.guests === true,
  };
  return { m: man, dir };
}

// Every plug-in folder in the repo's plugins/ and the configured dirs, in that order. A folder is a
// plug-in when it holds plugin.json; a dir may also hold a repo of several plug-ins one level down.
export const installedDir = (stateRoot: string) => join(stateRoot, "_installed"); // plug-ins added from Settings (an id cannot start with _)
const disabledFile = (stateRoot: string) => join(stateRoot, "_disabled.json"); // plug-ins switched off in Settings
function readDisabled(stateRoot?: string): string[] {
  if (!stateRoot) return [];
  try { const a = JSON.parse(readFileSync(disabledFile(stateRoot), "utf8")); return Array.isArray(a) ? a.filter((x) => typeof x === "string") : []; } catch { return []; }
}
export function discoverPlugins(cfg: PluginConfig, repoDir: string, inGuest = false, stateRoot?: string): { found: Found[]; disabled: Set<string> } {
  const roots = [join(repoDir, "plugins"), ...(cfg.pluginDirs || []), ...(stateRoot ? [installedDir(stateRoot)] : [])].map((d) => resolve(d));
  const disabled = new Set([...(cfg.pluginsDisabled || []), ...readDisabled(stateRoot)]);
  const out: Found[] = [];
  const seen = new Set<string>();
  const seenThemes = new Map<string, string>();
  const visit = (dir: string, depth: number) => {
    if (existsSync(join(dir, "plugin.json"))) {
      const f = readManifest(dir);
      const id = "m" in f ? f.m.id : f.id;
      if (id && seen.has(id)) { out.push({ dir, id, error: `duplicate id ${id}` }); return; }
      if (id) seen.add(id);
      if ("m" in f) for (const t of f.m.themes || []) {
        if (seenThemes.has(t.id)) { out.push({ dir, id, error: `theme ${t.id} already used by ${seenThemes.get(t.id)}` }); return; }
        seenThemes.set(t.id, f.m.id);
      }
      if ("m" in f && inGuest && !f.m.guests && !(stateRoot && dir.startsWith(resolve(installedDir(stateRoot)) + "/"))) return; // owner-only plug-in in a guest container; a guest's own install always loads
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
const providers = new Map<string, LoadedProvider>(); // by provider id
const linked = new WeakSet<ProviderSpec>(); // a guest's providers whose shared plan runs through the host
const infos: PluginInfo[] = [];

// A guest's provider whose login stays on the host: point it at the link, when the host gave one.
function linkSharedPlan(spec: ProviderSpec): void {
  const proxy = spec.plans?.sharedProxy, link = proxy && inGuest() ? guestLink(spec.id, proxy) : null;
  if (proxy && link) { proxy.guest(link); linked.add(spec); }
}

function errText(e: unknown): string { return e instanceof Error ? e.message : String(e); }
function sub$(s: string, dir: string) { return s.replaceAll("${dir}", dir); }

let lastLoad: { cfg: PluginConfig; repoDir: string; stateRoot: string; inGuest: boolean } | null = null;
let loadGen = 0; // bumps per load, so a reloaded server.ts is imported fresh
const sourceOf = (dir: string, repoDir: string, stateRoot: string): PluginSource =>
  dir.startsWith(resolve(installedDir(stateRoot)) + "/") ? "installed" : dir.startsWith(resolve(join(repoDir, "plugins")) + "/") ? "repo" : "config";

export const approvalCards = (): boolean => lastLoad?.cfg.providerApprovals === "ask";
export async function loadPlugins(cfg: PluginConfig, repoDir: string, stateRoot: string, inGuest = false): Promise<PluginInfo[]> {
  lastLoad = { cfg, repoDir, stateRoot, inGuest };
  loadGen++;
  loaded.clear(); infos.length = 0; providers.clear();
  mkdirSync(installedDir(stateRoot), { recursive: true });
  const { found, disabled } = discoverPlugins(cfg, repoDir, inGuest, stateRoot);
  for (const f of found) {
    if (!("m" in f)) {
      console.error(`[plugin] ${f.id || f.dir}: ${f.error}`);
      infos.push({ id: f.id || f.dir, name: f.id || f.dir, version: "", dir: f.dir, source: sourceOf(f.dir, repoDir, stateRoot), status: "failed", error: f.error, app: false, widgets: [], tools: [], themes: [] });
      continue;
    }
    const { m, dir } = f;
    const info: PluginInfo = { id: m.id, name: m.name, version: m.version, dir, source: sourceOf(dir, repoDir, stateRoot), status: "loaded", app: !!m.app, widgets: Object.keys(m.widgets || {}), tools: [], themes: m.themes || [] };
    if (disabled.has(m.id)) { infos.push({ ...info, status: "disabled" }); continue; }
    const L: Loaded = { m, dir, assets: new Map(), tools: [], routes: new Map(), prompt: [], pre: [], post: [], info };
    const stateDir = join(stateRoot, m.id);
    try {
      mkdirSync(stateDir, { recursive: true });
      const pendingProviders: LoadedProvider[] = []; // registered only when the whole init succeeds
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
          hooks: {
            preToolUse: (matcher, fn, opts) => { new RegExp(matcher); L.pre.push({ matcher, fn, opts: opts || {} }); },
            postToolUse: (matcher, fn, opts) => { new RegExp(matcher); L.post.push({ matcher, fn, opts: opts || {} }); },
          },
          provider: (spec) => {
            if (!ID_RE.test(spec.id) || spec.id === "claude") throw new Error(`bad provider id ${spec.id}`);
            // plans, pots and transcripts are keyed by the plug-in folder, so a provider is its plug-in
            if (spec.id !== m.id) throw new Error(`provider id ${spec.id} must be the plug-in id ${m.id}`);
            if (pendingProviders.length) throw new Error("one provider per plug-in");
            if (providers.has(spec.id)) throw new Error(`provider ${spec.id} already registered`);
            // here, not after init: the plug-in's init may already ask what the shared plan offers
            linkSharedPlan(spec);
            pendingProviders.push({ plugin: m.id, spec, transcriptDir: join(stateDir, "transcripts") });
          },
        };

        const mod = await import(`${join(dir, m.server)}?v=${loadGen}`); // ?v: a reload imports the current file, not the cached one
        const init = mod.default;
        if (typeof init !== "function") throw new Error(`${m.server} must export a default function (ctx) => void`);
        await init(ctx);
      }
      info.tools = L.tools.map((t) => t.name);
      await buildAssets(L, stateDir); // the front end and stylesheet, compiled now so no app rebuild is needed
      loaded.set(m.id, L);
      for (const p of pendingProviders) { mkdirSync(p.transcriptDir, { recursive: true }); providers.set(p.spec.id, p); }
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

// Load everything again with the same settings (after an install, update, removal or switch).
// Running chats keep the tools they started with; their next turn start picks up the new set.
export async function reloadPlugins(): Promise<PluginInfo[]> {
  if (!lastLoad) throw new Error("plug-ins not loaded yet");
  return loadPlugins(lastLoad.cfg, lastLoad.repoDir, lastLoad.stateRoot, lastLoad.inGuest);
}
// #endregion

// #region front-end assets
// A plug-in's app.tsx is compiled here, per plug-in, into one ES module. React, react-dom and
// @ct/plugin-api resolve to the page's own copies (globalThis.__ct, set by app/main.tsx), so every
// plug-in shares the app's single React and needs no node_modules of its own.
let shimCache: Record<string, string> | null = null;
async function shims(): Promise<Record<string, string>> {
  if (shimCache) return shimCache;
  const ident = /^[A-Za-z_$][\w$]*$/;
  const mk = async (spec: string, key: string) => {
    const mod = (await import(spec)) as Record<string, unknown>;
    const names = Object.keys(mod).filter((k) => k !== "default" && ident.test(k));
    return `const M = globalThis.__ct.${key};\nexport default (M.default ?? M);\nexport const { ${names.join(", ")} } = M;\n`;
  };
  shimCache = {
    "react": await mk("react", "React"),
    "react/jsx-runtime": await mk("react/jsx-runtime", "jsxRuntime"),
    // The compile may emit development JSX (jsxDEV); the page runs production React, which has jsx only.
    "react/jsx-dev-runtime": "const M = globalThis.__ct.jsxRuntime;\nexport const Fragment = M.Fragment;\nexport function jsxDEV(type, props, key, isStaticChildren) { return (isStaticChildren ? M.jsxs : M.jsx)(type, props, key); }\n",
    "react-dom": await mk("react-dom", "ReactDOM"),
    "react-dom/client": await mk("react-dom/client", "ReactDOMClient"),
    "@ct/plugin-api": "export function defineAppPlugin(p) { return p; }\n",
  };
  return shimCache;
}
async function buildAssets(L: Loaded, stateDir: string): Promise<void> {
  const out = join(stateDir, "_assets");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  if (L.m.app) {
    const sh = await shims();
    const res = await Bun.build({
      entrypoints: [join(L.dir, L.m.app)], outdir: out, target: "browser", format: "esm", minify: true, naming: "app-[hash].[ext]",
      plugins: [{ name: "ct-shims", setup(b) {
        b.onResolve({ filter: /^(react|react\/jsx-runtime|react\/jsx-dev-runtime|react-dom|react-dom\/client|@ct\/plugin-api)$/ }, (a) => ({ path: a.path, namespace: "ct-shim" }));
        b.onLoad({ filter: /.*/, namespace: "ct-shim" }, (a) => ({ contents: sh[a.path], loader: "js" }));
      } }],
    });
    if (!res.success) throw new Error(`app.tsx did not compile: ${res.logs.map((l) => String(l.message || l)).join("; ").slice(0, 240)}`);
    const js = res.outputs.find((o) => o.kind === "entry-point");
    if (!js) throw new Error("app.tsx produced no module");
    const name = js.path.split("/").pop()!;
    L.assets.set(name, js.path);
    L.info.appUrl = `/app/api/p-asset/${L.m.id}/${name}`;
  }
  if (L.m.styles) {
    const css = readFileSync(join(L.dir, L.m.styles));
    const name = `styles-${Bun.hash(css).toString(16).slice(0, 10)}.css`;
    writeFileSync(join(out, name), css);
    L.assets.set(name, join(out, name));
    L.info.stylesUrl = `/app/api/p-asset/${L.m.id}/${name}`;
  }
}
// /app/api/p-asset/<id>/<file>: a compiled plug-in asset. Names carry a content hash, so cache forever.
export function pluginAsset(path: string): Response | null {
  const m = /^\/app\/api\/p-asset\/([a-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(path);
  if (!m) return null;
  const file = loaded.get(m[1])?.assets.get(m[2]);
  if (!file) return new Response("Not Found", { status: 404 });
  const type = m[2].endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8";
  return new Response(Bun.file(file), { headers: { "Content-Type": type, "Cache-Control": "public, max-age=31536000, immutable" } });
}
// #endregion

// #region install from Settings
// The owner of this sidecar (on Filip's box Filip, in a guest container that guest) installs a
// plug-in from a git URL into <stateRoot>/_installed/<id>. The code runs with that owner's rights,
// in that owner's own server, exactly like code they run in their own terminal.
async function git(args: string[], cwd?: string): Promise<string> {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const timer = setTimeout(() => p.kill(), 120_000);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  if (code !== 0) throw new Error((err || out).trim().split("\n").pop() || `git ${args[0]} failed`);
  return out.trim();
}
function needLoad() { if (!lastLoad) throw new Error("plug-ins not loaded yet"); return lastLoad; }
export async function installPlugin(url: string): Promise<PluginInfo> {
  const { stateRoot } = needLoad();
  if (!/^(https:\/\/|git@[\w.-]+:|ssh:\/\/|file:\/\/)\S+$/.test(url)) throw new Error("Git URL needed (https://, git@, ssh:// or file://)");
  const root = installedDir(stateRoot);
  const tmp = join(root, `.tmp-${Date.now().toString(36)}`);
  try {
    await git(["clone", "--depth", "1", url, tmp]);
    const f = readManifest(tmp);
    if (!("m" in f)) throw new Error(f.error);
    if (pluginInfos().some((p) => p.id === f.m.id)) throw new Error(`Plug-in ${f.m.id} already installed`);
    renameSync(tmp, join(root, f.m.id));
    dropDisabled(stateRoot, f.m.id); // a fresh install starts switched on
    await reloadPlugins();
    const info = pluginInfos().find((p) => p.id === f.m.id);
    if (!info) throw new Error("installed, then not found");
    return info;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
function installedPath(id: string): string {
  const { stateRoot } = needLoad();
  if (!ID_RE.test(id)) throw new Error("bad id");
  const dir = join(installedDir(stateRoot), id);
  if (!existsSync(join(dir, "plugin.json"))) throw new Error(`${id} was not installed from Settings`);
  return dir;
}
export async function updatePlugin(id: string): Promise<PluginInfo[]> {
  const dir = installedPath(id);
  await git(["pull", "--ff-only"], dir);
  return reloadPlugins();
}
export async function removePlugin(id: string): Promise<PluginInfo[]> {
  rmSync(installedPath(id), { recursive: true, force: true });
  dropDisabled(needLoad().stateRoot, id); // no off switch left behind for a later install
  return reloadPlugins();
}
function dropDisabled(stateRoot: string, id: string) {
  const list = readDisabled(stateRoot);
  if (list.includes(id)) writeFileSync(disabledFile(stateRoot), JSON.stringify(list.filter((x) => x !== id)));
}
export async function setPluginEnabled(id: string, enabled: boolean): Promise<PluginInfo[]> {
  const { stateRoot } = needLoad();
  if (!ID_RE.test(id)) throw new Error("bad id");
  const set = new Set(readDisabled(stateRoot));
  if (enabled) set.delete(id); else set.add(id);
  writeFileSync(disabledFile(stateRoot), JSON.stringify([...set]));
  return reloadPlugins();
}
// #endregion

// #region per-chat wiring: tools, hooks, prompt, collectors
export function widgetSpec(plugin: string, widget: string): WidgetSpec | undefined { return loaded.get(plugin)?.m.widgets?.[widget]; }

// MCP servers for one conversation: an in-process server per plug-in with tools (bound to this
// conversation, so a tool can show a widget in it) and every manifest stdio server.
export function pluginMcpServers(bind: Bind): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const L of loaded.values()) {
    const id = L.m.id;
    if (L.tools.length) {
      const call = callFor(L, bind);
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

// SDK hooks for one conversation: every plug-in pre/post tool hook, bound like its tools.
type Bind = { conversationId: string; run?: string; cwd: string; requestWidget: (plugin: string, widget: string, props: Record<string, unknown>, title?: string) => Promise<WidgetResult> };
function callFor(L: Loaded, bind: Bind): ToolCall {
  return {
    conversationId: bind.conversationId, run: bind.run, cwd: bind.cwd,
    showWidget: (widget, props, title) => {
      if (!L.m.widgets?.[widget]) return Promise.reject(new Error(`unknown widget ${L.m.id}/${widget}`));
      return bind.requestWidget(L.m.id, widget, props || {}, title);
    },
  };
}
export function pluginHooks(bind: Bind): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const pre: HookCallbackMatcher[] = [], post: HookCallbackMatcher[] = [];
  for (const L of loaded.values()) {
    const call = callFor(L, bind);
    for (const h of L.pre) pre.push({
      matcher: h.matcher, timeout: h.opts.timeoutSec ?? 600, onFailure: h.opts.failClosed ? "block" : "continue",
      hooks: [async (input): Promise<HookJSONOutput> => {
        if (input.hook_event_name !== "PreToolUse") return {};
        const ev: ToolEvent = { tool: input.tool_name, input: (input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {}) as Record<string, unknown>, toolUseId: input.tool_use_id, conversationId: bind.conversationId, cwd: bind.cwd };
        let r: PreToolResult;
        try { r = await h.fn(ev, call); }
        catch (e) {
          console.error(`[plugin ${L.m.id}] preToolUse ${h.matcher} failed:`, errText(e));
          if (h.opts.failClosed) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `${L.m.name}: ${errText(e)}` } };
          return {};
        }
        if (!r) return {};
        return { hookSpecificOutput: { hookEventName: "PreToolUse", ...(r.decision ? { permissionDecision: r.decision } : {}), ...(r.reason ? { permissionDecisionReason: r.reason } : {}), ...(r.input ? { updatedInput: r.input } : {}) } };
      }],
    });
    for (const h of L.post) post.push({
      matcher: h.matcher, timeout: h.opts.timeoutSec ?? 60,
      hooks: [async (input): Promise<HookJSONOutput> => {
        if (input.hook_event_name !== "PostToolUse") return {};
        const ev = { tool: input.tool_name, input: (input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {}) as Record<string, unknown>, toolUseId: input.tool_use_id, conversationId: bind.conversationId, cwd: bind.cwd, result: input.tool_response };
        try { await h.fn(ev, call); } catch (e) { console.error(`[plugin ${L.m.id}] postToolUse ${h.matcher} failed:`, errText(e)); }
        return {};
      }],
    });
  }
  const out: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {};
  if (pre.length) out.PreToolUse = pre;
  if (post.length) out.PostToolUse = post;
  return out;
}

// Usage collectors: collector.ts (the timer process, not the server) calls this every tick. Each
// plug-in's collector.ts default-exports (ctx: CollectorCtx) => void | Promise<void>. One that
// throws is logged and the others still run.
export async function runPluginCollectors(cfg: PluginConfig, repoDir: string, stateRoot: string, db: import("bun:sqlite").Database): Promise<void> {
  const { found, disabled } = discoverPlugins(cfg, repoDir, false, stateRoot);
  for (const f of found) {
    if (!("m" in f) || !f.m.collector || disabled.has(f.m.id)) continue;
    const id = f.m.id;
    try {
      const stateDir = join(stateRoot, id);
      mkdirSync(stateDir, { recursive: true });
      const mod = await import(join(f.dir, f.m.collector));
      if (typeof mod.default !== "function") throw new Error(`${f.m.collector} must export a default function`);
      await mod.default({ db, config: cfg.plugins?.[id] || {}, stateDir, log: (...a: unknown[]) => console.log(`[plugin ${id}]`, ...a) } satisfies CollectorCtx);
    } catch (e) { console.error(`[plugin ${id}] collector failed:`, errText(e)); }
  }
}

// #endregion

// #region tool gate
// What the app asks of a provider's tool call: plug-in hooks first, then a card for anything that can
// change something, or reads outside the chat's folder or a sensitive file in it. Claude chats get the same hooks from the SDK itself.
const NO_APPROVAL_KINDS = new Set(["read", "search", "fetch", "think"]);
const OWN_TOOLS = new Set(["mcp__app-ui__ask_user", "mcp__app-ui__show_widget", "mcp__app-ui__set_project_look", "mcp__app-ui__pin_card", "mcp__app-ui__unpin_card", "mcp__chats__list_chats", "mcp__chats__my_usage", "mcp__chats__set_trigger", "mcp__chats__cancel_trigger"]);
// Symlinks followed, for a file that does not exist too.
function realOf(path: string): string {
  try { return realpathSync(path); } catch { return dirname(path) === path ? path : join(realOf(dirname(path)), basename(path)); }
}
// Inside the chat's folder (often the home folder) these still ask: anything hidden, and names that
// hold keys or passwords.
const SECRET_NAME = /\.(pem|key|p12|kdbx|env)$|^id_(rsa|ed25519)|token|secret|credential|^\.netrc$/i;
const sensitive = (path: string): boolean => path.split("/").some((part) => part.startsWith(".")) || SECRET_NAME.test(basename(path));
// Whether a read or a file search needs a card for its path: outside the chat's folder, or sensitive. Anything that is not a plain
// path or a plain file:/// URI, which agy names its saved tool output by, (another URL, "~", "..", which a symlink can turn into another folder) counts as outside, and so does
// a Read that names no file.
function riskyRead(call: GateCall, cwd: string): boolean {
  if (call.kind !== "read" && call.kind !== "search") return false;
  const given = call.input.file_path ?? call.input.path;
  if (typeof given !== "string" || !given) return given !== undefined || call.name === "Read";
  // an escaped URI stays a URI: "%2e%2e" must not get past the ".." check
  const path = given.startsWith("file:///") && !given.includes("%") ? given.slice("file://".length) : given;
  if (path.startsWith("~") || path.includes("://") || path.split("/").includes("..")) return true;
  const named = resolve(cwd, path), real = realOf(named);
  const under = (root: string, file: string) => file === root || file.startsWith(root.endsWith("/") ? root : root + "/");
  if ((call.readRoots ?? []).some((root) => under(realOf(resolve(root)), real))) return false; // the provider's own files
  const folder = resolve(cwd), realFolder = realOf(folder);
  if (!under(realFolder, real)) return true;
  // both the name asked for and where it leads: a link can hide either one
  return sensitive(real.slice(realFolder.length)) || (under(folder, named) ? sensitive(named.slice(folder.length)) : SECRET_NAME.test(basename(named)));
}
// The one exception: notes in the chat's memory folder are read and written, and the instruction files
// read, with no card. Only a plain path that really leads there (no link out of the folder).
function ownMemory(call: GateCall, cwd: string, memory: MemoryAccess): boolean {
  const reads = call.kind === "read" || call.kind === "search", writes = call.kind === "edit" && (call.name === "Write" || call.name === "Edit");
  const given = call.input.file_path ?? call.input.path;
  if ((!reads && !writes) || typeof given !== "string" || !given) return false;
  const path = given.startsWith("file:///") && !given.includes("%") ? given.slice("file://".length) : given;
  if (path.startsWith("~") || path.includes("://") || path.split("/").includes("..")) return false;
  const file = realOf(resolve(cwd, path));
  // a setup chat's two files, only where the path does not lead out through a link
  if (writes && memory.writable?.some((f) => file === join(realOf(dirname(f)), basename(f)))) return true;
  return file.startsWith(realOf(resolve(memory.dir)) + "/") || (reads && (file === realOf(resolve(memory.dir)) || memory.readOnly.some((f) => file === realOf(f))));
}
export const needsApproval = (call: GateCall, cwd: string, memory?: MemoryAccess): boolean =>
  call.name.startsWith("mcp__") ? !OWN_TOOLS.has(call.name)
    : !(memory && ownMemory(call, cwd, memory)) && (!NO_APPROVAL_KINDS.has(call.kind) || riskyRead(call, cwd));

type Hooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>;
async function runHook(m: HookCallbackMatcher, input: Record<string, unknown>, toolUseId: string): Promise<HookJSONOutput[]> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new Error("hook timed out")); }, (m.timeout ?? 600) * 1000); });
  try {
    const out: HookJSONOutput[] = [];
    for (const h of m.hooks) out.push(await Promise.race([h(input as Parameters<typeof h>[0], toolUseId, { signal: abort.signal }), late]));
    return out;
  } finally { clearTimeout(timer); }
}

// The plug-ins' PreToolUse hooks of one call: a reason when one of them refuses it, and a changed input.
export async function preToolHooks(hooks: Hooks, call: GateCall, cwd: string): Promise<{ denial?: string; input?: Record<string, unknown> }> {
  let input: Record<string, unknown> | undefined;
  for (const m of hooks.PreToolUse ?? []) {
    if (!matches(m.matcher, call.name)) continue;
    try {
      for (const r of await runHook(m, { hook_event_name: "PreToolUse", tool_name: call.name, tool_input: call.input, tool_use_id: call.id, cwd }, call.id)) {
        const out = (r as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: unknown } }).hookSpecificOutput;
        if (out?.permissionDecision === "deny") return { denial: out.permissionDecisionReason || "Refused by a plug-in hook" };
        if (out?.updatedInput) input = out.updatedInput as Record<string, unknown>;
      }
    } catch (e) {
      console.error("[plugins] preToolUse", call.name, errText(e));
      if ((m as { onFailure?: string }).onFailure === "block") return { denial: errText(e) };
    }
  }
  return { input };
}

export async function postToolHooks(hooks: Hooks, call: GateCall, result: string, cwd: string): Promise<void> {
  for (const m of hooks.PostToolUse ?? []) {
    if (!matches(m.matcher, call.name)) continue;
    try { await runHook(m, { hook_event_name: "PostToolUse", tool_name: call.name, tool_input: call.input, tool_use_id: call.id, tool_response: result, cwd }, call.id); }
    catch (e) { console.error("[plugins] postToolUse", call.name, errText(e)); }
  }
}
// #endregion

// #region providers
export function providerForModel(model: string | undefined): LoadedProvider | undefined {
  if (!model) return undefined;
  for (const p of providers.values()) { try { if (p.spec.owns(model)) return p; } catch (e) { console.error(`[plugin ${p.plugin}] owns() failed:`, errText(e)); } }
  return undefined;
}
// The provider whose transcript folder holds this session, if any.
export function providerForSession(id: string): LoadedProvider | undefined {
  if (!/^[A-Za-z0-9-]{6,}$/.test(id)) return undefined;
  for (const p of providers.values()) {
    let dirs: string[] = [];
    try { dirs = readdirSync(p.transcriptDir); } catch { continue; }
    if (dirs.some((d) => existsSync(join(p.transcriptDir, d, `${id}.jsonl`)))) return p;
  }
  return undefined;
}
export function providerTranscriptRoots(): string[] { return [...providers.values()].map((p) => p.transcriptDir); }
// Whether this install has a shared plan for the provider: its default login, never in a guest
// container unless the provider says so.
export function sharedPlan(p: LoadedProvider): boolean {
  const plans = p.spec.plans;
  return !plans || ((!inGuest() || !!plans.sharedInGuests || linked.has(p.spec)) && plans.signedIn(null));
}
export function providerList(): LoadedProvider[] { return [...providers.values()]; }
export function providerById(id: string): LoadedProvider | undefined { return providers.get(id); }
// The last answer of each provider and plan home. A page never waits on a provider's models(): that
// can start its CLI. The answer arrives in the background and the client asks again (`pending`).
type ModelList = { list?: ProviderModel[]; loading?: Promise<void> };
const modelCache = new WeakMap<ProviderSpec, Map<string, ModelList>>();
function loadModels(p: LoadedProvider, home: string | null): ModelList {
  let homes = modelCache.get(p.spec);
  if (!homes) modelCache.set(p.spec, (homes = new Map()));
  let entry = homes.get(home ?? "");
  if (!entry) homes.set(home ?? "", (entry = {}));
  const e = entry;
  e.loading ??= Promise.resolve().then(() => p.spec.models(home))
    .then((list) => { e.list = list; })
    .catch((err) => { console.error(`[plugin ${p.plugin}] models() failed:`, errText(err)); e.list ??= []; })
    .finally(() => { e.loading = undefined; });
  return e;
}
export type ProviderModelList = { models: (ProviderModel & { provider: string; providerLabel: string; providerIcon?: string; rewind?: boolean })[]; pending: boolean; errors: { provider: string; label: string; icon?: string; error: string }[] };
// homes(id): the plan homes to ask, in order; the first that lists models wins (the selected plan, then
// the others, so a person with only a connected plan still gets that provider's models). waitMs is all
// the time spent on answers that are not there yet.
export async function providerModels(homes: (id: string) => (string | null)[] = () => [null], waitMs = 50): Promise<ProviderModelList> {
  const asked = [...providers.values()].map((p) => ({ p, entries: homes(p.spec.id).map((home) => loadModels(p, home)) }));
  const loading = asked.flatMap((a) => a.entries.flatMap((e) => (e.loading ? [e.loading] : [])));
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (loading.length) await Promise.race([Promise.all(loading), new Promise<void>((r) => { timer = setTimeout(r, waitMs); })]);
  clearTimeout(timer);
  const out: ProviderModelList = { models: [], pending: false, errors: [] };
  for (const { p, entries } of asked) {
    const found = entries.find((e) => e.list?.length);
    // no plan at all to ask with: the provider's fixed rows, which lead to connecting one
    for (const m of found?.list ?? (entries.length ? [] : p.spec.offlineModels?.() ?? [])) {
      const icon = m.icon ?? p.spec.icon;
      out.models.push({ ...m, provider: p.spec.id, providerLabel: p.spec.label, ...(icon ? { icon } : {}), ...(p.spec.icon ? { providerIcon: p.spec.icon } : {}), ...(p.spec.rewind ? { rewind: true } : {}) });
    }
    if (!found && entries.some((e) => !e.list)) out.pending = true;
    // no models at all: say why rather than leave the provider out without a word
    const error = found ? null : p.spec.plans?.problem?.() ?? null;
    if (error) out.errors.push({ provider: p.spec.id, label: p.spec.label, ...(p.spec.icon ? { icon: p.spec.icon } : {}), error });
  }
  return out;
}
// #endregion

// #region routes and the terminal overlay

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
