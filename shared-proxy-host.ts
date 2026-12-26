// The owner's side of the shared plan proxy: makes its folders and certificate, keeps the current
// access token of every shared login in them (the login itself stays with the plug-in's host half),
// builds its image, and starts, checks and replaces its container.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import https from "node:https";
import { basename, dirname, join } from "node:path";
import type { SharedProxy } from "./plugins.ts";
import { sharedProxyDir } from "./providers.ts";
import { RATION_DIR } from "./ration.ts";
import { PROXY_NAME } from "./shared-proxy-sign.ts";

export type HostConfig = {
  name?: string; // container and image name
  bridge?: string; // the docker network guests are on
  baseImage?: string; // bun, without a shell
};
export type HostProvider = { id: string; proxy: SharedProxy };
export type Docker = (args: string[]) => Promise<{ code: number; out: string; err: string }>;
export const SHARED_PROXY_PORT = 7810; // inside the container only: nothing is published on the host
const BASE_IMAGE = "oven/bun:1-distroless";
const PUBLISH_MS = 60_000, CHECK_MS = 30_000, CERT_DAYS = 3650;
// the whole image beside the providers: shared-proxy-main.ts and what it imports
export const IMAGE_FILES = ["shared-proxy-main.ts", "shared-proxy.ts", "shared-proxy-sign.ts", "shared-proxy-schema.ts", "provider-track.ts", "providers.ts", "ration.ts", "model-weights.ts"];

export const docker: Docker = async (args) => {
  const p = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out.trim(), err: err.trim() };
};
const must = async (d: Docker, args: string[]): Promise<string> => {
  const r = await d(args);
  if (r.code !== 0) throw new Error(`docker ${args[0]} ${args[1] ?? ""}: ${r.err.split("\n").at(-1)}`);
  return r.out;
};
// replaced by rename, so a reader never sees half a file
const put = (file: string, text: string, mode: number): void => {
  writeFileSync(`${file}.tmp`, text, { mode });
  chmodSync(`${file}.tmp`, mode);
  renameSync(`${file}.tmp`, file);
};

