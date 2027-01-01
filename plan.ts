// Per-person plans: "shared" (the host's subscription token, injected into a guest's container or
// the host's own login) or any number of connected plans, each the person's own `claude setup-token`
// token under a name the person gives it. Same module on the host and in each guest. State lives in
// the person's home ($HOME):
//   $HOME/plans.json        { plans: [{ id, name }] }
//   $HOME/plan-tokens/<id>  the token, mode 600, never logged (older plans from `claude setup-token`)
//   $HOME/plans/<id>/       a full `claude auth login` config dir (.credentials.json); the CLI refreshes it
//                           and the usage query reads it. A plan with this file is a "login" plan.
//   $HOME/plan              "shared" | a plan id: the plan a new chat and a terminal tab start on
// Each chat in the app runs on its own plan (app-runner.ts): its process is started with that plan's
// token and CT_PLAN=<"shared" | plan id>. A plan of a model provider (plugins.ts) is a record with
// `provider` and its login in plans/<id>/; it has its own selection in $HOME/plan-<provider> and its
// own "shared" plan (the owner's default login for that provider). The selection is mirrored to plan.json with the plan names,
// the period history of the selection, and per chat the plan each of its processes started on
// (sessions). The collectors and the ration timer read it on the host: a guest writes /plan (a host-readable bind mount of
// /var/lib/claude-terminal/guest-plan/<user>), the host writes that directory for its own user directly.
import type { ProviderSignin, SigninResult } from "./plugins.ts";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// A guest's container (add-guest.sh sets GUEST_USER there).
export const inGuest = (): boolean => !!process.env.GUEST_USER;
export type PlanId = string; // "shared" or a connected plan's id
// account: "<org uuid>|<email>" of a Claude login plan, or what a provider's sign-in reports.
// provider: the model provider the plan is for (plugins.ts); absent means Claude.
export type PlanInfo = { id: string; name: string; account?: string; provider?: string };
export type Period = { since: number; plan: PlanId };
// A disconnected login plan: kept so the same account signing in again gets its old id and name back.
export type Retired = { id: string; name: string; account: string; provider?: string };
export type Mirror = { plan: PlanId; plans: PlanInfo[]; periods: Period[]; sessions: Record<string, Period[]>; retired: Retired[] };
export const HOST_PLAN_DIR = process.env.CT_HOST_PLAN_DIR || "/var/lib/claude-terminal/guest-plan"; // env: tests
export const GUEST_MIRROR_DIR = "/plan";
export const IN_GUEST = existsSync("/opt/google-mcp/src/index.ts");
export const NAME_MAX = 40;

let hostUser: string | null = null;
// The host's own user name (the key its mirror and usage rows go by). Set once at boot on the host.
export function setHostUser(name: string): void { hostUser = /^[a-z0-9_-]+$/i.test(name) ? name : null; }
// Where this process writes its plan mirror: /plan in a guest, the host user's directory on the host.
export function hostUserName(): string | null { return hostUser; }
export function mirrorDirOf(): string | null { return IN_GUEST ? GUEST_MIRROR_DIR : hostUser ? join(HOST_PLAN_DIR, hostUser) : null; }

const SHARED_TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN; // the injected shared token, captured at load

// #region guest side
const plansFile = (home: string) => join(home, "plans.json");
const tokenDir = (home: string) => join(home, "plan-tokens");
const tokenFile = (home: string, id: string) => join(tokenDir(home), id);
const selectionFile = (home: string, provider = CLAUDE) => join(home, provider === CLAUDE ? "plan" : `plan-${provider}`);
export const CLAUDE = "claude";
export const planProvider = (p: { provider?: string }): string => p.provider ?? CLAUDE;
const ID_RE = /^[a-z0-9]{8}$/;

