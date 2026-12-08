// #region login renewal for long-lived usage control queries and per-chat plan tokens
// A usage control query is one long-running CLI process. It loads its access token at start and
// never re-reads it, so once the token expires every usage call answers rate_limits_available:false
// (no error) for good (2026-11-28 12:24: the shared limits panel froze for 22 h). `claude auth
// status` on the config dir renews the token on disk, but only from the moment the token expires
// (2026-12-02: setting expiresAt into the past does not make it refresh early; the journal shows
// "left an expiring token" every 5 minutes in the last hour of each 8 h token). The CLI writes the
// renewed file a moment after it exits, so a check made right at exit reads the old expiry.
// Every attempt is logged in full (exit code, CLI output, expiry before and after) to RENEW_LOG.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const RENEW_MARGIN_MS = 60 * 60_000;
export const RENEW_LOG = "/var/lib/claude-terminal/login-renew.log";
const REFRESH_WAIT_MS = 6_000;

const credsPath = (dir: string) => join(dir, ".credentials.json");

// ms epoch the login's access token expires, or null when there is no readable full login.
export function loginExpiresAt(dir: string): number | null {
  try {
    const v = JSON.parse(readFileSync(credsPath(dir), "utf8"))?.claudeAiOauth?.expiresAt;
    return typeof v === "number" ? v : null;
  } catch { return null; }
}

// The box login's config dir. The CLI keeps its .claude.json at $HOME/.claude.json for this dir, so a
// process that uses it must not get CLAUDE_CONFIG_DIR set (that would make it read dir/.claude.json).
export const boxLoginDir = (home = homedir()): string => join(home, ".claude");

// The login the shared usage query runs on: the usage dir while it holds an access token, else the box login.
export function effectiveUsageDir(usageDir: string, home = homedir()): string {
  try {
    const t = JSON.parse(readFileSync(credsPath(usageDir), "utf8"))?.claudeAiOauth?.accessToken;
    if (typeof t === "string" && t) return usageDir;
  } catch { /* none */ }
  return boxLoginDir(home);
}

export const loginExpiresSoon = (dir: string, now = Date.now(), margin = RENEW_MARGIN_MS): boolean => {
  const at = loginExpiresAt(dir);
  return at !== null && at - now < margin;
};

/** Output of the CLI with anything token-shaped removed, short enough for one log line. */
export const scrub = (s: string): string =>
  s.replace(/sk-ant-[A-Za-z0-9_-]+/g, "sk-ant-<x>").replace(/[A-Za-z0-9_-]{40,}/g, "<x>").replace(/\s+/g, " ").trim().slice(0, 400);

/** One JSON line per renewal attempt, kept outside the journal so the history survives its rotation. */
export function logRenew(rec: Record<string, unknown>, file = process.env.CT_RENEW_LOG || RENEW_LOG): void {
  const line = JSON.stringify({ at: new Date().toISOString(), ...rec });
  console.error("[renew]", line);
  try { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, line + "\n"); } catch { /* the journal line above still has it */ }
}

const min = (ms: number | null) => (ms === null ? null : Math.round(ms / 60_000));

// Renews the token on disk through the CLI. Resolves true when the expiry moved forward.
export async function renewLogin(dir: string, cmd: string[] = ["claude", "auth", "status"], why = "due"): Promise<boolean> {
  const t0 = Date.now();
  const before = loginExpiresAt(dir);
  let code: number | null = null, out = "", err = "";
  try {
    const p = Bun.spawn(cmd, { env: { ...process.env, CLAUDE_CONFIG_DIR: dir === boxLoginDir() ? undefined : dir, CLAUDE_CODE_OAUTH_TOKEN: undefined }, stdout: "pipe", stderr: "pipe" });
    const kill = setTimeout(() => p.kill(), 30_000);
    [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    code = await p.exited; clearTimeout(kill);
    // An expired token is being refreshed: wait for the file to change (journal 2026-12-02 18:02:05 vs file 18:02:06).
    for (let w = 0; w < REFRESH_WAIT_MS && before !== null && before <= t0 && loginExpiresAt(dir) === before; w += 250) await new Promise((r) => setTimeout(r, 250));
  } catch (e) {
    logRenew({ dir, why, ok: false, stage: "spawn", error: scrub(String((e as Error)?.message ?? e)), beforeMin: min(before === null ? null : before - t0) });
    return false;
  }
  const after = loginExpiresAt(dir);
  // ok: the expiry moved forward, or the token was already good for longer than the margin.
  const ok = after !== null && (before === null || after > before || after - Date.now() > RENEW_MARGIN_MS);
  logRenew({
    dir, why, ok, code, ms: Date.now() - t0,
    beforeMin: min(before === null ? null : before - t0), afterMin: min(after === null ? null : after - Date.now()),
    stdout: scrub(out), stderr: scrub(err),
  });
  return ok;
}
// #endregion
