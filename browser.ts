// The shared browser: one per person, started when a chat or the person first needs it.
//
// Chats drive it with the Playwright MCP tools, each behind a filter that shows it only its own tabs
// (browser-cdp.ts). The person sees and uses the same browser in the app's side panel, over VNC
// (app/browser-panel.tsx). Logins are kept in one profile, so a site the person signed in to is open to the
// chats too.
//
// Before this every chat started a browser of its own: michel's container reached its memory limit with them.
//
// Managed: Xvnc (a screen with a VNC server), openbox (keeps windows full size) and Chromium run as children
// of this server. Attached: config.json `browser: {cdp, vnc}` names a browser that something else runs.
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerWebSocket } from "bun";
import { cdpFilter, Tabs } from "./browser-cdp";

// terminalToken: a secret for Claude in a terminal tab, whose tools are set up outside this server.
export type BrowserConfig = { cdp?: string; vnc?: string; chrome?: string; terminalToken?: string };
type Paths = { xvnc: string; wm: string; chrome: string };
type Tab = { id: string; title: string; url: string; chat: string | null };
type State = "off" | "starting" | "on";

const IDLE_MS = 30 * 60_000;       // nobody looked and no chat used it for this long: closed
const CHAT_IDLE_MS = 60 * 60_000;  // a chat that did not use its tabs for this long loses them
const TICK_MS = 5_000;
const START_MS = 20_000;
const TICKET_MS = 30_000;
const DISPLAY = Number(process.env.CT_BROWSER_DISPLAY || 97);
export const VIEW_PATH = "/app/api/browser/view", CDP_PATH = "/app/api/browser/cdp/";

const log = (s: string) => console.log(`[browser] ${s}`), fail = (s: string, e: unknown) => console.error(`[browser] ${s}:`, (e as Error)?.message ?? e);
let cfg: BrowserConfig | null = null, paths: Paths | null = null, dir = "", port = 0, downloads = "";
let state: State = "off", starting: Promise<void> | null = null, children: ChildProcess[] = [], ending = false;
let cdpUrl = "", control: Control | null = null, usedAt = 0, viewing: string | null = null;
const tabs = new Tabs(), info = new Map<string, Tab>(), tokens = new Map<string, () => string>(), tickets = new Map<string, number>();
const chatUsed = new Map<string, number>();
const viewers = new Set<ServerWebSocket<Sock>>(), tools = new Set<ServerWebSocket<Sock>>();

// #region finding the programs
const onPath = (names: string[]): string | null => { for (const n of names) for (const d of (process.env.PATH || "").split(":")) if (d && existsSync(join(d, n))) return join(d, n); return null; };
// A distribution's Chromium first: Google refuses a sign-in from Playwright's own build, and that build says so
// in a bar on every page.
function findChrome(): string | null {
  const own = onPath(["chromium", "google-chrome", "brave-browser"]);
  if (own) return own;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
  try {
    const v = root ? readdirSync(root).filter((n) => /^chromium-\d+$/.test(n)).sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)))[0] : undefined;
    if (v) for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) if (existsSync(join(root!, v, sub))) return join(root!, v, sub);
  } catch { /* no such folder */ }
  return null;
}
// WebGL on the graphics card, when this machine gives one (a guest container gets the node from add-guest.sh) and has
// a Vulkan driver. Vulkan, because Xvnc before 1.14 has no DRI3 and OpenGL falls back to software there.
export function gpuFlags(node = "/dev/dri/renderD128", drivers = "/usr/share/vulkan/icd.d"): string[] {
  try { accessSync(node, constants.R_OK | constants.W_OK); if (!readdirSync(drivers).some((f) => f.endsWith(".json"))) return []; }
  catch { return []; }
  return ["--use-angle=vulkan", "--ignore-gpu-blocklist"];
}
const MCP_LIB = join(import.meta.dir, "node_modules/@playwright/mcp/index.js");
export async function setupBrowser(o: { config?: BrowserConfig | false; stateDir: string; port: number; downloads: string }): Promise<void> {
  dir = join(o.stateDir, "browser"); port = o.port; downloads = o.downloads;
  if (o.config === false || !existsSync(MCP_LIB)) return;
  const c = o.config || {}, xvnc = onPath(["Xvnc", "Xtigervnc"]), wm = onPath(["openbox"]), chrome = c.chrome || findChrome();
  if (c.cdp && c.vnc) cfg = c;
  else if (xvnc && wm && chrome) { cfg = c; paths = { xvnc, wm, chrome }; }
  else return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (c.terminalToken) tokens.set(c.terminalToken, () => "terminal");
  await startTools();
  usedAt = Date.now();
  if (paths) { sweep(); process.on("exit", killAll); }
  setInterval(() => void tick(), TICK_MS).unref();
  log(paths ? `ready: ${paths.chrome}` : `attached to ${c.cdp}`);
}
// One process with the tools of all chats (browser-mcp.mjs). It keeps its port when it is started again, so a
// running chat finds it.
let toolPort = 0;
async function startTools(): Promise<void> {
  const p = spawn("node", [fileURLToPath(import.meta.resolve("./browser-mcp.mjs")), `ws://127.0.0.1:${port}${CDP_PATH}`, String(toolPort)], { stdio: ["pipe", "pipe", "inherit"] });
  p.on("error", (e) => fail("tools", e));
  p.on("exit", (code, sig) => { log(`tools ended (${sig ?? code}), starting again`); setTimeout(() => void startTools(), 2000); });
  await new Promise<void>((ok) => {
    p.stdout!.on("data", (b: Buffer) => { const m = /listening (\d+)/.exec(String(b)); if (m) { toolPort = Number(m[1]); ok(); } });
    p.on("exit", () => ok()); setTimeout(ok, START_MS);
  });
}
export const browserReady = (): boolean => !!cfg;
// #endregion

