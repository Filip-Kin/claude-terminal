// Google logins for the Gemini provider: where a plan's login lives, signing one in (`agy login
// --no-browser`), its quota (`agy usage --json`), and the shared login a guest container gets.
//
// A plan "home" is a directory the core made: agy runs with HOME=<home> to sign in and with
// --gemini-dir=<home>/.gemini to chat, so the login is <home>/.gemini/antigravity-cli/antigravity-oauth-token-unified
// plus its empty "-session" marker; agy counts as signed out without both.
// Saved conversations are not per plan: each plan's gemini dir links them to the default one, so a
// chat keeps its history when its plan changes.
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { ProviderLimits } from "../../plugins";
import { arr, obj, str } from "./acp";

export type Env = Record<string, string | undefined>;
export type AuthDeps = {
  bin: () => string | null;
  stateDir: string;
  sharedMount: string;   // in a guest: a read-only folder holding the owner's token file
  log: (...a: unknown[]) => void;
  loginTimeoutMs: number;
};

const TOKEN = "antigravity-oauth-token-unified";
const MARKER = `${TOKEN}-session`; // always empty
const STORE = ["conversations", "brain"]; // what session/resume reads
const userHome = () => process.env.HOME || homedir();
export const geminiDirOf = (home: string) => join(home, ".gemini");
export const tokenFileOf = (home: string) => join(geminiDirOf(home), "antigravity-cli", TOKEN);

// #region homes
// A login is always a token file, never the desktop keyring: every agy process here gets
// AGY_CLI_FORCE_FILE_TOKEN_STORAGE, so a box signs its shared plan in with the same variable set.
const FILE_LOGIN: Record<string, string> = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" };
const mounted = (d: AuthDeps) => existsSync(join(d.sharedMount, TOKEN)); // a guest with the owner's token

// The home agy runs on for a plan (null: the shared login). In a guest with the owner's token mounted,
// the shared login is a private writable home that gets a fresh copy of that token.
export function homeFor(home: string | null, d: AuthDeps): string {
  if (home) return home;
  return mounted(d) ? join(d.stateDir, "shared") : userHome();
}
export const planEnv = (): Record<string, string> => ({ ...FILE_LOGIN });

const script = (bin: string) => /\.[cm]?[jt]s$/.test(bin); // the test agent runs under this bun
const argv = (bin: string, args: string[]) => (script(bin) ? [process.execPath, bin, ...args] : [bin, ...args]);
const agyEnv = (home: string, extra: Record<string, string>): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  return { ...env, HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...extra };
};
async function run(d: AuthDeps, args: string[], env: Record<string, string>, ms: number): Promise<{ code: number; out: string; err: string }> {
  const bin = d.bin();
  if (!bin) return { code: -1, out: "", err: "Antigravity CLI not found" };
  const p = Bun.spawn(argv(bin, args), { cwd: env.HOME, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const kill = setTimeout(() => p.kill(), ms);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(kill);
  return { code, out, err };
}
// `agy login --status` for a home: the account it is signed in to, or null.
export async function statusOf(d: AuthDeps, home: string, env: Record<string, string>): Promise<{ account?: string } | null> {
  const r = await run(d, ["login", "--status"], agyEnv(home, env), 30_000);
  if (r.code !== 0) return null;
  return { account: /Signed in as (\S+@\S+?)(?=[\s(]|\.?$)/m.exec(r.out)?.[1].toLowerCase() };
}

export function signedIn(home: string | null, d: AuthDeps): boolean {
  return existsSync(tokenFileOf(home ?? userHome())) || (!home && mounted(d));
}

function linkStore(own: string, base: string, d: AuthDeps): void {
  for (const name of STORE) {
    const link = join(own, name);
    mkdirSync(join(base, name), { recursive: true });
    try {
      if (lstatSync(link).isSymbolicLink()) continue;
      rmdirSync(link); // agy made an empty one; a folder with files in it stays
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") { d.log(`conversation link ${link}:`, (e as Error).message); continue; }
    }
    symlinkSync(join(base, name), link);
  }
}

export type HttpServer = { name: string; url: string; headers: Record<string, string> };
export const TOOL_TIMEOUT_S = 86_400; // a question card waits for the person

// The gemini dir one chat's agy runs on, when it has app tools. agy gives an MCP call 3 minutes
// unless its own mcp_config.json says otherwise (an ACP server entry cannot), so the chat gets a dir
// of its own with those servers in that file; login, settings and conversations are linked in.
// agy asks on its own only for some tools: a file write runs unprompted. This hook makes every tool,
// subagents' included, ask over ACP (session/request_permission), where the app decides.
const PERMISSION_HOOK = { "app-permissions": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `cat >/dev/null; echo '{"decision":"force_ask"}'`, timeout: 30 }] }] } };

