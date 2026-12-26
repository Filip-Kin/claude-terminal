// The entry of both kinds of shared plan proxy container (shared-proxy-host.ts runArgs): with
// CT_SHARED_PROXY_USER it is that guest's filter, without it the sender. Every file in providers/ is one
// provider's proxy half (plugins.ts ProxySide), copied there when the image is built.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { ProxySide } from "./plugins.ts";
import { startSharedProxy } from "./shared-proxy.ts";
import { startSender } from "./shared-proxy-send.ts";

const providers = new Map<string, ProxySide>();
for (const id of readdirSync(join(import.meta.dir, "providers")).sort()) {
  providers.set(id, ((await import(join(import.meta.dir, "providers", id, "shared-proxy.ts"))) as { default: ProxySide }).default);
}
const user = process.env.CT_SHARED_PROXY_USER, data = process.env.CT_SHARED_PROXY_DIR || "/data";
const number = (name: string): number => { const n = Number(process.env[name]); if (!(n >= 0) || process.env[name] === undefined) throw new Error(`${name} not set`); return n; };
if (user) {
  startSharedProxy({
    user, providers, socket: join(data, "guest", "api.sock"), sendSocket: join(data, "send", "send.sock"),
    controlDir: join(data, "control"), factsDir: join(data, "facts"), guestPoints: number("CT_GUEST_POINTS"), fiveHourStop: number("CT_FIVE_HOUR_STOP"),
  });
} else {
  // a test run of the image against a fake upstream; the host never sets it
  const upstream = process.env.CT_SHARED_PROXY_UPSTREAM;
  if (upstream) console.log(`[shared-send] TEST upstream: ${upstream}`);
  startSender({ providers: upstream ? new Map([...providers].map(([id, s]) => [id, { ...s, upstream }])) : providers, tokenDir: join(data, "token"), factsDir: join(data, "facts"), socketsDir: join(data, "send") });
}
process.on("SIGTERM", () => process.exit(0));
