import { test, expect, afterAll } from "bun:test";
import { writeFileSync, chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loginExpiresAt, loginExpiresSoon, renewLogin } from "./login-renew.ts";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

// Tests log to a scratch file, never the production renew log.
process.env.CT_RENEW_LOG = join(tmp.dir(".tmp-log-", import.meta.dir), "renew.log");
const mk = (expiresAt: number | null) => {
  const dir = tmp.dir(".tmp-renew-", import.meta.dir);
  if (expiresAt !== null) writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { expiresAt } }));
  return dir;
};

test("an expired or near-expiry login is due for renewal; a fresh one and a missing one are not", () => {
  const now = 1_800_000_000_000;
  expect(loginExpiresSoon(mk(now - 1000), now)).toBe(true);           // the 2026-11-28 case: already expired
  expect(loginExpiresSoon(mk(now + 20 * 60_000), now)).toBe(true);    // inside the 1 h margin
  expect(loginExpiresSoon(mk(now + 5 * 3600_000), now)).toBe(false);
  expect(loginExpiresSoon(mk(null), now)).toBe(false);
});

test("renewLogin reports success only when the CLI moved the expiry forward", async () => {
  const dir = mk(1000);
  const stub = join(dir, "stub.sh");
  writeFileSync(stub, `#!/bin/sh\necho '{"claudeAiOauth":{"expiresAt":999999}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"\n`);
  chmodSync(stub, 0o755);
  expect(await renewLogin(dir, [stub])).toBe(true);
  expect(loginExpiresAt(dir)).toBe(999999);
  expect(await renewLogin(dir, ["true"])).toBe(false); // expiry unchanged and long past
  const fresh = mk(Date.now() + 5 * 3600_000);
  expect(await renewLogin(fresh, ["true"])).toBe(true); // nothing to renew: still good for hours
}, 20_000); // an expired token that stays expired waits the 6 s refresh window before it reports failure

// #region renewal log and late write
test("a refresh written just after the CLI exits still counts, and the attempt is logged without tokens", async () => {
  process.env.CT_RENEW_LOG = join(tmp.dir(".tmp-log-", import.meta.dir), "renew.log");
  const dir = tmp.dir(".tmp-renew-", import.meta.dir);
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "old", expiresAt: Date.now() - 1000 } }));
  const stub = join(dir, "late.sh");
  // the file is written by a detached child 1 s after the CLI has exited (the 18:02:05 / 18:02:06 shape)
  writeFileSync(stub, `#!/bin/sh\n(sleep 1; echo '{"claudeAiOauth":{"accessToken":"new","expiresAt":'$(( $(date +%s) * 1000 + 28800000 ))'}}' > "$CLAUDE_CONFIG_DIR/.credentials.json") >/dev/null 2>&1 &\necho "ok sk-ant-oat01-SECRETSECRET"\n`);
  chmodSync(stub, 0o755);
  expect(await renewLogin(dir, [stub])).toBe(true);
  const log = readFileSync(process.env.CT_RENEW_LOG, "utf8");
  expect(log).toContain('"ok":true');
  expect(log).not.toContain("SECRETSECRET");
});

test("a failed renewal logs the CLI's exit code and output", async () => {
  process.env.CT_RENEW_LOG = join(tmp.dir(".tmp-log-", import.meta.dir), "renew.log");
  const dir = tmp.dir(".tmp-renew-", import.meta.dir);
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "old", expiresAt: Date.now() + 40 * 60_000 } }));
  const stub = join(dir, "bad.sh");
  writeFileSync(stub, `#!/bin/sh\necho "invalid_grant: refresh token not found" >&2\nexit 1\n`);
  chmodSync(stub, 0o755);
  expect(await renewLogin(dir, [stub])).toBe(false);
  const rec = JSON.parse(readFileSync(process.env.CT_RENEW_LOG, "utf8").trim().split("\n").pop()!);
  expect(rec).toMatchObject({ ok: false, code: 1 });
  expect(rec.stderr).toContain("invalid_grant");
});
// #endregion