export function chatDir(home: string | null, id: string, servers: HttpServer[], d: AuthDeps): string {
  const from = geminiDirOf(prepare(home, d)), shared = geminiDirOf(userHome());
  const dir = join(d.stateDir, "chats", id, ".gemini"), own = join(dir, "antigravity-cli");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "config"), { recursive: true, mode: 0o700 });
  linkStore(own, join(shared, "antigravity-cli"), d);
  for (const [src, dst] of [
    // a token refresh replaces the link with a file in this dir; the refresh token stays the same
    [join(from, "antigravity-cli", TOKEN), join(own, TOKEN)],
    [join(from, "antigravity-cli", MARKER), join(own, MARKER)],
    [join(shared, "antigravity-cli", "settings.json"), join(own, "settings.json")],
    [join(shared, "GEMINI.md"), join(dir, "GEMINI.md")],
  ]) {
    rmSync(dst, { force: true });
    if (existsSync(src)) symlinkSync(src, dst);
  }
  let mine: Record<string, unknown> = {};
  try { mine = obj(obj(JSON.parse(readFileSync(join(shared, "config", "mcp_config.json"), "utf8"))).mcpServers); } catch { /* none set up */ }
  const app = Object.fromEntries(servers.map((s) => [s.name, { serverUrl: s.url, headers: s.headers, timeoutSeconds: TOOL_TIMEOUT_S }]));
  writeFileSync(join(dir, "config", "hooks.json"), JSON.stringify(PERMISSION_HOOK), { mode: 0o600 });
  writeFileSync(join(dir, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { ...mine, ...app } }), { mode: 0o600 });
  return dir;
}
export const dropChatDir = (id: string, d: AuthDeps): void => rmSync(join(d.stateDir, "chats", id), { recursive: true, force: true }); // links are removed, not followed

// Makes a home ready for agy: the conversation links, and in a guest the shared token.
export function prepare(home: string | null, d: AuthDeps): string {
  const dir = homeFor(home, d), base = join(geminiDirOf(userHome()), "antigravity-cli");
  if (dir === userHome()) return dir;
  const own = join(geminiDirOf(dir), "antigravity-cli");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  linkStore(own, base, d);
  if (!home) {
    const file = tokenFileOf(dir);
    copyFileSync(join(d.sharedMount, TOKEN), file);
    chmodSync(file, 0o600);
    writeFileSync(join(own, MARKER), "", { mode: 0o600 });
  }
  return dir;
}

// Host: keep a copy of the owner's token file where guest containers mount it (add-guest.sh creates
// the folder, group www-data; without the folder nothing is shared). No file, no copy: a keyring
// login is not exported.
export function publishShared(shareDir: string, d: AuthDeps): void {
  if (!existsSync(shareDir) || mounted(d)) return;
  const src = tokenFileOf(userHome()), dst = join(shareDir, TOKEN);
  try {
    if (!existsSync(src)) { rmSync(dst, { force: true }); return; }
    const data = readFileSync(src, "utf8");
    if (existsSync(dst) && readFileSync(dst, "utf8") === data) return;
    const tmp = join(shareDir, `.${TOKEN}.tmp`);
    rmSync(tmp, { force: true });
    copyFileSync(src, tmp);
    chmodSync(tmp, 0o640);
    renameSync(tmp, dst);
  } catch (e) { d.log("shared token not published:", (e as Error).message); }
}

// Why the shared login cannot be used. A guest has the mount and needs the owner's file in it; the
// host shares once add-guest.sh made shareDir. Neither: nothing is shared and there is nothing to say.
export const MISSING = "Shared sign-in missing";
let told = "";
export function sharedProblem(shareDir: string, d: AuthDeps): string | null {
  let why = "";
  const own = existsSync(tokenFileOf(userHome()));
  if (existsSync(d.sharedMount)) { if (!own && !mounted(d)) why = `no ${TOKEN} in ${d.sharedMount}`; }
  else if (existsSync(shareDir)) {
    publishShared(shareDir, d);
    if (!own) why = `no ${tokenFileOf(userHome())}: sign in with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login`;
    else if (!existsSync(join(shareDir, TOKEN))) why = `could not copy the token to ${shareDir}`;
  }
  if (why && why !== told) d.log("shared plan:", why);
  told = why;
  return why ? MISSING : null;
}
// #endregion

