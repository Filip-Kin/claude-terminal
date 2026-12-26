// The entry of the shared plan proxy's container. Every file in providers/ is one provider's proxy
// half (plugins.ts ProxySide), copied there by shared-proxy-host.ts when it builds the image.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProxySide } from "./plugins.ts";
import { sharedProxyDir } from "./providers.ts";
import { startSharedProxy } from "./shared-proxy.ts";

const providers = new Map<string, ProxySide>();
for (const id of readdirSync(join(import.meta.dir, "providers")).sort()) {
  const side = ((await import(join(import.meta.dir, "providers", id, "shared-proxy.ts"))) as { default: ProxySide }).default;
  // a test run of the image against a fake upstream; the host never sets it
  const upstream = process.env.CT_SHARED_PROXY_UPSTREAM;
  if (upstream) console.log(`[shared-proxy] TEST upstream for ${id}: ${upstream}`);
  providers.set(id, upstream ? { ...side, upstream } : side);
}
const tls = (name: string) => readFileSync(join(sharedProxyDir(), "tls", name), "utf8");
startSharedProxy({ providers, host: "0.0.0.0", port: Number(process.env.CT_SHARED_PROXY_PORT) || 7810, tls: { key: tls("key.pem"), cert: tls("cert.pem") } });
process.on("SIGTERM", () => process.exit(0));
