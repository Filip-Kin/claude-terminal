// GitHub webhook -> phone push: a pull request that somebody else opened on one of the owner's repos.
// The path is public, so the HMAC signature over the raw body is the only guard.
import { createHmac, timingSafeEqual } from "node:crypto";

export const MAX_HOOK_BYTES = 5_000_000; // well above a pull_request payload

export function signatureOk(secret: string, raw: Uint8Array, header: string | null): boolean {
  const want = Buffer.from("sha256=" + createHmac("sha256", secret).update(raw).digest("hex"));
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}

type PullEvent = {
  action?: string;
  pull_request?: { number: number; title: string; html_url: string; user: { login: string; type?: string } };
  repository?: { name: string; full_name: string; owner: { login: string } };
};
export type PullPush = { title: string; body: string; url: string; tag: string };

/** The push for an event, or null when it is not a pull request a person other than the repo's owner opened. */
export function pullPush(event: string | null, p: PullEvent): PullPush | null {
  const pr = p.pull_request, repo = p.repository;
  if (event !== "pull_request" || !pr || !repo || (p.action !== "opened" && p.action !== "reopened")) return null;
  if (pr.user.type === "Bot" || pr.user.login === repo.owner.login) return null;
  return { title: `Pull request: ${repo.name}`, body: `#${pr.number} ${pr.title} (${pr.user.login})`, url: pr.html_url, tag: `pr-${repo.full_name}-${pr.number}` };
}