// #region sign-in
const ANSI = /\x1b\[[0-9;?>]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[78]/g;
export function signinFlow(d: AuthDeps) {
  type Running = { proc: ReturnType<typeof Bun.spawn>; out: string; home: string };
  let running: Running | undefined;
  const screen = (r: Running) => r.out.replace(ANSI, "");
  const cancel = () => {
    const r = running; running = undefined;
    if (!r) return;
    try { r.proc.kill(); } catch { /* exited */ }
    try { r.proc.terminal?.close(); } catch { /* closed */ }
  };
  const until = async <T>(check: () => T | undefined, ms: number): Promise<T | undefined> => {
    for (const end = Date.now() + ms; ;) {
      const v = check();
      if (v !== undefined || Date.now() >= end) return v;
      await Bun.sleep(100);
    }
  };
  return {
    cancel,
    async start(home: string): Promise<{ url: string } | { error: string }> {
      cancel();
      const bin = d.bin();
      if (!bin) return { error: "Antigravity CLI not found" };
      prepare(home, d);
      const r: Running = { proc: undefined as never, out: "", home };
      r.proc = Bun.spawn(argv(bin, ["login", "--no-browser"]), {
        cwd: home, env: agyEnv(home, { ...FILE_LOGIN, TERM: "xterm-256color" }),
        terminal: { cols: 2000, rows: 50, data(_t, data) { r.out = (r.out + new TextDecoder().decode(data)).slice(-16_000); } },
      });
      running = r;
      // the link counts once its line has ended, so a half-printed one never matches
      const url = await until(() => /(https:\/\/accounts\.google\.com\/\S+)\s/.exec(screen(r))?.[1] ?? (r.proc.exitCode !== null ? "" : undefined), d.loginTimeoutMs);
      if (!url) { d.log("sign-in printed no link:", screen(r).slice(-400)); cancel(); return { error: "Sign-in failed" }; }
      return { url };
    },
    async finish(code: string): Promise<{ account?: string } | { error: string }> {
      const r = running;
      if (!r) return { error: "Sign-in expired. Log in again" };
      if (!/^\S{8,2000}$/.test(code)) return { error: "Code not accepted" };
      const from = r.out.length;
      // Enter goes in its own write after the echo, so a long code is not taken as one paste.
      r.proc.terminal!.write(code);
      await until(() => (r.out.length > from ? true : undefined), 5_000);
      r.proc.terminal!.write("\r");
      const exit = await until(() => r.proc.exitCode ?? undefined, d.loginTimeoutMs);
      const said = r.out.slice(from).replace(ANSI, "").replace(code, "").replace(/\s+/g, " ").slice(-400);
      cancel();
      if (exit === 0 && existsSync(tokenFileOf(r.home))) return { account: (await statusOf(d, r.home, FILE_LOGIN))?.account };
      d.log(`sign-in ended with ${exit ?? "no exit"}:`, said);
      return { error: /invalid_grant|token exchange failed/i.test(said) ? "Code not accepted. Log in again" : "Sign-in failed" };
    },
  };
}
// #endregion

// #region quota
// `agy usage --json`: command.data.groups[] of { name, buckets[] { window: "weekly" | "5h",
// remaining_fraction, reset_time? } }. The models of a group share its two limits: the Gemini group,
// and one for the Claude and GPT models the same plan serves.
export function parseUsage(reply: unknown, gemini = true): ProviderLimits | null {
  const groups = arr(obj(obj(obj(reply).command).data).groups).map(obj);
  const group = groups.find((g) => /gemini/i.test(str(g.name)) === gemini);
  const out: ProviderLimits = {};
  for (const b of arr(group?.buckets).map(obj)) {
    const key = b.window === "5h" ? "fiveHour" : b.window === "weekly" ? "sevenDay" : undefined;
    if (!key || typeof b.remaining_fraction !== "number") continue;
    out[key] = { utilization: Math.round((1 - b.remaining_fraction) * 1000) / 10, resetsAt: str(b.reset_time) || null };
  }
  return out.fiveHour || out.sevenDay ? out : null;
}

// One reply covers both model groups: it is kept for a minute so asking for each costs one call.
const replies = new Map<string, { at: number; out: Promise<string> }>();
async function usageReply(home: string | null, d: AuthDeps): Promise<string> {
  const dir = prepare(home, d), have = replies.get(dir);
  if (have && Date.now() - have.at < 60_000) return have.out;
  const out = run(d, ["usage", "--json"], agyEnv(dir, planEnv()), 60_000).then((r) => {
    if (r.code !== 0) throw new Error(`agy usage exited ${r.code}: ${r.err.trim().split("\n").at(-1)?.slice(0, 200)}`);
    return r.out;
  });
  replies.set(dir, { at: Date.now(), out });
  out.catch(() => replies.delete(dir)); // a failure is not kept
  return out;
}

export async function usage(home: string | null, gemini: boolean, d: AuthDeps): Promise<ProviderLimits | null> {
  if (!signedIn(home, d)) return null;
  const out = await usageReply(home, d);
  const limits = parseUsage(JSON.parse(out), gemini);
  if (!limits) d.log("agy usage: no quota window recognised:", out.slice(0, 600));
  return limits;
}
// #endregion
