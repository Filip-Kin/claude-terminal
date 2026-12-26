// Google logins for the Gemini provider: where a plan's login lives, signing one in (`agy login
// --no-browser`) and its quota (`agy usage --json`). The shared plan is the box's own login and never leaves it.
//
// A plan "home" is a directory the core made: agy runs with HOME=<home> to sign in and with
// --gemini-dir=<home>/.gemini to chat, so the login is <home>/.gemini/antigravity-cli/antigravity-oauth-token-unified
// plus its empty "-session" marker; agy counts as signed out without both.
// Saved conversations are not per plan: each plan's gemini dir links them to the default one, so a
// chat keeps its history when its plan changes.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { ProviderLimits, ProviderSkill, SharedProxyLink } from "../../plugins";
import { arr, obj, str } from "./acp";
import { hooksJson } from "./hook-bridge";
import { quietDir } from "./startup";

export type Env = Record<string, string | undefined>;
export type AuthDeps = {
  bin: () => string | null;
  stateDir: string;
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
// A guest's shared plan runs through the host's proxy (shared-proxy.ts in this folder): agy gets a home
// whose login file holds no credential, the proxy's loopback address for its API, and an HTTPS proxy
// that refuses the Google hosts agy would otherwise call with that placeholder (a 401 from one of them
// ends the turn). agy wants a refresh token in the file before it starts an ACP session.
const PLACEHOLDER = "placeholder-not-a-token";
let linked: { home: string; env: Record<string, string> } | null = null;
export function linkShared(link: SharedProxyLink, stateDir: string): void {
  const home = join(stateDir, "shared-home"), file = tokenFileOf(home);
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const token = { access_token: PLACEHOLDER, token_type: "Bearer", refresh_token: PLACEHOLDER, expiry: "2099-01-01T00:00:00Z" };
  writeFileSync(file, JSON.stringify({ token, auth_method: "consumer", unified: true, id_token_email: "shared@example.invalid" }), { mode: 0o600 });
  writeFileSync(join(file, "..", MARKER), "", { mode: 0o600 });
  const tunnel = link.connectProxy, direct = "127.0.0.1,localhost";
  linked = { home, env: { CLOUD_CODE_URL: link.url, HTTPS_PROXY: tunnel, https_proxy: tunnel, NO_PROXY: direct, no_proxy: direct } };
}
export const unlinkShared = (): void => { linked = null; };
// The home agy runs on for a plan (null: the shared login, or in a linked guest the placeholder).
export function homeFor(home: string | null): string {
  return home ?? linked?.home ?? userHome();
}
export const planEnv = (home: string | null): Record<string, string> => ({ ...FILE_LOGIN, ...(home === null ? linked?.env : {}) });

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
  const p = Bun.spawn(argv(bin, args), { cwd: quietDir(d.stateDir), env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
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

export function signedIn(home: string | null): boolean {
  return existsSync(tokenFileOf(homeFor(home)));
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
// agy asks on its own only for some tools: a file write runs unprompted. The hooks (hook-bridge.ts) make
// every tool, subagents' included, ask the app first.
// Another hook runs before every model call: a message the app left for this conversation (inbox-<id>.json,
// chat.ts inject) goes in front of it. The id is checked, so a subagent does not take its parent's.
const INBOX_HOOK = `id=$(sed -n 's/.*"conversationId": *"\\([A-Za-z0-9-]*\\)".*/\\1/p' | head -n 1); f="inbox-$id.json"; if [ -n "$id" ] && mv "$f" "$f.sent" 2>/dev/null; then cat "$f.sent"; else echo '{}'; fi`;
const INBOX = { "app-inbox": { PreInvocation: [{ type: "command", command: INBOX_HOOK, timeout: 10 }] } };

export const skillsDir = (geminiDir: string): string => join(geminiDir, "config", "skills"); // where agy finds a person's skills
export function chatDir(home: string | null, id: string, servers: HttpServer[], d: AuthDeps, skills: ProviderSkill[] = [], hookUrl: string | null = null): string {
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
  // one link per skill; the person's agy skills come too
  rmSync(skillsDir(dir), { recursive: true, force: true }); // links are removed, not followed
  mkdirSync(skillsDir(dir), { mode: 0o700 });
  let theirs: string[] = [];
  try { theirs = readdirSync(skillsDir(shared)); } catch { /* none */ }
  for (const s of [...skills, ...theirs.map((name) => ({ name, dir: join(skillsDir(shared), name) }))]) {
    const link = join(skillsDir(dir), s.name);
    if (/^[^/]+$/.test(s.name) && !s.name.startsWith(".") && !existsSync(link)) symlinkSync(s.dir, link);
  }
  let mine: Record<string, unknown> = {};
  try { mine = obj(obj(JSON.parse(readFileSync(join(shared, "config", "mcp_config.json"), "utf8"))).mcpServers); } catch { /* none set up */ }
  const app = Object.fromEntries(servers.map((s) => [s.name, { serverUrl: s.url, headers: s.headers, timeoutSeconds: TOOL_TIMEOUT_S }]));
  writeFileSync(join(dir, "config", "hooks.json"), JSON.stringify({ ...INBOX, ...hooksJson(hookUrl) }), { mode: 0o600 });
  writeFileSync(join(dir, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { ...mine, ...app } }), { mode: 0o600 });
  return dir;
}
export const dropChatDir = (id: string, d: AuthDeps): void => rmSync(join(d.stateDir, "chats", id), { recursive: true, force: true }); // links are removed, not followed

// Makes a home ready for agy: the conversation links.
export function prepare(home: string | null, d: AuthDeps): string {
  const dir = homeFor(home), base = join(geminiDirOf(userHome()), "antigravity-cli");
  if (dir === userHome()) return dir;
  const own = join(geminiDirOf(dir), "antigravity-cli");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  linkStore(own, base, d);
  return dir;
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
        cwd: quietDir(d.stateDir), env: agyEnv(home, { ...FILE_LOGIN, TERM: "xterm-256color" }),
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
// remaining_fraction, reset_time? } }. Only the Gemini group is read: its models are the ones offered.
export function parseUsage(reply: unknown): ProviderLimits | null {
  const groups = arr(obj(obj(obj(reply).command).data).groups).map(obj);
  const group = groups.find((g) => /gemini/i.test(str(g.name)));
  const out: ProviderLimits = {};
  for (const b of arr(group?.buckets).map(obj)) {
    const key = b.window === "5h" ? "fiveHour" : b.window === "weekly" ? "sevenDay" : undefined;
    if (!key || typeof b.remaining_fraction !== "number") continue;
    out[key] = { utilization: Math.round((1 - b.remaining_fraction) * 1000) / 10, resetsAt: str(b.reset_time) || null };
  }
  return out.fiveHour || out.sevenDay ? out : null;
}

// Two that ask at once share one call. The app keeps the reading (provider-ration.ts); a second cache here
// would hand it the old one at the end of a turn.
const running = new Map<string, Promise<string>>();
function usageReply(home: string | null, d: AuthDeps): Promise<string> {
  const dir = prepare(home, d), have = running.get(dir);
  if (have) return have;
  const out = run(d, ["usage", "--json"], agyEnv(dir, planEnv(home)), 60_000).then((r) => {
    if (r.code !== 0) throw new Error(`agy usage exited ${r.code}: ${r.err.trim().split("\n").at(-1)?.slice(0, 200)}`);
    return r.out;
  }).finally(() => running.delete(dir));
  running.set(dir, out);
  return out;
}

// The API answers a call that does not look like agy with a 403, or as "ineligible" with no project.
export const AGY_HEADERS = { "user-agent": "antigravity/cli/1.6.4 (aidev_client; os_type=linux; arch=amd64; auth_method=consumer)", "x-aicode-account-track": "consumer" };
// A linked guest asks the host's proxy itself: `agy usage` needs userinfo, which the placeholder login
// cannot read. The API leaves out a fraction of zero.
async function sharedUsage(url: string): Promise<ProviderLimits | null> {
  const res = await fetch(`${url}/v1internal:retrieveUserQuotaSummary`, { method: "POST", headers: { ...AGY_HEADERS, "content-type": "application/json" }, body: "{}" });
  if (!res.ok) throw new Error(`shared plan limits answered ${res.status}`);
  const groups = arr(obj(await res.json()).groups).map(obj).map((g) => ({
    name: str(g.displayName),
    buckets: arr(g.buckets).map(obj).map((b) => ({ window: b.window, remaining_fraction: b.remainingFraction ?? (b.resetTime ? 0 : undefined), reset_time: b.resetTime })),
  }));
  return parseUsage({ command: { data: { groups } } });
}

export async function usage(home: string | null, d: AuthDeps): Promise<ProviderLimits | null> {
  if (!signedIn(home)) return null;
  if (home === null && linked) return sharedUsage(linked.env.CLOUD_CODE_URL);
  const out = await usageReply(home, d);
  const limits = parseUsage(JSON.parse(out));
  if (!limits) d.log("agy usage: no quota window recognised:", out.slice(0, 600));
  return limits;
}
// #endregion