// The connected plans, in the order they were added.
export function readPlans(home = homedir()): PlanInfo[] {
  try {
    const d = JSON.parse(readFileSync(plansFile(home), "utf8"));
    return Array.isArray(d.plans) ? d.plans.filter((p: any) => p && ID_RE.test(p.id) && typeof p.name === "string") : [];
  } catch { return []; }
}
function writePlans(plans: PlanInfo[], home: string): void {
  const tmp = join(home, ".plans.json.tmp");
  writeFileSync(tmp, JSON.stringify({ plans }) + "\n");
  renameSync(tmp, plansFile(home));
}
export const loginDir = (home: string, id: string) => join(home, "plans", id);
function loginAccessToken(dir: string): string | null {
  try {
    const t = JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8"))?.claudeAiOauth?.accessToken;
    return typeof t === "string" && t ? t : null;
  } catch { return null; }
}
// The account a login config dir is signed in to, as "<org uuid>|<email>": from the oauthAccount the
// CLI stores in .claude.json, else null.
export function storedAccount(dir: string): string | null {
  try {
    const a = JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8"))?.oauthAccount;
    return typeof a?.organizationUuid === "string" && typeof a?.emailAddress === "string" ? `${a.organizationUuid}|${a.emailAddress.toLowerCase()}` : null;
  } catch { return null; }
}
// storedAccount, else what `claude auth status` reports for the dir (orgId and email), else null.
export async function accountOf(dir: string, statusCmd: string[] = ["claude", "auth", "status"]): Promise<string | null> {
  const got = storedAccount(dir);
  if (got) return got;
  try {
    const env = { ...(process.env as Record<string, string>), CLAUDE_CONFIG_DIR: dir };
    delete env.CLAUDE_CODE_OAUTH_TOKEN; delete env.CT_PLAN;
    const p = Bun.spawn(statusCmd, { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const kill = setTimeout(() => p.kill(), 30_000);
    const out = await new Response(p.stdout).text(); await p.exited; clearTimeout(kill);
    const d = JSON.parse(out);
    return typeof d?.orgId === "string" && typeof d?.email === "string" ? `${d.orgId}|${d.email.toLowerCase()}` : null;
  } catch (e) { console.error("[plan] account lookup failed:", (e as Error).message); return null; }
}
// When a full-login plan's access token expires (epoch ms), or null.
export function planTokenExpiry(id: string, home = homedir()): number | null {
  try {
    const e = JSON.parse(readFileSync(join(loginDir(home, id), ".credentials.json"), "utf8"))?.claudeAiOauth?.expiresAt;
    return typeof e === "number" ? e : null;
  } catch { return null; }
}
export const TOKEN_MARGIN_MS = 3_600_000; // a process must start with at least this much token life left
// Whether a process started on `used` must be replaced before its next turn: the plan's file holds a
// different (refreshed) token, or `used` expires within the margin. Setup-token plans never expire here.
export function planTokenStale(id: string, used: string | undefined, now = Date.now(), home = homedir(), margin = TOKEN_MARGIN_MS): boolean {
  if (!isLoginPlan(id, home)) return false;
  const exp = planTokenExpiry(id, home);
  return planToken(id, home) !== used || (exp !== null && exp - now < margin);
}
// Asks the CLI (via refresh) to renew every login plan whose token expires within the margin.
export async function refreshExpiringPlans(refresh: (id: string) => Promise<unknown>, now = Date.now(), home = homedir(), margin = TOKEN_MARGIN_MS): Promise<string[]> {
  const ids = readPlans(home).filter((p) => isLoginPlan(p.id, home) && (planTokenExpiry(p.id, home) ?? Infinity) - now < margin).map((p) => p.id);
  for (const id of ids) { try { await refresh(id); } catch (e) { console.error("[plan] refresh failed:", id, (e as Error).message); } }
  return ids;
}
// Whether a plan is a full-login plan (needs its config dir for the usage query).
export const isLoginPlan = (id: string, home = homedir()): boolean => ID_RE.test(id) && loginAccessToken(loginDir(home, id)) !== null;
// A full-login plan's current access token (the CLI keeps it fresh), else the plan's setup-token.
export function planToken(id: string, home = homedir()): string | null {
  if (!ID_RE.test(id)) return null;
  const t = loginAccessToken(loginDir(home, id));
  if (t) return t;
  try { return readFileSync(tokenFile(home, id), "utf8").trim() || null; } catch { return null; }
}
export const planName = (id: string, home = homedir()): string | null => readPlans(home).find((p) => p.id === id)?.name ?? null;
export const plansOf = (provider: string, home = homedir()): PlanInfo[] => readPlans(home).filter((p) => planProvider(p) === provider);
// A plan a process can start on: the id of a listed plan of this provider (for Claude, with its token
// present), else "shared".
export function usablePlan(id: unknown, home = homedir(), provider = CLAUDE): PlanId {
  if (typeof id !== "string" || id === "shared" || !plansOf(provider, home).some((p) => p.id === id)) return "shared";
  return provider !== CLAUDE || planToken(id, home) ? id : "shared";
}
// usablePlan for a provider chat: with no shared login, "shared" means the first connected plan.
export function usableProviderPlan(id: unknown, provider: string, sharedSignedIn: boolean, home = homedir()): PlanId {
  const plan = usablePlan(id, home, provider);
  return plan !== "shared" || sharedSignedIn ? plan : plansOf(provider, home)[0]?.id ?? "shared";
}
// The directory a plan's login lives in, or null for the shared login.
export const planHome = (plan: PlanId, home = homedir()): string | null => (plan === "shared" ? null : loginDir(home, plan));
// The shared plan's ration applies to Claude chats on the shared plan only.
export const drawsOnRation = (provider: string, plan: PlanId, home = homedir()): boolean => provider === CLAUDE && usablePlan(plan, home) === "shared";
// The selected plan: the one a new chat and a terminal tab start on.
export function readPlan(home = homedir(), provider = CLAUDE): PlanId {
  try { return usablePlan(readFileSync(selectionFile(home, provider), "utf8").trim(), home, provider); } catch { return "shared"; /* unset */ }
}
// The env a chat's process starts with on a plan: that plan's token (Shared: the injected token, or
// none so the CLI uses its own login) and CT_PLAN, which the ration hook and the ration timer read.
export function chatPlanEnv(plan: PlanId, home = homedir()): Record<string, string | undefined> {
  const t = plan === "shared" ? null : planToken(plan, home);
  return t ? { CLAUDE_CODE_OAUTH_TOKEN: t, CT_PLAN: plan } : { CLAUDE_CODE_OAUTH_TOKEN: SHARED_TOKEN, CT_PLAN: "shared" };
}
// A trimmed, valid, unique (ignoring case) plan name, or an error line. exceptId is the plan being renamed.
export function checkName(raw: unknown, home = homedir(), exceptId?: string, provider = CLAUDE): { name: string } | { error: string } {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) return { error: "Name required" };
  if (name.length > NAME_MAX) return { error: "Name too long" };
  const lower = name.toLowerCase();
  if (lower === "shared" || plansOf(provider, home).some((p) => p.id !== exceptId && p.name.toLowerCase() === lower)) return { error: "Name taken" };
  return { name };
}
// Env override for a new Claude process: the selected plan's token and CT_PLAN=<id>, else nothing.
export function planEnv(home = homedir()): Record<string, string> {
  const id = readPlan(home), t = id === "shared" ? null : planToken(id, home);
  return t ? { CLAUDE_CODE_OAUTH_TOKEN: t, CT_PLAN: id } : {};
}
// Make every later child of this process inherit the right token (SDK queries copy process.env).
export function applyPlanEnv(home = homedir()): void {
  const e = planEnv(home);
  if (e.CLAUDE_CODE_OAUTH_TOKEN) { process.env.CLAUDE_CODE_OAUTH_TOKEN = e.CLAUDE_CODE_OAUTH_TOKEN; process.env.CT_PLAN = e.CT_PLAN; return; }
  delete process.env.CT_PLAN;
  if (SHARED_TOKEN) process.env.CLAUDE_CODE_OAUTH_TOKEN = SHARED_TOKEN;
  else delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
}
const periodsOf = (v: unknown): Period[] => (Array.isArray(v) ? v.filter((p: any) => p && typeof p.since === "number" && typeof p.plan === "string") : []);
export function readMirror(dir = GUEST_MIRROR_DIR): Mirror {
  try {
    const d = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"));
    const sessions: Record<string, Period[]> = {};
    if (d.sessions && typeof d.sessions === "object") for (const k of Object.keys(d.sessions)) { const ps = periodsOf(d.sessions[k]); if (ps.length) sessions[k] = ps; }
    return {
      plan: typeof d.plan === "string" ? d.plan : "shared",
      plans: Array.isArray(d.plans) ? d.plans.filter((p: any) => p && typeof p.id === "string" && typeof p.name === "string") : [],
      periods: periodsOf(d.periods),
      sessions,
      retired: Array.isArray(d.retired) ? d.retired.filter((r: any) => r && ID_RE.test(r.id) && typeof r.name === "string" && typeof r.account === "string") : [],
    };
  } catch { return { plan: "shared", plans: [], periods: [], sessions: {}, retired: [] }; }
}
function writeMirror(mirrorDir: string, m: Mirror): void {
  const tmp = join(mirrorDir, ".plan.json.tmp");
  writeFileSync(tmp, JSON.stringify(m) + "\n", { mode: 0o644 });
  renameSync(tmp, join(mirrorDir, "plan.json"));
}
// Writes the mirror for the selected plan: the plan names, and a new period when the plan changed.
// Returns an error line, or null. A null mirror dir (host user not set) is unavailable.
function syncMirror(home: string, mirrorDir: string | null, now: number, retire?: (r: Retired[]) => Retired[]): string | null {
  if (!mirrorDir) return "Plan sync unavailable";
  if (!existsSync(mirrorDir)) {
    if (IN_GUEST) return "Plan sync unavailable";
    try { mkdirSync(mirrorDir, { recursive: true }); } catch (e) { console.error("[plan] mirror dir failed:", (e as Error).message); return "Plan sync unavailable"; }
  }
  const plan = readPlan(home), { periods, sessions, retired } = readMirror(mirrorDir);
  if ((periods[periods.length - 1]?.plan ?? "shared") !== plan) periods.push({ since: now, plan });
  try { writeMirror(mirrorDir, { plan, plans: readPlans(home), periods, sessions, retired: retire ? retire(retired) : retired }); }
  catch (e) { console.error("[plan] mirror write failed:", (e as Error).message); return "Plan sync unavailable"; }
  return null;
}
// Notes the plan a chat's process started on at a time, so its usage is counted on that plan even
// while the person's other chats run on another. Returns an error line, or null.
export function recordSessionPlan(sessionId: string, plan: PlanId, at = Date.now(), mirrorDir: string | null = mirrorDirOf()): string | null {
  if (!mirrorDir || !existsSync(mirrorDir)) return "Plan sync unavailable";
  const m = readMirror(mirrorDir), ps = m.sessions[sessionId] ?? [];
  if (ps.length && ps[ps.length - 1].plan === plan) return null;
  m.sessions[sessionId] = [...ps, { since: at, plan }];
  try { writeMirror(mirrorDir, m); } catch (e) { console.error("[plan] mirror write failed:", (e as Error).message); return "Plan sync unavailable"; }
  return null;
}
// Selects "shared" or a connected plan of a provider. Returns an error line, or null on success.
export function setPlan(plan: PlanId, home = homedir(), mirrorDir: string | null = mirrorDirOf(), now = Date.now(), provider = CLAUDE): string | null {
  if (plan !== "shared" && usablePlan(plan, home, provider) !== plan) return "No token";
  const prev = readSelection(home, provider);
  writeFileSync(selectionFile(home, provider), plan + "\n");
  const err = syncMirror(home, mirrorDir, now);
  if (err) { writeFileSync(selectionFile(home, provider), prev + "\n"); return err; }
  if (provider === CLAUDE) applyPlanEnv(home);
  return null;
}
const readSelection = (home: string, provider = CLAUDE): string => { try { return readFileSync(selectionFile(home, provider), "utf8").trim() || "shared"; } catch { return "shared"; } };
// An unused id: not a listed plan and not in the mirror's history, so a plan id is never reused.
function newId(home: string, mirrorDir: string | null): string {
  const m = mirrorDir ? readMirror(mirrorDir) : null;
  const used = new Set([...readPlans(home).map((p) => p.id), ...(m ? [...m.periods.map((p) => p.plan), ...m.retired.map((r) => r.id)] : [])]);
  for (;;) {
    let id = ""; for (let i = 0; i < 8; i++) id += "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)];
    if (!used.has(id)) return id;
  }
}
// Stores a connected plan: its token and name. Not selected. Returns the new id, or an error line.
export function addPlan(rawName: unknown, token: string, home = homedir(), mirrorDir: string | null = mirrorDirOf(), now = Date.now()): { id: string } | { error: string } {
  const n = checkName(rawName, home);
  if ("error" in n) return n;
  const id = newId(home, mirrorDir);
  mkdirSync(tokenDir(home), { recursive: true, mode: 0o700 });
  const f = tokenFile(home, id);
  writeFileSync(f, token.trim() + "\n", { mode: 0o600 });
  chmodSync(f, 0o600);
  writePlans([...readPlans(home), { id, name: n.name }], home);
  syncMirror(home, mirrorDir, now); // names only; a plan is not in use until selected
  return { id };
}
// Renames a connected plan. Returns an error line, or null.
export function renamePlan(id: string, rawName: unknown, home = homedir(), mirrorDir: string | null = mirrorDirOf(), now = Date.now()): string | null {
  const plans = readPlans(home);
  const info = plans.find((p) => p.id === id);
  if (!info) return "No such plan";
  const n = checkName(rawName, home, id, planProvider(info));
  if ("error" in n) return n.error;
  writePlans(plans.map((p) => (p.id === id ? { ...p, name: n.name } : p)), home);
  syncMirror(home, mirrorDir, now);
  return null;
}
// Disconnects a plan and deletes its token; a selected plan goes back to Shared first. Returns an error line, or null.
// A login plan's account is kept in the mirror's retired list, so signing in again to it reuses the id.
export function removePlan(id: string, home = homedir(), mirrorDir: string | null = mirrorDirOf(), now = Date.now()): string | null {
  const plans = readPlans(home), info = plans.find((p) => p.id === id);
  if (!info) return "No such plan";
  const provider = planProvider(info);
  if (readSelection(home, provider) === id) { const err = setPlan("shared", home, mirrorDir, now, provider); if (err) return err; }
  const account = info.account ?? storedAccount(loginDir(home, id));
  writePlans(plans.filter((p) => p.id !== id), home);
  try { unlinkSync(tokenFile(home, id)); } catch { /* already gone */ }
  try { rmSync(loginDir(home, id), { recursive: true, force: true }); } catch { /* already gone */ }
  syncMirror(home, mirrorDir, now, (r) => (account ? [...r.filter((x) => x.id !== id && !(x.account === account && planProvider(x) === provider)), { id, name: info.name, account, ...(info.provider ? { provider } : {}) }] : r));
  return null;
}
// One real call with the token; non-zero exit means the token does not work.
export async function validateToken(token: string, cwd = homedir()): Promise<boolean> {
  try {
    const p = Bun.spawn(["claude", "-p", "ok", "--model", "haiku", "--no-session-persistence", "--output-format", "json"], {
      cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore",
      env: { ...(process.env as Record<string, string>), CLAUDE_CODE_OAUTH_TOKEN: token },
    });
    const kill = setTimeout(() => p.kill(), 90_000);
    const code = await p.exited; clearTimeout(kill);
    if (code !== 0) { console.error("[plan] token check exited", code, (await new Response(p.stderr).text()).replace(/sk-ant-[A-Za-z0-9_-]+/g, "sk-ant-<redacted>").slice(0, 300)); return false; }
    const out = JSON.parse(await new Response(p.stdout).text());
    return out && out.is_error !== true;
  } catch (e) { console.error("[plan] token check failed:", (e as Error).message); return false; }
}
// #endregion

// #region host side
// The plan id ("shared" or a connected plan's id) the periods say was selected at a time.
export function planAt(periods: Period[], ms: number): PlanId {
  let plan: PlanId = "shared";
  for (const p of periods) { if (p.since <= ms) plan = p.plan; else break; }
  return plan;
}
export function hostMirror(user: string, dir = HOST_PLAN_DIR): Mirror {
  return /^[a-z0-9_-]+$/i.test(user) ? readMirror(join(dir, user)) : { plan: "shared", plans: [], periods: [], sessions: {}, retired: [] };
}
// The plan a record ran on: the plan its chat's process started on when the chat has a note at or
// before that time, else the person's selection then (terminal tabs, and chats from before the notes).
export function planOfRecord(m: Mirror, sessionId: string | null, ms: number): PlanId {
  const ps = sessionId ? m.sessions[sessionId] : undefined;
  return ps && ps[0].since <= ms ? planAt(ps, ms) : planAt(m.periods, ms);
}
// The session id in a transcript path: <id>.jsonl, or <id>/subagents/agent-*.jsonl.
const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
export const sessionOfFile = (file: string): string | null => file.match(UUID_G)?.pop() ?? null;
// A plan id's name in a mirror: a connected plan's, else a disconnected one's, else "Removed plan".
export const mirrorPlanName = (m: Mirror, id: string): string => m.plans.find((p) => p.id === id)?.name ?? m.retired.find((r) => r.id === id)?.name ?? "Removed plan";
export const hostPeriods = (user: string, dir = HOST_PLAN_DIR): Period[] => hostMirror(user, dir).periods;
export const hostPlan = (user: string, dir = HOST_PLAN_DIR, at = Date.now()): PlanId => planAt(hostPeriods(user, dir), at);

const environOf = (pid: number): string[] => {
  try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0"); } catch { return []; /* gone or unreadable */ }
};
// Whether a process's environ marks it as running on a connected plan. CT_PLAN (a chat this server
// started) decides when set: "shared" or a plan id. Without it, GUEST_USER (a guest container, set by
// add-guest.sh): whether its mirror says a non-shared selection when the process started (a terminal
// tab's token is fixed then, not now).
export function ownPlanOfEnviron(environ: string[], dir = HOST_PLAN_DIR, startMs = Date.now()): boolean {
  const ct = environ.find((e) => e.startsWith("CT_PLAN="))?.slice(8);
  if (ct) return ct !== "shared";
  const kv = environ.find((e) => e.startsWith("GUEST_USER="));
  const user = kv ? kv.slice(11) : "";
  return !!user && hostPlan(user, dir, startMs) !== "shared";
}
// When a process started, in ms since the epoch (/proc/<pid>/stat field 22 in clock ticks after boot).
function startMsOf(pid: number): number {
  try {
    const f = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ticks = Number(f.slice(f.lastIndexOf(")") + 2).split(" ")[19]);
    const btime = Number(/^btime (\d+)/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
    return isFinite(ticks) && isFinite(btime) ? (btime + ticks / 100) * 1000 : Date.now();
  } catch { return Date.now(); }
}
export const ownPlanPid = (pid: number, dir = HOST_PLAN_DIR): boolean => ownPlanOfEnviron(environOf(pid), dir, startMsOf(pid));
// #endregion

// #region sign-in
// `claude auth login` (run with CLAUDE_CONFIG_DIR=$HOME/plans/<id>) prints a sign-in link, waits for
// the pasted code and writes .credentials.json there. It needs a terminal, so it runs in a pty (Bun.Terminal).
export const signinMode = (): "flow" | "token" => (typeof (Bun as any).Terminal === "function" ? "flow" : "token");
const SIGNIN_MS = 10 * 60_000;
const ANSI = /\x1b\[[0-9;?>]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[78]/g;
export const stripAnsi = (s: string): string => s.replace(ANSI, "");
export function extractUrl(raw: string): string | null {
  const osc = /\x1b\]8;[^;\x07]*;(https:\/\/[^\x07\x1b\s]+)/.exec(raw);
  if (osc) return osc[1];
  return /https:\/\/claude\.ai\/oauth\/authorize\S+/.exec(stripAnsi(raw))?.[0] ?? null;
}
// A token counts only once the character after it has been printed, so a half-printed one never matches.
export const extractToken = (raw: string): string | null => /sk-ant-[A-Za-z0-9_-]{20,}(?=[^A-Za-z0-9_-])/.exec(stripAnsi(raw))?.[0] ?? null;
// The sign-in screen's refusal of a pasted code.
export const codeRefused = (raw: string): boolean => /OAuth\s*error|Press\s*Enter\s*to\s*retry/i.test(stripAnsi(raw));
// The first free default name for a newly connected plan: "Plan", "Plan 2", ...
export function defaultName(home = homedir(), provider = CLAUDE): string {
  const taken = new Set(plansOf(provider, home).map((p) => p.name.toLowerCase()));
  for (let i = 1; ; i++) { const n = i === 1 ? "Plan" : `Plan ${i}`; if (!taken.has(n.toLowerCase())) return n; }
}

type Signin = { id: string; dir: string; target?: string; keep?: boolean; proc: any; out: string; wake: (() => void) | null; timer: ReturnType<typeof setTimeout> };
let signin: Signin | null = null;

// Kill the running sign-in (Claude or a provider's) and forget it. Safe to call with none running.
export function cancelSignin(): void {
  cancelProviderSignin();
  const s = signin; signin = null;
  if (!s) return;
  clearTimeout(s.timer);
  if (!s.keep) try { rmSync(s.dir, { recursive: true, force: true }); } catch { /* none */ }
  try { s.proc.kill(); } catch { /* exited */ }
  try { s.proc.terminal?.close?.(); } catch { /* closed */ }
}
// Wait until check() yields a value, the child exits, or ms pass.
async function until<T>(s: Signin, check: () => T | null, ms: number): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    const v = check();
    if (v) return v;
    if (signin !== s || Date.now() >= end) return null;
    await new Promise<void>((r) => { s.wake = r; setTimeout(r, 250); });
  }
}
// Starts a sign-in, replacing any running one, and returns the link to open, or null.
// `target`: the plan "Sign in again" was pressed on (placeLogin).
export async function startSignin(cmd: string[] = ["claude", "auth", "login"], cwd = homedir(), home = homedir(), mirrorDir: string | null = mirrorDirOf(), target?: string): Promise<string | null> {
  cancelSignin();
  const id = newId(home, mirrorDir), dir = loginDir(home, id);
  const env = { ...(process.env as Record<string, string>), TERM: "xterm-256color", CLAUDE_CONFIG_DIR: dir };
  delete env.CLAUDE_CODE_OAUTH_TOKEN; delete env.CT_PLAN;
  let s!: Signin;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o770 });
    const proc = Bun.spawn(cmd, {
      cwd, env,
      terminal: { cols: 500, rows: 50, data(_t: unknown, d: Uint8Array) { if (signin === s) { s.out = (s.out + new TextDecoder().decode(d)).slice(-64_000); s.wake?.(); } } },
    } as any);
    s = { id, dir, target, proc, out: "", wake: null, timer: setTimeout(cancelSignin, SIGNIN_MS) };
  } catch (e) { console.error("[plan] sign-in start failed:", (e as Error).message); try { rmSync(dir, { recursive: true, force: true }); } catch { /* none */ } return null; }
  signin = s;
  void s.proc.exited.then(() => { if (signin === s) { s.wake?.(); } });
  const url = await until(s, () => extractUrl(s.out), 30_000);
  if (!url) cancelSignin();
  return url;
}
// Feeds the pasted code to the running sign-in, waits for the token or a refusal, checks the token
// and files it (placeLogin). Returns the plan's id, or an error line.
export async function finishSignin(code: string, home = homedir(), mirrorDir: string | null = mirrorDirOf()): Promise<Outcome> {
  const s = signin;
  if (!s) return { error: "Sign-in expired. Log in again" };
  if (!/^[A-Za-z0-9_#.~-]{8,300}$/.test(code.trim())) return { error: "Code not accepted" };
  const from = s.out.length;
  // Enter goes in its own write, after the screen has echoed the code: a long code written together
  // with Enter is taken as one paste and the Enter is not a submit.
  try {
    s.proc.terminal.write(code.trim());
    await until(s, () => (s.out.length > from ? true : null), 5_000);
    s.proc.terminal.write("\r");
  } catch { cancelSignin(); return { error: "Sign-in failed" }; }
  const got = await until(s, () => (loginAccessToken(s.dir) ? "ok" : codeRefused(s.out.slice(from)) ? "refused" : null), 60_000);
  const screen = stripAnsi(s.out.slice(from)).replace(/sk-ant-[A-Za-z0-9_-]+/g, "sk-ant-<redacted>").replace(/\s+/g, " ").slice(-600);
  if (got === "ok") { await Promise.race([s.proc.exited, new Promise((r) => setTimeout(r, 5_000))]); s.keep = true; }
  const { id } = s;
  cancelSignin();
  if (got === "refused") return { error: "Code not accepted. Log in again" };
  if (!got) { console.error("[plan] sign-in: no credentials written within 60 s. Screen:", screen); return { error: "Sign-in failed" }; }
  return placeLogin(id, await accountOf(loginDir(home, id)), home, mirrorDir, CLAUDE, s.target);
}
// How a sign-in ended: the plan it was filed as (`renewed`: a plan the person already had, not a new
// one), or an error line.
type Outcome = { id: string; renewed?: true } | { error: string };
// The account a connected plan is for, signed in or not: the record's, else what its login dir still
// says (.claude.json outlives a logout), else, for a live login, the CLI's status call.
async function planAccount(p: PlanInfo, home: string): Promise<string | null> {
  const dir = loginDir(home, p.id);
  return p.account ?? storedAccount(dir) ?? (planProvider(p) === CLAUDE && isLoginPlan(p.id, home) ? await accountOf(dir) : null);
}
// Files a fresh sign-in (its config dir under `id`) by account, so usage stays on one plan id per account:
// an account that has a plan now, logged out or not, gets the new credentials in that plan's dir
// (running chats on it move to the new token before their next turn); an account connected before gets
// its old id and name back; any other account becomes a new plan under a default name.
// `target` (a "Sign in again") takes the login itself unless both accounts are known and differ.
export async function placeLogin(id: string, account: string | null, home = homedir(), mirrorDir: string | null = mirrorDirOf(), provider = CLAUDE, target?: string): Promise<Outcome> {
  const fresh = loginDir(home, id), plans = readPlans(home);
  const own = provider === CLAUDE ? {} : { provider };
  const drop = () => { try { rmSync(fresh, { recursive: true, force: true }); } catch { /* none */ } };
  const mine = plans.filter((p) => planProvider(p) === provider);
  let match = mine.find((p) => p.id === target);
  if (match && account) {
    const had = await planAccount(match, home);
    if (had && had !== account) match = undefined;
  }
  if (!match && account) {
    for (const p of mine) {
      if ((await planAccount(p, home)) === account) { match = p; break; }
    }
  }
  if (match) {
    const old = loginDir(home, match.id), aside = `${old}.old`;
    try {
      // A logged-out or setup-token plan may have no dir: then there is nothing to move aside.
      if (existsSync(old)) renameSync(old, aside);
      renameSync(fresh, old);
      rmSync(aside, { recursive: true, force: true });
    } catch (e) { console.error("[plan] credential swap failed:", match.id, (e as Error).message); drop(); return { error: "Sign-in failed" }; }
    const renewed = match.id;
    if (account) writePlans(plans.map((q) => (q.id === renewed ? { ...q, account } : q)), home);
    syncMirror(home, mirrorDir, Date.now());
    console.error("[plan] sign-in renewed plan", renewed);
    return { id: renewed, renewed: true };
  }
  if (account) {
    const back = mirrorDir ? readMirror(mirrorDir).retired.find((r) => r.account === account && planProvider(r) === provider) : undefined;
    if (back && !plans.some((p) => p.id === back.id) && !existsSync(loginDir(home, back.id))) {
      const named = checkName(back.name, home, undefined, provider), n = "error" in named ? checkName(defaultName(home, provider), home, undefined, provider) : named;
      if ("error" in n) { drop(); return n; }
      try { renameSync(fresh, loginDir(home, back.id)); } catch (e) { console.error("[plan] reconnect move failed:", back.id, (e as Error).message); drop(); return { error: "Sign-in failed" }; }
      writePlans([...plans, { id: back.id, name: n.name, account, ...own }], home);
      syncMirror(home, mirrorDir, Date.now(), (r) => r.filter((x) => x.id !== back.id));
      console.error("[plan] sign-in reconnected plan", back.id);
      return { id: back.id, renewed: true };
    }
  }
  const n = checkName(defaultName(home, provider), home, undefined, provider);
  if ("error" in n) { drop(); return n; }
  writePlans([...plans, account ? { id, name: n.name, account, ...own } : { id, name: n.name, ...own }], home);
  syncMirror(home, mirrorDir, Date.now()); // names only; a plan is not in use until selected
  return { id };
}
// #endregion

// #region provider sign-in
// The same steps for a model provider's plan. The provider (plugins.ts ProviderPlans.signin) does the
// sign-in into the home made here; the record is filed like a Claude one.
type Pending = { provider: string; id: string; dir: string; target?: string; flow: ProviderSignin; timer: ReturnType<typeof setTimeout> };
let pending: Pending | null = null;
let polled: Outcome | null = null; // how the last polled sign-in ended
const EXPIRED = "Sign-in expired. Log in again";
export const pendingProviderSignin = (): string | null => pending?.provider ?? null;
export function cancelProviderSignin(): void {
  const s = pending; pending = null;
  if (!s) return;
  clearTimeout(s.timer);
  try { s.flow.cancel(); } catch (e) { console.error("[plan] provider sign-in cancel failed:", (e as Error).message); }
  try { rmSync(s.dir, { recursive: true, force: true }); } catch { /* none */ }
}
// `wait`: nothing to paste back; providerSigninState() says when it is done.
export async function startProviderSignin(provider: string, flow: ProviderSignin, home = homedir(), mirrorDir: string | null = mirrorDirOf(), pollMs = 2000, timeoutMs = SIGNIN_MS, target?: string): Promise<{ url: string; userCode?: string; wait?: boolean } | { error: string }> {
  cancelSignin();
  polled = null;
  const id = newId(home, mirrorDir), dir = loginDir(home, id);
  const expire = () => { if (flow.status) polled = { error: EXPIRED }; cancelProviderSignin(); };
  const s: Pending = { provider, id, dir, target, flow, timer: setTimeout(expire, timeoutMs) };
  pending = s;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o770 });
    const r = await flow.start(dir);
    if (pending !== s) return { error: "Sign-in failed" };
    if ("error" in r) { cancelProviderSignin(); return r; }
    if (flow.status) void pollSignin(s, flow.status, home, mirrorDir, pollMs);
    return flow.status ? { ...r, wait: true } : r;
  } catch (e) {
    console.error(`[plan] ${provider} sign-in start failed:`, (e as Error).message);
    if (pending === s) cancelProviderSignin();
    return { error: "Sign-in failed" };
  }
}
async function pollSignin(s: Pending, status: NonNullable<ProviderSignin["status"]>, home: string, mirrorDir: string | null, pollMs: number): Promise<void> {
  for (;;) {
    await Bun.sleep(pollMs);
    if (pending !== s) return;
    let r: Awaited<ReturnType<typeof status>>;
    try { r = await status(); }
    catch (e) { console.error(`[plan] ${s.provider} sign-in status failed:`, (e as Error).message); r = { error: "Sign-in failed" }; }
    if (pending !== s) return;
    if ("pending" in r) continue;
    if ("error" in r) { polled = r; cancelProviderSignin(); return; }
    polled = await fileSignin(s, r.account ?? null, home, mirrorDir);
    return;
  }
}
export function providerSigninState(): { pending: true } | Outcome {
  return polled ?? (pending?.flow.status ? { pending: true } : { error: EXPIRED });
}
function fileSignin(s: Pending, account: string | null, home: string, mirrorDir: string | null): Promise<Outcome> {
  pending = null;
  clearTimeout(s.timer);
  return placeLogin(s.id, account, home, mirrorDir, s.provider, s.target);
}
export async function finishProviderSignin(code: string, home = homedir(), mirrorDir: string | null = mirrorDirOf()): Promise<Outcome> {
  const s = pending;
  if (!s?.flow.finish) return { error: EXPIRED };
  let r: SigninResult;
  try { r = await s.flow.finish(code.trim()); }
  catch (e) { console.error(`[plan] ${s.provider} sign-in failed:`, (e as Error).message); r = { error: "Sign-in failed" }; }
  if (pending !== s) return { error: EXPIRED };
  if ("error" in r) { cancelProviderSignin(); return r; }
  return fileSignin(s, r.account ?? null, home, mirrorDir);
}
// #endregion