// #region start and stop
// What a server killed without notice left running: found by the profile folder in its command line.
function sweep(): void {
  let pids: number[] = [];
  try { pids = readdirSync("/proc").map(Number).filter((n) => n > 0 && n !== process.pid); } catch { return; }
  for (const pid of pids) {
    try { if (readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").some((a) => a.includes(`${dir}/`))) process.kill(pid, "SIGKILL"); } catch { /* ended, or not ours */ }
  }
}
function run(cmd: string, args: string[], env: Record<string, string>): ChildProcess {
  // The score first: near the memory limit the system then takes the browser before a chat (memory.ts).
  const p = spawn("/bin/sh", ["-c", 'echo 800 > /proc/self/oom_score_adj 2>/dev/null; exec "$0" "$@"', cmd, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "ignore"], detached: true });
  p.on("error", (e) => fail(cmd, e));
  p.on("exit", (code, sig) => { if (children.includes(p) && !ending) { log(`${cmd.split("/").pop()} ended (${sig ?? code})`); void stop(false); } });
  children.push(p);
  return p;
}
function killAll(): void { for (const p of children) if (p.pid) try { process.kill(-p.pid, "SIGKILL"); } catch { /* ended */ } children = []; }
const until = async <T>(what: string, f: () => T | null | undefined | Promise<T | null | undefined>, ms = START_MS): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) { const v = await f(); if (v) return v; }
  throw new Error(`${what} did not start`);
};
const vncSocket = () => join(dir, "vnc.sock");

