// The terminal: shells in tmux that a person uses in the app's side panel (app/terminal-panel.tsx) and that
// a chat types into with the `terminal` tools, where the person sees it. One shell per chat (ct-<id>), plus
// the ones a person opens without a chat (sh-<n>). The shells are on a tmux server of their own, so
// tmux-reap-idle and the tab bar of the old terminal neither see nor end them. terminal-shell.ts has one
// shell; this file has the list of them, the tools, the routes and the sockets.
//
// They outlive this server: tmux keeps them and they are attached again on demand. Under systemd the tmux
// server is started outside the service's cgroup, else a restart of the service would kill it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { ServerWebSocket } from "bun";
import { CHAT_ENV, readMemory } from "./memory";
import { capText, HISTORY, RC, Shell, type RunResult, type Viewer } from "./terminal-shell";

export const VIEW_PATH = "/app/api/terminal/view";
const IDLE_MS = 24 * 3600_000, TICK_MS = 10 * 60_000, TICKET_MS = 30_000;
const SLICE = "ctterm.slice";
const NAME_RE = /^(ct|sh)-[A-Za-z0-9]{1,16}$/;

const log = (s: string) => console.log(`[terminal] ${s}`), fail = (s: string, e: unknown) => console.error(`[terminal] ${s}:`, (e as Error)?.message ?? e);
let dir = "", socket = "", ready = false, defaultCwd = "";
const shells = new Map<string, Shell>(), opening = new Map<string, Promise<Shell>>(), tickets = new Map<string, { name: string; until: number }>();

// #region tmux
const inContainer = () => existsSync("/.dockerenv");
// The environment of the shells: the server's, without what belongs to the service or to a chat's Claude.
function shellEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(CLAUDECODE|CLAUDE_CODE_(SHELL_PREFIX|ENTRYPOINT|SSE_PORT|RESUME_PROMPT)|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_EXEC_PID|NOTIFY_SOCKET|MEMORY_PRESSURE_|TMUX|STY)/.test(k)) continue;
    // On the host the service holds the shared plan's token; a `claude` the person starts uses their own
    // login, as in the old terminal. In a container that token is the guest's login.
    if (k === "CLAUDE_CODE_OAUTH_TOKEN" && !inContainer()) continue;
    env[k] = v;
  }
  return { ...env, SHELL: "/bin/bash", LANG: env.LANG || "C.UTF-8", COLORTERM: "truecolor", TMUX_TMPDIR: env.TMUX_TMPDIR || "/tmp" };
}
const base = () => ["tmux", "-u", "-L", socket, "-f", join(dir, "tmux.conf")];
async function exec(argv: string[], env: Record<string, string>, stdin?: string): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(argv, { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err: err.trim() };
}
const tmux = (args: string[], stdin?: string) => exec([...base(), ...args], shellEnv(), stdin);

