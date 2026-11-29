// #region login renewal for long-lived usage control queries
// A usage control query is one long-running CLI process. It loads its access token at start and
// never re-reads it, so once the token expires every usage call answers rate_limits_available:false
// (no error) for good (2026-11-28 12:24: the shared limits panel froze for 22 h). `claude auth
// status` on the config dir renews the token on disk (seen 2026-11-29 10:44); the caller then
// restarts its control query so the new process loads the renewed token.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const RENEW_MARGIN_MS = 60 * 60_000;

// ms epoch the login's access token expires, or null when there is no readable full login.
export function loginExpiresAt(dir: string): number | null {
  try {
    const v = JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8"))?.claudeAiOauth?.expiresAt;
    return typeof v === "number" ? v : null;
  } catch { return null; }
}

export const loginExpiresSoon = (dir: string, now = Date.now(), margin = RENEW_MARGIN_MS): boolean => {
  const at = loginExpiresAt(dir);
  return at !== null && at - now < margin;
};

// Renews the token on disk through the CLI. Resolves true when the expiry moved forward.
export async function renewLogin(dir: string, cmd: string[] = ["claude", "auth", "status"]): Promise<boolean> {
  const before = loginExpiresAt(dir);
  try {
    const p = Bun.spawn(cmd, { env: { ...process.env, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: undefined }, stdout: "ignore", stderr: "pipe" });
    const t = setTimeout(() => p.kill(), 30_000);
    await p.exited; clearTimeout(t);
  } catch (e) {
    console.error("[usage] login renew failed:", dir, e);
    return false;
  }
  const after = loginExpiresAt(dir);
  // ok: the expiry moved forward, or the token was already good for longer than the margin.
  const ok = after !== null && (before === null || after > before || after - Date.now() > RENEW_MARGIN_MS);
  if (!ok) console.error("[usage] login renew left an expiring token:", dir);
  return ok;
}
// #endregion