export async function ensureBrowser(): Promise<void> {
  if (!cfg) throw new Error("No browser here");
  usedAt = Date.now();
  if (state === "on") return;
  starting ??= start().finally(() => { starting = null; });
  return starting;
}
async function start(): Promise<void> {
  state = "starting";
  try {
    if (paths) await launch(paths);
    const base = paths ? `http://127.0.0.1:${await until("Browser", () => devtoolsPort())}` : cfg!.cdp!;
    cdpUrl = await until("Browser", async () => { try { return ((await (await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(2000) })).json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl; } catch { return null; } });
    control = await openControl(cdpUrl);
    if (paths) await tidy(control);
    state = "on";
    log("on");
  } catch (e) { fail("start", e); await stop(false); throw e; }
}
const devtoolsPort = (): string | null => { try { return readFileSync(join(dir, "profile", "DevToolsActivePort"), "utf8").split("\n")[0] || null; } catch { return null; } };
async function launch(p: Paths): Promise<void> {
  sweep();
  const profile = join(dir, "profile"), sock = vncSocket(), wm = join(dir, "openbox.xml");
  mkdirSync(profile, { recursive: true, mode: 0o700 }); mkdirSync(downloads, { recursive: true });
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie", "DevToolsActivePort"]) rmSync(join(profile, f), { force: true });
  for (const f of [sock, `/tmp/.X${DISPLAY}-lock`, `/tmp/.X11-unix/X${DISPLAY}`]) rmSync(f, { force: true });
  // No window buttons of its own: the panel has them, and a minimised window could not be brought back.
  const prefs = join(profile, "Default", "Preferences");
  if (!existsSync(prefs)) { mkdirSync(join(profile, "Default"), { recursive: true }); writeFileSync(prefs, JSON.stringify({ browser: { custom_chrome_frame: false }, signin: { allowed: false, allowed_on_next_startup: false } })); }
  writeFileSync(wm, '<openbox_config xmlns="http://openbox.org/3.4/rc"><focus><focusNew>no</focusNew></focus><applications><application class="*" type="normal"><decor>no</decor><maximized>yes</maximized></application></applications></openbox_config>');
  const env = { DISPLAY: `:${DISPLAY}` };
  run(p.xvnc, [`:${DISPLAY}`, "-rfbport", "-1", "-rfbunixpath", sock, "-SecurityTypes", "None", "-geometry", "1280x800", "-depth", "24", "-AcceptSetDesktopSize=1", "-SendPrimary=0", "-SetPrimary=0", "-nolisten", "tcp"], {});
  await until("Screen", () => existsSync(sock) && existsSync(`/tmp/.X11-unix/X${DISPLAY}`));
  run(p.wm, ["--sm-disable", "--config-file", wm], env);
  // In a container Chromium cannot start its own sandbox; the container is the wall there.
  run(p.chrome, [
    `--user-data-dir=${profile}`, "--remote-debugging-port=0", ...(existsSync("/.dockerenv") ? ["--no-sandbox", "--test-type"] : []), "--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage", "--password-store=basic",
    ...gpuFlags(),
    "--start-maximized", "--restore-last-session", "--hide-crash-restore-bubble", // restore: a login that ends with the session stays
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", // a chat's window is drawn behind another
  ], env);
}
// The tabs of the last run come back with its logins: one is kept, empty.
async function tidy(c: Control): Promise<void> {
  await c.call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads }).catch((e) => fail("downloads folder", e));
  await until("First window", () => [...info.keys()].length || null);
  const old = [...info.keys()], { targetId } = await c.call("Target.createTarget", { url: "about:blank" }) as { targetId: string };
  for (const id of old) if (id !== targetId) await c.call("Target.closeTarget", { targetId: id }).catch(() => { /* closed itself */ });
}
/** `ask`: let the browser write its profile before it goes. */
async function stop(ask: boolean): Promise<void> {
  if (ending) return;
  ending = true;
  try {
    if (ask && paths && control) { await Promise.race([control.call("Browser.close", {}).catch(() => {}), Bun.sleep(3000)]); await Bun.sleep(500); }
    control?.close(); control = null;
    for (const ws of [...viewers, ...tools]) ws.close(1012, "Browser closed");
    if (paths) killAll();
    tabs.clear(); info.clear(); state = "off"; viewing = null;
    log("off");
  } finally { ending = false; }
}
async function tick(): Promise<void> {
  for (const [t, until] of tickets) if (until < Date.now()) tickets.delete(t);
  if (state === "on" && viewers.size) usedAt = Date.now();
  for (const [chat, at] of chatUsed) {
    if (chat === viewing || Date.now() - at < CHAT_IDLE_MS) continue;
    chatUsed.delete(chat);
    for (const id of tabs.chat(chat)) await control?.call("Target.closeTarget", { targetId: id }).catch(() => { /* closed already */ });
  }
  if (state === "on" && Date.now() - usedAt > IDLE_MS && paths) { log("unused, closing"); await stop(true); }
}
// #endregion