// Under a systemd service on a box with a user manager: the command that starts the tmux server in a scope
// of its own, with the service's memory limit on the slice all the shells are in. null: start it plainly.
async function scope(): Promise<{ argv: string[]; env: Record<string, string> } | null> {
  let cgroup = "";
  try { cgroup = readFileSync("/proc/self/cgroup", "utf8"); } catch { return null; }
  const runtime = `/run/user/${process.getuid!()}`;
  if (inContainer() || !/\.service\b/.test(cgroup) || !existsSync(`${runtime}/bus`)) return null;
  const env = { ...shellEnv(), XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
  const probe = await exec(["systemd-run", "--user", "--scope", "--quiet", "--collect", `--slice=${SLICE}`, "true"], env).catch(() => null);
  if (probe?.code !== 0) { log(`no user scope (${probe?.err || "systemd-run failed"}): a restart of the service ends the shells`); return null; }
  const mem = readMemory();
  if (mem && !mem.whole) await exec(["systemctl", "--user", "set-property", "--runtime", SLICE, `MemoryMax=${mem.limit}`], env);
  return { argv: ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--slice=${SLICE}`, "-p", "OOMPolicy=continue", "--"], env };
}

type Row = { name: string; chat: string | null; nonce: string; command: string; cwd: string; activity: number };
async function rows(): Promise<Row[]> {
  const r = await tmux(["list-sessions", "-F", "#{session_name}|#{@chat}|#{@nonce}|#{pane_current_command}|#{window_activity}|#{pane_current_path}"]);
  if (r.code) return []; // no server: no shells
  return r.out.split("\n").filter(Boolean).map((l) => { const [name, chat, nonce, command, activity, ...cwd] = l.split("|"); return { name, chat: chat || null, nonce, command, activity: Number(activity) * 1000, cwd: cwd.join("|") }; }).filter((x) => NAME_RE.test(x.name));
}
// #endregion

// #region setup
export async function setupTerminal(o: { stateDir: string; cwd: string }): Promise<void> {
  if (!Bun.which("tmux") || !Bun.which("bash")) return;
  dir = join(o.stateDir, "terminal");
  socket = process.env.CT_TERM_SOCKET || "ct-app";
  defaultCwd = o.cwd;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "bashrc"), RC);
  writeFileSync(join(dir, "tmux.conf"), [
    "set -g status off", `set -g history-limit ${HISTORY}`, "set -g detach-on-destroy on",
    "set -g default-terminal screen-256color", "set -g default-shell /bin/bash", "set -s escape-time 10", "set -g mouse off",
    "setw -g allow-rename off", "setw -g aggressive-resize off", "",
  ].join("\n"));
  ready = true;
  setInterval(() => void sweep().catch((e) => fail("idle check", e)), TICK_MS).unref();
}
export const terminalReady = (): boolean => ready;

/** Ends the shells that had no output, input or viewer for a day. */
export async function sweep(now = Date.now()): Promise<void> {
  for (const [t, v] of tickets) if (v.until < now) tickets.delete(t);
  for (const r of await rows()) {
    const s = shells.get(r.name);
    if (s?.viewers.size) continue;
    if (now - Math.max(r.activity, s?.usedAt ?? 0) > IDLE_MS) { log(`${r.name} unused for a day, closing`); await closeShell(r.name); }
  }
}
// #endregion

// #region the shells
const chatShell = (chat: string): string => `ct-${chat.replace(/[^A-Za-z0-9]/g, "").slice(0, 8)}`;

async function open(name: string, chat: string | null, cwd: string): Promise<Shell> {
  if (!ready) throw new Error("No terminal here");
  if (!NAME_RE.test(name)) throw new Error("Unknown session");
  const have = shells.get(name);
  if (have && !have.closed) return have;
  let p = opening.get(name);
  if (!p) { p = start(name, chat, cwd).finally(() => opening.delete(name)); opening.set(name, p); }
  return p;
}
async function start(name: string, chat: string | null, cwd: string): Promise<Shell> {
  let row = (await rows()).find((r) => r.name === name);
  if (!row) {
    const nonce = randomUUID().replace(/-/g, "").slice(0, 16), dirOk = cwd && existsSync(cwd) ? cwd : existsSync(defaultCwd) ? defaultCwd : "/";
    const args = ["new-session", "-d", "-s", name, "-c", dirOk, "-x", "120", "-y", "32", "-e", `CT_TERM_NONCE=${nonce}`, ...(chat ? ["-e", `${CHAT_ENV}=${chat}`] : []), "bash", "--rcfile", join(dir, "bashrc"), "-i"];
    // the first shell starts the tmux server, so that one decides where it lives
    const own = (await tmux(["list-sessions"])).code ? await scope() : null;
    const made = own ? await exec([...own.argv, ...base(), ...args], own.env) : await tmux(args);
    if (made.code) throw new Error(made.err || "tmux did not start");
    await tmux(["set-option", "-t", `=${name}:`, "@nonce", nonce]);
    if (chat) await tmux(["set-option", "-t", `=${name}:`, "@chat", chat]);
    row = { name, chat, nonce, command: "bash", cwd: dirOk, activity: Date.now() };
  }
  const s: Shell = new Shell(name, row.chat, row.nonce, tmux, base(), shellEnv(), () => { if (shells.get(s.name) === s) shells.delete(s.name); });
  await s.attach();
  shells.set(name, s);
  // until the first prompt, keys would be typed before the shell reads them
  for (const end = Date.now() + 10_000; Date.now() < end && !/\S/.test(await s.screen()); await Bun.sleep(50)) { /* starting */ }
  return s;
}
/** The shell of a chat, started when it is first needed. */
export const shellOf = (chat: string, cwd: string): Promise<Shell> => open(chatShell(chat), chat, cwd);

export async function closeShell(name: string): Promise<void> {
  if (!NAME_RE.test(name)) return;
  await tmux(["kill-session", "-t", `=${name}`]);
  shells.get(name)?.detach();
  shells.delete(name);
}
/** An edit gives a chat a new id: its shell goes with it. */
export async function terminalRenamed(from: string, to: string): Promise<void> {
  if (!ready) return;
  const a = chatShell(from), b = chatShell(to);
  if (!(await rows()).some((r) => r.name === a && r.chat === from)) return;
  if (a !== b && (await tmux(["rename-session", "-t", `=${a}`, b])).code) return;
  await tmux(["set-option", "-t", `=${b}:`, "@chat", to]);
  const s = shells.get(a);
  if (s) { shells.delete(a); s.name = b; s.chat = to; shells.set(b, s); }
}
/** For tests and a clean end: ends the tmux server with all its shells. */
export async function endTerminals(): Promise<void> {
  for (const s of shells.values()) s.detach();
  shells.clear();
  await tmux(["kill-server"]);
}
// #endregion

// #region the tools
type Answer = { content: { type: "text"; text: string }[]; isError?: boolean };
const say = (text: string): Answer => ({ content: [{ type: "text", text }] });
const refuse = (text: string): Answer => ({ content: [{ type: "text", text }], isError: true });
const KEY_RE = /^(([CMS]-)*([!-~]|Enter|Escape|Tab|BTab|Space|BSpace|DC|IC|Up|Down|Left|Right|Home|End|PageUp|PageDown|F([1-9]|1[0-2])))$/;
// beforeCommand, afterCommand: what the person's Bash hooks say before and after a command (app-runner.ts). A command here is a
// Bash command to them: without this a chat would get past them by typing it in the terminal.
export type Caller = {
  readonly id: string; readonly cwd: string;
  beforeCommand?(command: string): Promise<{ refused?: string; command: string; context: string }>;
  afterCommand?(command: string, output: string): Promise<string>;
};
const withContext = (a: Answer, ...context: string[]): Answer => { const said = context.filter(Boolean); return said.length ? { ...a, content: [...a.content, ...said.map((text) => ({ type: "text" as const, text }))] } : a; };

async function report(s: Shell, r: RunResult, seconds: number): Promise<Answer> {
  if (r.state === "done") return say(`${r.output ? r.output + "\n" : ""}[exit code ${r.exit}]`);
  if (r.state === "ended") return say(`${r.output ? r.output + "\n" : ""}[the shell ended; the next command starts a new one]`);
  if (!r.started) return say(`The command did not start. The shell may wait for the rest of it (an open quote, a heredoc). Screen:\n${capText(await s.screen())}`);
  return say(`${r.output ? r.output + "\n" : ""}[still running after ${seconds} s: read with wait for the rest, send to answer a prompt or interrupt with C-c]`);
}

export async function runTool(c: Caller, a: { command: string; timeout?: number }): Promise<Answer> {
  let command = a.command.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!command.trim()) return refuse("Empty command");
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(command)) return refuse("Control characters in the command: use send");
  if (command.length > 50_000) return refuse("Command over 50000 characters: write it to a file");
  const seconds = Math.max(1, Math.min(600, a.timeout ?? 30));
  const asked = await c.beforeCommand?.(command);
  if (asked?.refused !== undefined) return refuse(asked.refused);
  if (asked) command = asked.command;
  const s = await shellOf(c.id, c.cwd);
  const r = await s.run(command, seconds * 1000);
  if (r.state === "busy") return refuse(`The terminal is busy: a program is running in it. Use read, or send to talk to it. Screen:\n${capText(await s.screen())}`);
  return withContext(await report(s, r, seconds), asked?.context ?? "", r.state === "done" ? (await c.afterCommand?.(command, r.output)) ?? "" : "");
}
export async function readTool(c: Caller, a: { lines?: number; wait?: number }): Promise<Answer> {
  const s = await shellOf(c.id, c.cwd);
  const seconds = Math.max(0, Math.min(600, a.wait ?? 0));
  if (seconds && s.state.running) {
    const r = (await s.wait(seconds * 1000))!;
    if (r.state !== "running") return report(s, r, seconds);
  }
  const { running, exit } = s.state;
  const status = s.busy ? "[a program is running]" : running || exit === null ? "[at the prompt]" : `[at the prompt; last command from run: exit code ${exit}]`;
  return say(`${capText(await s.screen(Math.max(0, Math.min(HISTORY, a.lines ?? 0))), 2000, 28_000)}\n${status}`);
}
export async function sendTool(c: Caller, a: { text?: string; keys?: string[]; enter?: boolean }): Promise<Answer> {
  const bad = a.keys?.find((k) => !KEY_RE.test(k));
  if (bad !== undefined) return refuse(`Unknown key: ${bad}`);
  if (!a.text && !a.keys?.length && !a.enter) return refuse("Nothing to send");
  const s = await shellOf(c.id, c.cwd);
  // At the prompt a line that is entered is a command: run has the checks for it, and its exit code.
  const enters = a.enter || /[\r\n]/.test(a.text ?? "") || a.keys?.some((k) => /(^|-)Enter$|^C-[jmoJMO]$/.test(k));
  if (enters && !s.busy) return refuse("At the prompt: use run for a command");
  const asked = a.text?.trim() ? await c.beforeCommand?.(a.text) : undefined; // the program can be a shell
  if (asked?.refused !== undefined) return refuse(asked.refused);
  if (a.text) await s.paste(a.text);
  if (a.keys?.length) await s.keys(a.keys);
  if (a.enter) await s.keys(["Enter"]);
  await Bun.sleep(700);
  return say(`${capText(await s.screen(), 2000, 28_000)}\n${s.busy ? "[a program is running]" : "[at the prompt]"}`);
}

/** The `terminal` MCP server of one chat: in process for Claude, behind mcp-bridge.ts for a provider. */
export function terminalServer(c: Caller) {
  const tried = async (f: () => Promise<Answer>) => f().catch((e: Error) => { fail("tool", e); return refuse(`Terminal: ${e.message}`); });
  return createSdkMcpServer({
    name: "terminal",
    tools: [
      tool(
        "run",
        "Run a command in this chat's terminal, which the user watches live: it is typed there and executed. Returns its output and exit code. The shell keeps its folder and variables between calls. After the timeout the command keeps running and what is there so far is returned.",
        { command: z.string().describe("Bash, one or more lines"), timeout: z.number().optional().describe("Seconds to wait (default 30, at most 600)") },
        async (a) => tried(() => runTool(c, a)),
      ),
      tool(
        "read",
        "Read the terminal: the screen, or more lines of its history. With `wait`, first waits for the end of a command that run left running.",
        { lines: z.number().optional().describe("History lines before the screen (default 0)"), wait: z.number().optional().describe("Seconds to wait for the running command (at most 600)") },
        async (a) => tried(() => readTool(c, a)),
      ),
      tool(
        "send",
        "Type into the terminal: an answer to a prompt, keys to a full screen program, C-c to interrupt. Returns the screen a moment later.",
        { text: z.string().optional().describe("Text to type"), keys: z.array(z.string()).optional().describe("Keys after the text, tmux names: C-c, C-d, Enter, Escape, Tab, Up, Down, q"), enter: z.boolean().optional().describe("Press Enter at the end") },
        async (a) => tried(() => sendTool(c, a)),
      ),
    ],
  });
}
export function terminalPrompt(): string {
  if (!ready) return "";
  return [
    "",
    "- mcp__terminal__run, mcp__terminal__read, mcp__terminal__send: a shell the user sees in the Terminal panel,",
    "  one per chat, and can type in too. Use it for commands that run long, ask questions or need a real",
    "  terminal, and for anything the user wants to watch or take over (a sign-in, a password: ask them to type",
    "  it there). Everything else stays with the Bash tool.",
  ].join("\n");
}
// #endregion

// #region for the person: routes and sockets
export type Session = { id: string; chat: string | null; command: string; cwd: string };
const list = async (): Promise<Session[]> => (await rows()).map((r) => ({ id: r.name, chat: r.chat, command: r.command, cwd: r.cwd }));

/** The app's requests; the caller has checked who asks. `cwdOf`: the folder of a chat. */
export async function terminalRoute(req: Request, cwdOf: (chat: string) => Promise<string | undefined>): Promise<{ body: unknown; status?: number }> {
  if (req.method === "GET") return { body: { ready, sessions: ready ? await list() : [] } };
  const b = await req.json().catch(() => ({})) as { op?: string; chat?: string | null; session?: string | null };
  const chat = typeof b.chat === "string" && /^[A-Za-z0-9-]{6,}$/.test(b.chat) ? b.chat : null;
  try {
    if (!ready) throw new Error("No terminal here");
    if (b.op === "close" && b.session) { await closeShell(b.session); return { body: { sessions: await list() } }; }
    if (b.op === "open" || b.op === "new") {
      const all = await list();
      let name = b.op === "open" && b.session && all.some((s) => s.id === b.session) ? b.session : null;
      if (!name && b.op === "open" && chat) name = chatShell(chat);
      // without a chat: the newest of the person's own, else a first one
      if (!name && b.op === "open") name = all.filter((s) => !s.chat).at(-1)?.id ?? null;
      if (!name) for (let n = 1; !name; n++) if (!all.some((s) => s.id === `sh-${n}`)) name = `sh-${n}`;
      const of = name.startsWith("ct-") ? all.find((s) => s.id === name)?.chat ?? chat : null;
      const shell = await open(name, of, (of && (await cwdOf(of))) || defaultCwd);
      // a ticket, since the socket request cannot carry who asks
      const ticket = randomUUID(); tickets.set(ticket, { name: shell.name, until: Date.now() + TICKET_MS });
      return { body: { ticket, session: shell.name, sessions: await list() } };
    }
  } catch (e) { fail(b.op ?? "request", e); return { body: { error: `Terminal: ${(e as Error).message}` }, status: 502 }; }
  return { body: { error: "op required" }, status: 400 };
}

export type TermSock = { kind: "term"; name: string; cols: number; rows: number; shell?: Shell; viewer?: Viewer; queue: Promise<void> };
/** Socket requests. undefined: taken; null: not one of these. */
export function terminalUpgrade(req: Request, server: { upgrade(r: Request, o: { data: TermSock }): boolean }): Response | undefined | null {
  const u = new URL(req.url);
  if (u.pathname !== VIEW_PATH) return null;
  const t = u.searchParams.get("ticket") || "", ticket = tickets.get(t);
  tickets.delete(t);
  if (!ticket || ticket.until < Date.now()) return new Response("Forbidden", { status: 403 });
  const data: TermSock = { kind: "term", name: ticket.name, cols: Number(u.searchParams.get("cols")), rows: Number(u.searchParams.get("rows")), queue: Promise.resolve() };
  return server.upgrade(req, { data }) ? undefined : new Response("Upgrade failed", { status: 400 });
}
// What a viewer sends, in the order it was sent: {t:"in", d} keys, {t:"paste", d}, {t:"size", c, r}.
export const terminalSocket = {
  open(ws: ServerWebSocket<TermSock>): void {
    const d = ws.data;
    d.queue = (async () => {
      const s = shells.get(d.name) ?? (await open(d.name, null, defaultCwd));
      await s.resize(d.cols, d.rows);
      d.shell = s;
      d.viewer = {
        // a slow line: the viewer is dropped and comes back to a fresh copy, nothing piles up
        send: (b) => { ws.sendBinary(new Uint8Array(b)); if (ws.getBufferedAmount() > 8e6) ws.close(1013, "Too slow"); },
        end: () => ws.close(4000, "Shell ended"),
      };
      await s.join(d.viewer);
    })().catch((e) => { fail("view", e); ws.close(1011, "Terminal unavailable"); });
  },
  message(ws: ServerWebSocket<TermSock>, m: string | Uint8Array): void {
    const d = ws.data;
    d.queue = d.queue.then(async () => {
      const s = d.shell, b = JSON.parse(String(m)) as { t?: string; d?: string; c?: number; r?: number };
      if (b.t === "ping") return void ws.send("pong");
      if (!s || s.closed) return;
      if (b.t === "in" && typeof b.d === "string") s.input(b.d);
      else if (b.t === "paste" && typeof b.d === "string" && b.d) await s.paste(b.d);
      else if (b.t === "size") await s.resize(b.c ?? 0, b.r ?? 0);
    }).catch((e) => fail("input", e));
  },
  close(ws: ServerWebSocket<TermSock>): void {
    const d = ws.data;
    void d.queue.then(() => { if (d.viewer) d.shell?.leave(d.viewer); });
  },
};
// #endregion
