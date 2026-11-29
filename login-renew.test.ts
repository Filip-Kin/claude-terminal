import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { loginExpiresAt, loginExpiresSoon, renewLogin } from "./login-renew.ts";

const mk = (expiresAt: number | null) => {
  const dir = mkdtempSync(join(import.meta.dir, ".tmp-renew-"));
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
});