// #region the server's own connection: which tabs there are
type Control = { call(method: string, params: Record<string, unknown>): Promise<unknown>; close(): void };
async function openControl(url: string): Promise<Control> {
  const ws = new WebSocket(url), waiting = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
  let next = 0;
  await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error("DevTools connection failed")); });
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: { targetInfo?: { targetId: string; type: string; title: string; url: string; openerId?: string }; targetId?: string } };
    if (m.id !== undefined) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w?.no(new Error(m.error.message)); else w?.ok(m.result); return; }
    const t = m.params?.targetInfo;
    if (m.method === "Target.targetDestroyed") { info.delete(m.params!.targetId!); tabs.gone(m.params!.targetId!); }
    else if (t?.type === "page" && !t.url.startsWith("devtools://")) info.set(t.targetId, { id: t.targetId, title: t.title, url: t.url, chat: null });
  };
  ws.onclose = () => { for (const w of waiting.values()) w.no(new Error("Browser closed")); if (state === "on" && !ending) { log("connection lost"); void stop(false); } };
  const c: Control = {
    call: (method, params) => new Promise((ok, no) => { const id = ++next; waiting.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params })); }),
    close: () => ws.close(),
  };
  await c.call("Target.setDiscoverTargets", { discover: true });
  return c;
}
// #endregion

// #region for the chats
const chatTokens = new Map<object, string>();
/** The browser tools of one chat. `chat` gives its id now: an edit changes it. */
export function browserTools(owner: object, chat: () => string): Record<string, { type: "http"; url: string }> {
  if (!cfg || !toolPort) return {};
  let token = chatTokens.get(owner);
  if (!token) { token = randomUUID(); chatTokens.set(owner, token); tokens.set(token, chat); }
  return { browser: { type: "http", url: `http://127.0.0.1:${toolPort}/${token}` } };
}
export const browserRenamed = (from: string, to: string): void => { tabs.rename(from, to); if (viewing === from) viewing = to; };
export function browserPrompt(): string {
  if (!cfg) return "";
  return [
    "",
    "- mcp__browser__*: a real browser that is already set up. Use it for any page that needs a browser: do not",
    "  install or start one of your own. All chats share it, each with its own tabs, and it keeps the user's",
    "  logins. The user can watch and take over in the Browser panel: when a site needs a sign-in, a captcha or a",
    `  payment, ask the user to do that step there.${paths ? ` Downloads arrive in ${downloads}.` : ""} Close your tabs when done.`,
  ].join("\n");
}
// #endregion

