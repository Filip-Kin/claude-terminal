// The owner's side of the shared plan proxy: makes its folders, keeps the current access token of every
// shared login in one of them (the login itself stays with the plug-in's host half), builds the image,
// and starts, checks and replaces its containers: one sender (shared-proxy-send.ts: token and network)
// and one filter per guest (shared-proxy.ts: neither).
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
import { basename, dirname, join } from "node:path";
import type { SharedProxy } from "./plugins.ts";
import { sharedProxyDir } from "./providers.ts";
import { RATION_DIR } from "./ration.ts";
import { USER_RE, revokedIn } from "./shared-proxy.ts";

export const PROXY_NAME = "ct-shared-proxy";
export const GUEST_POINTS = 5, FIVE_HOUR_STOP = 50;
export type HostConfig = {
  name?: string; // image and sender name; a filter is <name>-<guest>
  baseImage?: string; // bun, without a shell
  guestPoints?: number; // estimated points of the weekly limit each guest may use in 24 hours
  fiveHourStop?: number; // percent of the 5-hour limit at which guests stop
};
export type HostProvider = { id: string; proxy: SharedProxy };
export type Docker = (args: string[]) => Promise<{ code: number; out: string; err: string }>;
const BASE_IMAGE = "oven/bun:1-distroless";
const PUBLISH_MS = 60_000, CHECK_MS = 10_000;
// the whole image beside the providers: shared-proxy-main.ts and what it imports
export const IMAGE_FILES = ["shared-proxy-main.ts", "shared-proxy.ts", "shared-proxy-send.ts", "shared-proxy-schema.ts", "provider-track.ts", "providers.ts", "ration.ts", "model-weights.ts"];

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

// #region folders and tokens
// guests/<user>  the socket a guest's container has (mounted read-only there), made by add-guest.sh
// send/d/<user>  the socket between that guest's filter and the sender
// token/d        the access tokens: the sender's alone      facts/d  what the filters may know of a login
// usage/<user>   what each guest used                       control/revoked  shut-out guests, by hand
// The containers run as users that exist nowhere on this box, so they own nothing on it. What they read
// or write is open to all below a folder that only this server's user can enter.
export const SENDER_UID = 64100, FILTER_UID = 64101;
export function prepareDir(dir = sharedProxyDir()): void {
  for (const [sub, mode] of [["", 0o755], ["guests", 0o755], ["send", 0o700], ["send/d", 0o755], ["token", 0o700], ["token/d", 0o755], ["facts", 0o700], ["facts/d", 0o755], ["control", 0o755], ["usage", 0o700]] as const) {
    mkdirSync(join(dir, sub), { recursive: true });
    chmodSync(join(dir, sub), mode);
  }
}
// The guests that get a filter: those with a folder, less the shut-out ones.
export function proxiedGuests(dir = sharedProxyDir()): string[] {
  const out = revokedIn(join(dir, "control"));
  return readdirSync(join(dir, "guests"), { withFileTypes: true }).filter((e) => e.isDirectory() && USER_RE.test(e.name) && !out.includes(e.name)).map((e) => e.name).sort();
}

