// How a guest proves who it is to the shared plan proxy: its secret never travels. Each request is
// signed over method, path, body, time and a once-only number, so a captured one buys nothing else.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PROXY_NAME = "ct-shared-proxy"; // the certificate's name and the only Host accepted
export const MAX_SKEW_MS = 60_000; // guest and proxy run on one box, so one clock

export type Signed = { "x-ct-guest": string; "x-ct-time": string; "x-ct-nonce": string; "x-ct-signature": string };
type What = { method: string; path: string; body: Uint8Array }; // path: with the query

const mac = (secret: string, what: What, time: string, nonce: string): string =>
  createHmac("sha256", secret).update([what.method, what.path, time, nonce, createHash("sha256").update(what.body).digest("hex")].join("\n")).digest("hex");

export function sign(user: string, secret: string, what: What, now = Date.now()): Signed {
  const time = String(now), nonce = randomBytes(16).toString("hex");
  return { "x-ct-guest": user, "x-ct-time": time, "x-ct-nonce": nonce, "x-ct-signature": mac(secret, what, time, nonce) };
}

export function signatureMatches(given: string, secret: string, what: What, time: string, nonce: string): boolean {
  const want = Buffer.from(mac(secret, what, time, nonce)), got = Buffer.from(given);
  return want.length === got.length && timingSafeEqual(want, got);
}
