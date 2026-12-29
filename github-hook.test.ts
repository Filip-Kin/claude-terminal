import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { pullPush, signatureOk } from "./github-hook.ts";

const event = (login = "friend", action = "opened", type = "User") => ({
  action,
  pull_request: { number: 13, title: "Fix it", html_url: "https://github.com/me/app/pull/13", user: { login, type } },
  repository: { name: "app", full_name: "me/app", owner: { login: "me" } },
});
test("only a body signed with the secret passes", () => {
  const raw = Buffer.from('{"a":1}');
  const sig = "sha256=" + createHmac("sha256", "s").update(raw).digest("hex");
  expect(signatureOk("s", raw, sig)).toBe(true);
  for (const [secret, body, header] of [["x", raw, sig], ["s", Buffer.from("{}"), sig], ["s", raw, null], ["s", raw, "sha256="]] as const)
    expect(signatureOk(secret, body, header)).toBe(false);
});
test("a pull request from somebody else pushes; the owner's, a bot's and other events do not", () => {
  expect(pullPush("pull_request", event())).toEqual({ title: "Pull request: app", body: "#13 Fix it (friend)", url: "https://github.com/me/app/pull/13", tag: "pr-me/app-13" });
  expect(pullPush("pull_request", event("me"))).toBeNull();
  expect(pullPush("pull_request", event("dependabot[bot]", "opened", "Bot"))).toBeNull();
  expect(pullPush("pull_request", event("friend", "synchronize"))).toBeNull();
  expect(pullPush("ping", {})).toBeNull();
});