// #region folders, certificate, tokens
export async function prepareDir(dir = sharedProxyDir()): Promise<void> {
  for (const [sub, mode] of [["", 0o755], ["secrets", 0o700], ["control", 0o755], ["token", 0o700], ["tls", 0o700], ["public", 0o755], ["usage", 0o755]] as const) {
    mkdirSync(join(dir, sub), { recursive: true });
    chmodSync(join(dir, sub), mode);
  }
  const key = join(dir, "tls", "key.pem"), cert = join(dir, "tls", "cert.pem");
  if (!existsSync(key) || !existsSync(cert)) {
    const p = Bun.spawn(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", String(CERT_DAYS), "-subj", `/CN=${PROXY_NAME}`, "-addext", `subjectAltName=DNS:${PROXY_NAME}`, "-keyout", key, "-out", cert], { stdout: "ignore", stderr: "pipe" });
    const err = await new Response(p.stderr).text();
    if ((await p.exited) !== 0) throw new Error(`certificate not made: ${err.trim().split("\n").at(-1)}`);
    chmodSync(key, 0o600);
  }
  put(join(dir, "public", "cert.pem"), readFileSync(cert, "utf8"), 0o644);
}

// The current access token of each shared login, for the container to read. A login that gives none
// keeps its last file until that token ends.
export async function publishTokens(providers: HostProvider[], dir = sharedProxyDir(), log = console.error): Promise<void> {
  for (const p of providers) {
    try {
      const c = await p.proxy.credential();
      put(join(dir, "token", `${p.id}.json`), JSON.stringify({ authorization: c.authorization, expiresAt: c.expiresAt, facts: c.facts }), 0o600);
    } catch (e) { log(`[shared-proxy] no token for ${p.id}:`, (e as Error).message); }
  }
}
// #endregion

// #region image and container
// The build folder: only the proxy's own files and each provider's proxy half.
export function buildContext(providers: HostProvider[], out: string, baseImage = BASE_IMAGE, repo = import.meta.dir): string {
  rmSync(out, { recursive: true, force: true });
  const files: [string, string][] = IMAGE_FILES.map((f) => [join(repo, f), f]);
  for (const p of providers) {
    const from = dirname(p.proxy.module);
    for (const f of [basename(p.proxy.module), ...(p.proxy.files ?? [])]) {
      // the plug-in keeps its place beside the core, so its imports of it still resolve
      files.push([join(from, f), join("plugins", p.id, f)]);
    }
  }
  const hash = createHash("sha256");
  for (const [from, to] of files) {
    mkdirSync(dirname(join(out, to)), { recursive: true });
    copyFileSync(from, join(out, to));
    hash.update(to).update(readFileSync(from));
  }
  for (const p of providers) {
    const link = join("providers", p.id, "shared-proxy.ts"), line = `export { default } from "../../plugins/${p.id}/${basename(p.proxy.module)}";\n`;
    mkdirSync(dirname(join(out, link)), { recursive: true });
    writeFileSync(join(out, link), line);
    hash.update(link).update(line);
  }
  const dockerfile = `FROM ${baseImage}
WORKDIR /app
COPY --chmod=0555 . /app/
ENV CT_SHARED_PROXY_DIR=/data CT_RATION_DIR=/ration NODE_ENV=production
USER 65532:65532
ENTRYPOINT ["bun", "--no-install", "/app/shared-proxy-main.ts"]
`;
  writeFileSync(join(out, "Dockerfile"), dockerfile);
  return hash.update(dockerfile).digest("hex").slice(0, 16);
}

export type RunSpec = { name: string; image: string; network: string; uid: number; gid: number; dir: string; rationDir: string; env?: Record<string, string> };
// Everything the container gets. No login, no docker socket, nothing of the host but these folders.
export function runArgs(s: RunSpec): string[] {
  const ro = (from: string, to: string) => ["--mount", `type=bind,source=${from},target=${to},readonly`];
  return [
    "run", "-d", "--name", s.name, "--restart", "unless-stopped", "--label", `ct.image=${s.image}`,
    "--read-only", "--user", `${s.uid}:${s.gid}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "512m", "--pids-limit", "128", "--network", s.network,
    ...ro(join(s.dir, "secrets"), "/data/secrets"), ...ro(join(s.dir, "control"), "/data/control"),
    ...ro(join(s.dir, "token"), "/data/token"), ...ro(join(s.dir, "tls"), "/data/tls"), ...ro(s.rationDir, "/ration"),
    "--mount", `type=bind,source=${join(s.dir, "usage")},target=/data/usage`,
    ...Object.entries(s.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    s.image,
  ];
}

// The container sits on the guests' own network and publishes no port. A published port would be
// reached through NAT from there, which hides who is calling, and would be one more open door.
export async function ensureContainer(providers: HostProvider[], cfg: HostConfig, work: string, d: Docker = docker): Promise<void> {
  const name = cfg.name ?? PROXY_NAME;
  const hash = buildContext(providers, work, cfg.baseImage), image = `${name}:${hash}`;
  if ((await d(["image", "inspect", image])).code !== 0) await must(d, ["build", "-t", image, work]);
  const have = await d(["inspect", name, "-f", '{{index .Config.Labels "ct.image"}} {{.State.Running}}']);
  if (have.out !== `${image} true`) {
    await d(["rm", "-f", name]);
    await must(d, runArgs({ name, image, network: cfg.bridge ?? "bridge", uid: process.getuid!(), gid: process.getgid!(), dir: sharedProxyDir(), rationDir: process.env.CT_RATION_DIR || RATION_DIR }));
  }
}

// Guests on a network hub (External Networks) sit on a network of their own, and the proxy joins each.
// On every one, and on the bridge, it is a neighbour: reachable whatever a guest's VPN does with the
// default route. Its addresses go to the guests, and those networks are the only allowed sources.
export async function syncNetworks(cfg: HostConfig, dir = sharedProxyDir(), d: Docker = docker): Promise<string[]> {
  const name = cfg.name ?? PROXY_NAME, bridge = cfg.bridge ?? "bridge";
  const subnet = async (net: string) => (await must(d, ["network", "inspect", net, "-f", "{{range .IPAM.Config}}{{.Subnet}} {{end}}"])).split(/\s+/).filter((s) => /^[\d.]+\/\d+$/.test(s));
  const joined = async () => JSON.parse(await must(d, ["inspect", name, "-f", "{{json .NetworkSettings.Networks}}"])) as Record<string, { IPAddress?: string }>;
  const hubs = (await must(d, ["network", "ls", "--filter", "name=nethub-", "--format", "{{.Name}}"])).split("\n").filter((n) => /^nethub-.+-net$/.test(n));
  let on = await joined();
  for (const hub of hubs) {
    if (on[hub]) continue;
    await must(d, ["network", "connect", hub, name]);
    on = await joined();
  }
  const allow: string[] = [], ips: string[] = [];
  for (const net of [bridge, ...hubs]) {
    allow.push(...await subnet(net));
    const ip = on[net]?.IPAddress;
    if (ip) ips.push(ip);
  }
  put(join(dir, "control", "allow"), JSON.stringify(allow) + "\n", 0o644);
  put(join(dir, "public", "addresses"), ips.map((ip) => `https://${ip}:${SHARED_PROXY_PORT}\n`).join(""), 0o644);
  return ips;
}

// Any answer counts: a missing token is the login's fault, and a new container would not mend it.
export function healthy(host: string, port: number, dir = sharedProxyDir()): Promise<boolean> {
  return new Promise((resolve) => {
    const req = https.request({ host, port, path: "/healthz", ca: readFileSync(join(dir, "tls", "cert.pem"), "utf8"), servername: PROXY_NAME, agent: false, timeout: 5_000 }, (res) => { res.resume(); resolve(res.statusCode === 200 || res.statusCode === 503); });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(false));
    req.end();
  });
}
// #endregion

// Keeps the proxy running for as long as this server does; the container outlives a restart of it.
export function startSharedProxyHost(providers: HostProvider[], cfg: HostConfig, work: string, d: Docker = docker): { stop: () => void } {
  let up = false, failures = 0, busy = false;
  const publish = () => publishTokens(providers).catch((e) => console.error("[shared-proxy] publish:", (e as Error).message));
  const check = async () => {
    if (busy) return;
    busy = true;
    try {
      if (!up) { await ensureContainer(providers, cfg, work, d); up = true; }
      const [ip] = await syncNetworks(cfg, sharedProxyDir(), d);
      failures = ip && (await healthy(ip, SHARED_PROXY_PORT)) ? 0 : failures + 1;
      if (failures >= 3) {
        console.error("[shared-proxy] container not healthy, replacing it");
        await d(["rm", "-f", cfg.name ?? PROXY_NAME]);
        up = false; failures = 0;
      }
    } catch (e) {
      console.error("[shared-proxy] container:", (e as Error).message);
      up = false;
    } finally { busy = false; }
  };
  const timers = [setInterval(publish, PUBLISH_MS), setInterval(check, CHECK_MS)];
  for (const t of timers) t.unref?.();
  void prepareDir().then(publish).then(check).catch((e) => console.error("[shared-proxy] not started:", (e as Error).message));
  return { stop: () => timers.forEach(clearInterval) };
}