// #region for the person: routes and sockets
type Sock = { kind: "view"; pipe?: Awaited<ReturnType<typeof Bun.connect>>; out: Uint8Array[]; early: Uint8Array[] } | { kind: "cdp"; chat: () => string; up?: WebSocket; filter?: ReturnType<typeof cdpFilter>; early: string[] };
const list = (): Tab[] => [...info.values()].map((t) => ({ ...t, chat: tabs.of(t.id) ?? null }));
/** Puts a tab in front: this one, or the newest of a chat. */
async function show(chat: string | null, tab?: string): Promise<void> {
  viewing = chat;
  const id = tab && info.has(tab) ? tab : chat ? tabs.chat(chat).at(-1) : undefined;
  if (id) await control?.call("Target.activateTarget", { targetId: id });
}
/** The app's requests; the caller has checked who asks. */
export async function browserRoute(req: Request): Promise<{ body: unknown; status?: number }> {
  if (req.method === "GET") return { body: { ready: !!cfg, state, tabs: list() } };
  const b = await req.json().catch(() => ({})) as { op?: string; chat?: string | null; tab?: string };
  try {
    if (b.op === "open") { // a ticket, since the socket request cannot carry who asks
      await ensureBrowser();
      const ticket = randomUUID(); tickets.set(ticket, Date.now() + TICKET_MS);
      await show(b.chat ?? null, b.tab);
      return { body: { ticket, tabs: list() } };
    }
    if (b.op === "show") { await show(b.chat ?? null, b.tab); return { body: { tabs: list() } }; }
  } catch (e) { return { body: { error: `Browser: ${(e as Error).message}` }, status: 502 }; }
  return { body: { error: "op required" }, status: 400 };
}
/** Socket requests. undefined: taken; null: not one of these. */
export function browserUpgrade(req: Request, server: { upgrade(r: Request, o: { data: Sock }): boolean }): Response | undefined | null {
  const u = new URL(req.url);
  let data: Sock;
  if (u.pathname === VIEW_PATH) {
    const t = u.searchParams.get("ticket") || "", ok = (tickets.get(t) ?? 0) > Date.now();
    tickets.delete(t);
    if (!ok) return new Response("Forbidden", { status: 403 });
    data = { kind: "view", out: [], early: [] };
  } else if (u.pathname.startsWith(CDP_PATH)) {
    const chat = tokens.get(u.pathname.slice(CDP_PATH.length));
    if (!chat) return new Response("Forbidden", { status: 403 });
    data = { kind: "cdp", chat, early: [] };
  } else return null;
  return server.upgrade(req, { data }) ? undefined : new Response("Upgrade failed", { status: 400 });
}
export const browserSocket = {
  maxPayloadLength: 256 * 1024 * 1024, idleTimeout: 0, perMessageDeflate: false,
  open(ws: ServerWebSocket<Sock>): void { void (ws.data.kind === "view" ? openView(ws) : openTools(ws)).catch((e) => { fail(ws.data.kind, e); ws.close(1011, "Browser unavailable"); }); },
  message(ws: ServerWebSocket<Sock>, m: string | Uint8Array): void {
    const d = ws.data;
    if (d.kind === "view") { const b = typeof m === "string" ? new TextEncoder().encode(m) : new Uint8Array(m); if (!d.pipe) d.early.push(b); else { d.out.push(b); flush(d); } return; }
    usedAt = Date.now(); chatUsed.set(d.chat(), usedAt);
    if (!d.filter) d.early.push(String(m)); else d.filter.fromTools(String(m));
  },
  drain(ws: ServerWebSocket<Sock>): void { if (ws.data.kind === "view") ws.data.pipe?.resume(); },
  close(ws: ServerWebSocket<Sock>): void {
    const d = ws.data;
    if (d.kind === "view") { viewers.delete(ws); if (!viewers.size) viewing = null; d.pipe?.end(); } else { tools.delete(ws); d.up?.close(); }
  },
};
function flush(d: Extract<Sock, { kind: "view" }>): void {
  while (d.out.length) { const n = d.pipe!.write(d.out[0]); if (n < 0) return; if (n < d.out[0].length) { d.out[0] = d.out[0].subarray(n); return; } d.out.shift(); }
}
async function openView(ws: ServerWebSocket<Sock>): Promise<void> {
  const d = ws.data as Extract<Sock, { kind: "view" }>;
  viewers.add(ws);
  const [host, p] = (cfg!.vnc || "").split(":");
  const socket = {
    data: (s: { pause(): void }, b: Uint8Array) => { ws.sendBinary(new Uint8Array(b)); if (ws.getBufferedAmount() > 4e6) s.pause(); }, // a slow phone: the screen waits, nothing piles up
    drain: () => flush(d), close: () => ws.close(), error: (_: unknown, e: Error) => fail("screen", e),
  };
  d.pipe = await (paths ? Bun.connect({ unix: vncSocket(), socket }) : Bun.connect({ hostname: host, port: Number(p), socket })) as typeof d.pipe;
  d.out.push(...d.early); d.early = []; flush(d);
}
async function openTools(ws: ServerWebSocket<Sock>): Promise<void> {
  const d = ws.data as Extract<Sock, { kind: "cdp" }>;
  tools.add(ws);
  await ensureBrowser();
  const up = d.up = new WebSocket(cdpUrl);
  await new Promise<void>((ok, no) => { up.onopen = () => ok(); up.onerror = () => no(new Error("DevTools connection failed")); });
  const filter = cdpFilter({
    chat: d.chat, tabs, toBrowser: (m) => up.send(m), toTools: (m) => void ws.send(m),
    front: () => !viewers.size || viewing === null || viewing === d.chat(),
    // A new window comes up in front: put back what the person looks at.
    opened: () => { if (viewers.size && viewing && viewing !== d.chat()) void show(viewing).catch((e) => fail("front tab", e)); },
  });
  up.onmessage = (e) => filter.fromBrowser(String(e.data));
  up.onclose = () => ws.close();
  for (const m of d.early) filter.fromTools(m);
  d.early = []; d.filter = filter;
}
// #endregion