// The current access token of each shared login, for the sender to read. A login that gives none keeps
// its last file until that token ends.
export async function publishTokens(providers: HostProvider[], dir = sharedProxyDir(), log = console.error): Promise<void> {
  for (const p of providers) {
    try {
      const c = await p.proxy.credential();
      put(join(dir, "token", "d", `${p.id}.json`), JSON.stringify({ authorization: c.authorization, expiresAt: c.expiresAt }), 0o644);
      put(join(dir, "facts", "d", `${p.id}.json`), JSON.stringify(c.facts), 0o644);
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

export type RunSpec = { name: string; image: string; dir: string; rationDir: string; guestPoints: number; fiveHourStop: number; env?: Record<string, string> };
const bind = (from: string, to: string, write = false) => ["--mount", `type=bind,source=${from},target=${to}${write ? "" : ",readonly"}`];
// What both kinds share: no login, no docker socket, no port, nothing of the host but the folders named.
const common = (s: RunSpec, name: string, uid: number, memory: string, more: string[]): string[] => {
  const args = [
    "--name", name, "--restart", "unless-stopped", "--label", `ct.shared-proxy=${s.name}`,
    "--read-only", "--user", `${uid}:${uid}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", memory, "--memory-swap", memory, "--cpus", "2", "--pids-limit", "128", "--log-opt", "max-size=10m", "--log-opt", "max-file=3",
    ...more, ...Object.entries(s.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
  ];
  // the settings a container was started with, so a change of any of them replaces it
  const spec = createHash("sha256").update(JSON.stringify([args, s.image])).digest("hex").slice(0, 16);
  return ["run", "-d", "--label", `ct.spec=${spec}`, ...args, s.image];
};
// The only container with the token, and the only one with a network. No guest is on that network.
export const senderArgs = (s: RunSpec): string[] => common(s, s.name, SENDER_UID, "1g", ["--network", `${s.name}-net`, ...bind(join(s.dir, "token", "d"), "/data/token"), ...bind(join(s.dir, "facts", "d"), "/data/facts"), ...bind(join(s.dir, "send", "d"), "/data/send", true)]);
export const filterArgs = (s: RunSpec, user: string): string[] => common(s, `${s.name}-${user}`, FILTER_UID, "512m", [
  "--network", "none",
  ...bind(join(s.dir, "guests", user), "/data/guest", true), ...bind(join(s.dir, "send", "d", user), "/data/send"),
  ...bind(join(s.dir, "control"), "/data/control"), ...bind(join(s.dir, "facts", "d"), "/data/facts"), ...bind(s.rationDir, "/ration"),
  ...bind(join(s.dir, "usage", user), `/data/usage/${user}`, true),
  "-e", `CT_SHARED_PROXY_USER=${user}`, "-e", `CT_GUEST_POINTS=${s.guestPoints}`, "-e", `CT_FIVE_HOUR_STOP=${s.fiveHourStop}`,
]);
const specOf = (args: string[]): string => args[args.indexOf("--label") + 1].slice("ct.spec=".length);
const nameOf = (args: string[]): string => args[args.indexOf("--name") + 1];

export async function buildImage(providers: HostProvider[], cfg: HostConfig, work: string, d: Docker = docker): Promise<string> {
  const image = `${cfg.name ?? PROXY_NAME}:${buildContext(providers, work, cfg.baseImage)}`;
  if ((await d(["image", "inspect", image])).code !== 0) await must(d, ["build", "-t", image, work]);
  return image;
}
const listed = async (name: string, d: Docker) => new Map((await must(d, ["ps", "-a", "--filter", `label=ct.shared-proxy=${name}`, "--format", '{{.Names}}\t{{.Label "ct.spec"}}\t{{.State}}'])).split("\n").filter(Boolean).map((l) => { const [n, spec, state] = l.split("\t"); return [n, { spec, state }] as const; }));

// Brings the running containers to what they should be: a sender, and a filter for each guest. Returns
// the names it started. A container of ours that should not be there is removed.
export async function reconcile(image: string, cfg: HostConfig, dir = sharedProxyDir(), d: Docker = docker, env?: Record<string, string>): Promise<string[]> {
  const name = cfg.name ?? PROXY_NAME, users = proxiedGuests(dir);
  const spec: RunSpec = { name, image, dir, rationDir: process.env.CT_RATION_DIR || RATION_DIR, guestPoints: cfg.guestPoints ?? GUEST_POINTS, fiveHourStop: cfg.fiveHourStop ?? FIVE_HOUR_STOP };
  for (const u of users) for (const sub of ["send/d", "usage"]) { mkdirSync(join(dir, sub, u), { recursive: true }); chmodSync(join(dir, sub, u), 0o777); }
  const want = [senderArgs({ ...spec, env }), ...users.map((u) => filterArgs(spec, u))], have = await listed(name, d), started: string[] = [];
  for (const n of have.keys()) if (!want.some((a) => nameOf(a) === n)) await must(d, ["rm", "-f", n]);
  if ((await d(["network", "inspect", `${name}-net`])).code !== 0) await must(d, ["network", "create", "-o", "com.docker.network.bridge.enable_icc=false", `${name}-net`]);
  for (const args of want) {
    const is = have.get(nameOf(args));
    if (is && is.spec === specOf(args) && (is.state === "running" || is.state === "restarting")) continue;
    if (is) await must(d, ["rm", "-f", nameOf(args)]);
    await must(d, args);
    started.push(nameOf(args));
  }
  return started;
}
// Off in config.json: nothing of it keeps running.
export async function removeAll(cfg: HostConfig = {}, d: Docker = docker): Promise<void> {
  for (const n of (await listed(cfg.name ?? PROXY_NAME, d)).keys()) await must(d, ["rm", "-f", n]);
}

export function healthy(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ socketPath, path: "/healthz", agent: false, timeout: 5_000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(false));
    req.end();
  });
}
// #endregion

// Keeps the proxy running for as long as this server does; the containers outlive a restart of it.
export function startSharedProxyHost(providers: HostProvider[], cfg: HostConfig, work: string, d: Docker = docker): { stop: () => void } {
  const name = cfg.name ?? PROXY_NAME, failures = new Map<string, number>();
  let image = "", busy = false;
  const publish = () => publishTokens(providers).catch((e) => console.error("[shared-proxy] publish:", (e as Error).message));
  const check = async () => {
    if (busy) return;
    busy = true;
    try {
      image ||= await buildImage(providers, cfg, work, d);
      const fresh = await reconcile(image, cfg, sharedProxyDir(), d);
      if (fresh.length) console.log(`[shared-proxy] started ${fresh.join(", ")}`);
      const users = proxiedGuests(), dir = sharedProxyDir();
      const sockets: [string, string][] = users.flatMap((u) => [[`${name}-${u}`, join(dir, "guests", u, "api.sock")]] as [string, string][]);
      if (users[0]) sockets.push([name, join(dir, "send", "d", users[0], "send.sock")]);
      for (const [container, socket] of sockets) {
        const n = fresh.includes(container) || (await healthy(socket)) ? 0 : (failures.get(container) ?? 0) + 1;
        failures.set(container, n);
        if (n < 3) continue;
        console.error(`[shared-proxy] ${container} does not answer, replacing it`);
        await d(["rm", "-f", container]);
        failures.delete(container);
      }
    } catch (e) { console.error("[shared-proxy] containers:", (e as Error).message); }
    finally { busy = false; }
  };
  const timers = [setInterval(publish, PUBLISH_MS), setInterval(check, CHECK_MS)];
  for (const t of timers) t.unref?.();
  try { prepareDir(); void publish().then(check); } catch (e) { console.error("[shared-proxy] not started:", (e as Error).message); }
  return { stop: () => timers.forEach(clearInterval) };
}
