// Machines, networks, containers, processes and devices for the chat map. This host is read from /proc,
// others over ssh (map-remote.ts) or from a URL, as config.json `machines` says, devices as `devices` says. Nothing here names a machine or a
// device. Each source has its own period (EVERY) and is read behind the polls, only while someone asks:
// a slow or hung one holds back neither a poll nor the other sources.
import { existsSync, readFileSync, readlinkSync } from "fs";
import { readdir, readFile } from "fs/promises";
import { hostname, networkInterfaces } from "os";
import { basename, resolve, sep } from "path";
import type { MapLink } from "./app/map-model.ts";
import { behind, failed, limiter, ok, runCommand, stackOf, type Ran, type Stacked } from "./map-run.ts";
import { parseAnswer, remoteCommand, type Answer, type Previous, type Reading } from "./map-remote.ts";

// A number in a JSON answer: the path to a share of 1, or [path, path or number] for a part of a whole.
export type JsonValue = string | [string, string | number];
export type JsonLoad = { load?: JsonValue; cpu?: JsonValue; mem?: JsonValue };
export type MachineDef = { id: string; label?: string; icon?: string; probe?: { ssh?: string; url?: string; json?: JsonLoad } }; // no probe: this host
// Where a device's state is in a JSON file: the file, and a dot path for each value. `queue` is a list of the
// chats waiting for it; `waiter` the path of the chat id in one of its entries (none: the entry is the id).
export type DeviceFile = { file: string; holder: string; until?: string; note?: string; connected?: string; changed?: string; queue?: string; waiter?: string };
// holder: a command that prints a chat id, or nothing; state: a file instead of a command. on: the machine it hangs off.
export type DeviceDef = { id: string; label?: string; icon?: string; on?: string; holder?: string; state?: DeviceFile };
// until, since: ms. holder "": free. changed: when `connected` last changed.
export type DeviceState = { holder: string; until?: number; note?: string; connected?: boolean; changed?: number; queue: string[] };
export type LockEvent = { ts: number; from: string; to: string; kind: "write" | "read" };
export type MapHosts = { machines?: MachineDef[]; devices?: DeviceDef[] };

const LOCKS_MS = 60 * 60_000, LOCKS_MAX = 50, DEVICE_WEIGHT = 0.9; // a device in use shows far out
const TOP_STAYS_MS = 120_000, TOP_MAX = 8, TOP_PROCS = 5, PER_CHAT = 5, CONTAINERS_SHOWN = 8;
// Period and deadline of each source, ms.
export const EVERY = { local: 5000, containers: 15_000, ssh: 30_000, url: 15_000, holder: 5000, tailscale: 60_000 };
export const DEADLINE = { ssh: 8000, url: 4000, docker: 10_000, holder: 3000, tailscale: 5000 };
const LOCAL = "machine:local";
// A source that gives no usable answer (too slow on a loaded box) keeps what it last said this long; only
// then is its failure believed.
export const STALE_MS = 5 * 60_000;
export function lasting<T>(load: () => Promise<{ good: boolean; value: T }>, clock: () => number): () => Promise<T> {
  let last: { value: T; at: number } | null = null;
  return async () => {
    const got = await load();
    if (got.good) { last = { value: got.value, at: clock() }; return got.value; }
    return last && clock() - last.at < STALE_MS ? last.value : got.value;
  };
}

// #region pure: counters
export type Sample = { at: number; busy: number; total: number; memUsed: number; memTotal: number; disk: number; net: number };
export type Usage = { load?: number; cpu?: number; mem?: number; disk?: number; net?: number }; // load, cpu, mem 0..1; disk, net bytes/s
const PROC_FILES = "/proc/stat /proc/meminfo /proc/diskstats /proc/net/dev";
const VIRTUAL = /^(lo|veth|br-|docker|virbr|tailscale|tun|wg)/;

// The four files of PROC_FILES, one after the other; null: not a Linux answer.
export function parseProc(text: string, at: number): Sample | null {
  const cpu = /^cpu +(.+)$/m.exec(text)?.[1].trim().split(/ +/).map(Number);
  const kb = (key: string) => Number(new RegExp(`^${key}: +(\\d+)`, "m").exec(text)?.[1] ?? 0) * 1024;
  const memTotal = kb("MemTotal");
  if (!cpu || !memTotal) return null;
  const total = cpu.slice(0, 8).reduce((a, b) => a + b, 0), busy = total - cpu[3] - (cpu[4] ?? 0);
  let disk = 0, net = 0;
  for (const line of text.split("\n")) {
    const d = /^ *\d+ +\d+ +((?:sd[a-z]+)|(?:nvme\d+n\d+)|(?:vd[a-z]+)|(?:mmcblk\d+)) +(.*)$/.exec(line); // whole disks only
    if (d) { const f = d[2].split(/ +/).map(Number); disk += (f[2] + f[6]) * 512; continue; }
    const n = /^ *([^ :]+): *(.*)$/.exec(line);
    if (n && !VIRTUAL.test(n[1])) { const f = n[2].split(/ +/).map(Number); if (f.length >= 16) net += f[0] + f[8]; }
  }
  return { at, busy, total, memUsed: memTotal - kb("MemAvailable"), memTotal, disk, net };
}
// The load a JSON answer states, each value 0..1; a path that leads to no number gives nothing.
// The value at a dot path of parsed JSON; undefined: no such value.
const pick = (body: unknown, path: string): unknown => {
  let v = body;
  for (const key of path.split(".")) v = v && typeof v === "object" && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined;
  return v;
};
// A device's state as its file says it at `now`: a lock past its time holds nothing.
export function deviceState(body: unknown, spec: DeviceFile, now: number): DeviceState {
  const value = (path: string | undefined) => (path ? pick(body, path) : undefined);
  const text = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 200) : "");
  const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
  const until = time(value(spec.until)), holder = until !== undefined && until <= now ? "" : text(value(spec.holder));
  const note = text(value(spec.note)), connected = value(spec.connected), changed = time(value(spec.changed)), queue = value(spec.queue);
  return {
    holder, ...(holder && until !== undefined ? { until } : {}), ...(holder && note ? { note } : {}),
    ...(typeof connected === "boolean" ? { connected } : {}), ...(changed === undefined ? {} : { changed }),
    queue: Array.isArray(queue) ? queue.map((q) => text(spec.waiter ? pick(q, spec.waiter) : q)).filter(Boolean) : [],
  };
}
export function jsonUsage(body: unknown, spec: JsonLoad): Usage {
  const at = (path: string | number): number | undefined => {
    if (typeof path === "number") return path;
    const v = pick(body, path);
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };
  const out: Usage = {};
  for (const key of ["load", "cpu", "mem"] as const) {
    const want = spec[key];
    if (want === undefined) continue;
    const part = at(Array.isArray(want) ? want[0] : want), whole = Array.isArray(want) ? at(want[1]) : 1;
    if (part !== undefined && whole !== undefined && whole > 0) out[key] = Math.min(1, Math.max(0, part / whole));
  }
  return out;
}
export function usage(before: Sample | undefined, now: Sample): Usage {
  const out: Usage = { mem: now.memUsed / now.memTotal };
  if (!before || now.at <= before.at || now.total <= before.total) return out;
  const s = (now.at - before.at) / 1000;
  return { ...out, cpu: Math.min(1, Math.max(0, (now.busy - before.busy) / (now.total - before.total))), disk: Math.max(0, now.disk - before.disk) / s, net: Math.max(0, now.net - before.net) / s };
}
export const rate = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB/s` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB/s` : `${Math.round(bytes / 1e3)} kB/s`);
export function usageRows(u: Usage): { label: string; value: string }[] {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  return [
    ...(u.load === undefined ? [] : [{ label: "Load", value: pct(u.load) }]),
    ...(u.cpu === undefined ? [] : [{ label: "CPU", value: pct(u.cpu) }]), ...(u.mem === undefined ? [] : [{ label: "Memory", value: pct(u.mem) }]),
    ...(u.disk === undefined ? [] : [{ label: "Disk", value: rate(u.disk) }]), ...(u.net === undefined ? [] : [{ label: "Network", value: rate(u.net) }]),
  ];
}
// #endregion

// #region pure: processes
export type Proc = { pid: number; ppid: number; ticks: number; start: string; args: string[] };
export function parseStat(pid: number, stat: string, cmdline: string): Proc {
  const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { pid, ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]), start: f[19] ?? "", args: cmdline.split("\0").filter(Boolean) };
}
const SCRIPT = /\.([cm]?[jt]sx?|py|rb|sh|jar|so|pl)$/;
const INTERPRETER = /^(bun|node|python[\d.]*|uv|deno|ruby|bash|sh|zsh|linker(64)?)$/;
const headOf = (args: readonly string[]) => basename((args[0] ?? "").split(" ")[0]);
// The script, module or verb an interpreter was started with, and its place in the command line. Only a
// script's name or a verb: the value of an option (`--token x.y`) looks like the first argument.
function scriptOf(args: readonly string[]): { name: string; path?: string } | null {
  const head = headOf(args);
  if (!INTERPRETER.test(head)) return null;
  const python = head.startsWith("python"), runner = /^(bun|node|uv|deno)$/.test(head);
  let verb = "";
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (python && a === "-m") return /^[\w.]+$/.test(args[i + 1] ?? "") ? { name: args[i + 1] } : null;
    if (a === "-" || a === "-c" || (runner && (a === "-e" || a === "-p"))) break;
    if (python && (a === "-W" || a === "-X")) { i++; continue; }
    if (a.startsWith("-")) continue;
    if (runner && !verb && /^(run|test|build|x)$/.test(a)) { verb = a; if (a === "test" || a === "build") break; continue; }
    if (a.includes("=") || a.includes(" ")) break;
    if (SCRIPT.test(a) || a.startsWith("/") || a.startsWith("./") || head.startsWith("linker")) return { name: basename(a), path: a };
    if (verb === "run" && /^[a-z][\w:-]{0,20}$/.test(a)) return { name: `${head} run ${a}` };
    break;
  }
  return verb ? { name: `${head} ${verb}` } : null;
}
// What a process is called: the script or program that matters. A bare interpreter goes by the module its
// -c code loads, else by what its parents run.
export function programOf(args: readonly string[], parents: readonly (readonly string[])[] = []): { name: string; path?: string } {
  if (!args.length) return { name: "" };
  const head = headOf(args), c = args.indexOf("-c");
  const loaded = head.startsWith("python") && c > 0 ? /^\s*(?:from|import)\s+([\w.]+)/.exec(args[c + 1] ?? "")?.[1] : undefined;
  const own = scriptOf(args) ?? (loaded && !loaded.startsWith("multiprocessing") ? { name: loaded } : null);
  const above = own || !INTERPRETER.test(head) ? null : parents.map(scriptOf).find(Boolean);
  const found = own ?? above ?? { name: head };
  return { name: found.name.slice(0, 40), ...(found.path ? { path: found.path } : {}) };
}

// #region the command line as it is shown: no secrets
const SECRET_NAME = /token|pass(?:word|wd)?|secret|api[-_]?key|auth|cookie|credential/i;
const SECRET_FLAG = /^(?:-p|-H|--key|--?[\w-]*(?:token|pass(?:word|wd)?|secret|api[-_]?key|auth|cookie|header|credential)[\w-]*)$/i;
const CMD_MAX = 300;
const mixed = (s: string) => /\d/.test(s) && /[A-Za-z]/.test(s);
export function scrubbed(args: readonly string[]): string {
  const out: string[] = [];
  let hide = false, user = false;
  for (const word of args.flatMap((a) => a.split(/\s+/)).filter(Boolean)) {
    const bare = word.replace(/^["']+|["']+$/g, "");
    if (/^(?:bearer|authorization:?)$/i.test(bare) || /authorization[:=]/i.test(bare)) { out.push("…"); break; } // what follows is the key
    if ((hide && !bare.startsWith("-")) || (user && bare.includes(":"))) { out.push("…"); hide = user = false; continue; }
    hide = SECRET_FLAG.test(bare);
    user = bare === "-u" || bare === "--user";
    const set = /^([^=/?]+)=(.+)$/.exec(bare);
    if (set && (SECRET_NAME.test(set[1]) || /^[A-Z_][A-Z0-9_]*$/.test(set[1]))) { out.push(`${set[1]}=…`); continue; }
    if (/^-p[^-\s]/.test(bare)) { out.push("-p…"); continue; }
    if (bare.length >= 32 && !/^[-/.~]/.test(bare) && /^[A-Za-z0-9+/=_-]+$/.test(bare) && mixed(bare) && /[a-z]/.test(bare) && /[A-Z]/.test(bare)) { out.push("…"); continue; }
    out.push(word.replace(/\/\/[^/\s@]+@/g, "//…@").replace(/\?[^\s"']+/, "?…")
      .replace(/[0-9a-fA-F]{24,}/g, "…").replace(/[A-Za-z0-9+_-]{32,}={0,2}/g, (m) => (mixed(m) ? "…" : m)));
  }
  const line = out.join(" ");
  return line.length > CMD_MAX ? `${line.slice(0, CMD_MAX)}…` : line;
}
// #endregion

// Children every session has (MCP servers, the CLI's helpers, the shell around a command): not what it runs.
const NOISE = /mcp|modelcontextprotocol|claude-agent-sdk|node_modules\/\.bin|shell-snapshots|(^|\/)(rg|sleep|ps)( |$)|claude-agents/i;
const SHELL = /(^|\/)((ba|z|da)?sh|sudo|timeout|env|nice|flock|setsid)( |$)/; // wraps a command
export function ownedProcs(procs: readonly Proc[], sessions: ReadonlyMap<number, string>): Map<number, string> {
  const kids = new Map<number, Proc[]>();
  for (const p of procs) { const list = kids.get(p.ppid); if (list) list.push(p); else kids.set(p.ppid, [p]); }
  const out = new Map<number, string>();
  for (const [pid, chat] of sessions) {
    let found = 0;
    const walk = (at: number) => {
      for (const p of kids.get(at) ?? []) {
        if (found >= PER_CHAT || sessions.has(p.pid)) continue;
        const line = p.args.join(" ");
        if (NOISE.test(line) && !SHELL.test(p.args[0] ?? "")) continue;
        // a shell around a command stands for nothing: the command under it does
        if (SHELL.test(p.args[0] ?? "") && kids.has(p.pid)) walk(p.pid);
        else if (p.args.length) { out.set(p.pid, chat); found++; }
      }
    };
    walk(pid);
  }
  return out;
}
// #endregion

// The container a process runs in, as its cgroup file says; "" for one of the host.
export const containerOf = (cgroup: string): string => cgroup.split("\n").find((l) => /(docker|libpod|crio|cri-containerd)[-/]|\/lxc[./]|kubepods|machine\.slice\//.test(l))?.replace(/^\d+:[^:]*:/, "") ?? "";

// #region pure: containers, networks
// cpu in cores, mem 0..1. resource, project: what Coolify calls it (its labels).
export type Container = { name: string; dir: string; mounts?: string[]; id?: string; cpu?: number; mem?: number; resource?: string; project?: string };
// `docker ps` as name, compose working dir, mounts (untruncated), id, Coolify's resource and project.
export function parseContainers(ps: string): Container[] {
  return ps.split("\n").filter((l) => l.trim()).map((l) => {
    const [name, dir = "", mounts = "", id = "", resource = "", project = ""] = l.split("\t"), paths = mounts.split(",").filter((m) => m.startsWith("/"));
    return { name, dir, ...(paths.length ? { mounts: paths } : {}), ...(/^[0-9a-f]{64}$/.test(id) ? { id } : {}), ...(resource ? { resource } : {}), ...(project ? { project } : {}) };
  });
}
// A long hex id, in text that is read: its start. The card keeps the whole.
export const shortIds = (text: string): string => text.replace(/[0-9a-f]{16,}/gi, (id) => id.slice(0, 8));
const GENERIC = /^(database|db|redis|worker|web|app|server|postgres(ql)?|mongodb(-database)?)$/i; // says nothing without its project
const resourceName = (c: Container): string => (c.project && GENERIC.test(c.resource!) ? `${c.project} ${c.resource}` : c.resource!.replace(/-(?=[a-z]*\d)[a-z0-9]{20,}$/, ""));
// What a container is called: Coolify's resource where it says one (its own names are random), a database's
// public proxy after the database, else docker's name.
export function containerName(c: Container, all: readonly Container[]): string {
  if (c.resource) return shortIds(resourceName(c));
  const of = /^(.+)-proxy$/.exec(c.name)?.[1], owner = of ? all.find((o) => o.resource && o.name === of) : undefined;
  return shortIds(owner ? `${resourceName(owner)} proxy` : c.name);
}
// A container's counters from its cgroup (v2), where the systemd or the cgroupfs driver puts it, also
// rootless. Reading the files costs nothing; `docker stats` kept the daemon busy for seconds at a time.
export type Counters = { at: number; cpuUsec: number; mem: number; max?: number };
const CGROUP = { root: "/sys/fs/cgroup" };
export function containerCounters(id: string, at: number, root = CGROUP.root): Counters | null {
  const uid = process.getuid?.() ?? 0;
  for (const dir of [`${root}/system.slice/docker-${id}.scope`, `${root}/docker/${id}`, `${root}/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/docker-${id}.scope`]) {
    if (!existsSync(dir)) continue;
    try {
      const text = (file: string) => readFileSync(`${dir}/${file}`, "utf8");
      const usec = /^usage_usec (\d+)/m.exec(text("cpu.stat"))?.[1], used = Number(text("memory.current"));
      if (usec === undefined || !Number.isFinite(used)) return null;
      const cache = Number(/^inactive_file (\d+)/m.exec(text("memory.stat"))?.[1] ?? 0), max = Number(text("memory.max"));
      return { at, cpuUsec: Number(usec), mem: Math.max(0, used - cache), ...(Number.isFinite(max) && max > 0 ? { max } : {}) };
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") failed("map-machines", "cgroup of a container", (e as Error).message); return null; }
  }
  return null; // another daemon's host, or a cgroup layout not known: no figure
}
// The load between two readings, as `docker stats` states it. No first reading: memory only.
export function containerUsage(before: Counters | undefined, now: Counters, memTotal: number): { cpu?: number; mem?: number } {
  const whole = Math.min(now.max ?? Infinity, memTotal || Infinity);
  return {
    ...(before && now.at > before.at && now.cpuUsec >= before.cpuUsec ? { cpu: (now.cpuUsec - before.cpuUsec) / 1000 / (now.at - before.at) } : {}),
    ...(Number.isFinite(whole) ? { mem: now.mem / whole } : {}),
  };
}
// The project whose root holds the folder; the deepest root.
export function hubOfDir(dir: string, roots: readonly { hub: string; root: string }[]): string | null {
  let best: { hub: string; root: string } | null = null;
  // no string is built here: asked for every mount of every container against every root, at every poll
  for (const r of roots) if (dir && (!best || r.root.length > best.root.length) && (dir.length === r.root.length || dir[r.root.length] === sep) && dir.startsWith(r.root)) best = r;
  return best?.hub ?? null;
}
// Where its compose file is, else the first folder mounted into it that lies in a project.
export function hubOfContainer(c: Container, roots: readonly { hub: string; root: string }[]): string | null {
  // a mounted .claude folder is an agent's files handed to the container, not where the container belongs
  for (const dir of [c.dir, ...(c.mounts ?? []).filter((m) => !m.includes("/.claude/"))]) { const hub = hubOfDir(dir, roots); if (hub) return hub; }
  return null;
}
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
export function lanOf(interfaces: ReturnType<typeof networkInterfaces>): { address: string; netmask: string } | null {
  for (const [name, list] of Object.entries(interfaces)) {
    if (VIRTUAL.test(name)) continue;
    const found = list?.find((a) => a.family === "IPv4" && !a.internal && PRIVATE.test(a.address));
    if (found) return { address: found.address, netmask: found.netmask };
  }
  return null;
}
const bits = (ip: string) => ip.split(".").reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
export const sameSubnet = (a: string, b: string, mask: string): boolean => /^\d+(\.\d+){3}$/.test(b) && (bits(a) & bits(mask)) === (bits(b) & bits(mask));
// The host a machine is reached at: of "user@host" or a URL.
export function hostOf(m: MachineDef): string {
  if (m.probe?.ssh) return m.probe.ssh.slice(m.probe.ssh.indexOf("@") + 1);
  try { return m.probe?.url ? new URL(m.probe.url).hostname : ""; }
  catch (e) { console.error(`[map-machines] url of ${m.id}:`, (e as Error).message); return ""; }
}
// config.json's lists, without the entries that cannot be used.
export function hostsOf(raw: MapHosts | undefined): Required<MapHosts> {
  const list = <T extends { id: string }>(v: unknown, ok: (x: T) => boolean): T[] => (Array.isArray(v) ? (v as T[]).filter((x) => x && typeof x.id === "string" && x.id && ok(x)) : []);
  return {
    machines: list<MachineDef>(raw?.machines, (m) => !m.probe?.ssh?.startsWith("-") && (!m.probe?.url || /^https?:\/\//i.test(m.probe.url))), // else ssh reads it as an option, or fetch a file
    devices: list<DeviceDef>(raw?.devices, (d) => (typeof d.holder === "string" && !!d.holder.trim()) || (typeof d.state?.file === "string" && !!d.state.file && typeof d.state.holder === "string")),
  };
}
// #endregion

// #region reading
const PROCS_PER_STEP = 100;
async function readProcs(): Promise<Proc[]> {
  const out: Proc[] = [];
  let names: string[] = [];
  try { names = await readdir("/proc"); ok("map-machines", "/proc"); } catch (e) { failed("map-machines", "/proc", (e as Error).message); }
  let n = 0;
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    if (++n % PROCS_PER_STEP === 0) await new Promise((go) => setImmediate(go)); // requests run between two steps
    try { out.push(parseStat(Number(name), readFileSync(`/proc/${name}/stat`, "utf8"), readFileSync(`/proc/${name}/cmdline`, "utf8"))); }
    catch (e) { if (!["ENOENT", "ESRCH", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) failed("map-machines", "process", (e as Error).message); } // ended while read
  }
  return out;
}
function bootedAt(): number | null {
  try { const t = /^btime (\d+)/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]; return t ? Number(t) * 1000 : null; }
  catch (e) { failed("map-machines", "/proc/stat", (e as Error).message); return null; }
}
const cwdOf = (pid: number): string | null => {
  try { return readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, ""); }
  catch (e) { if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) failed("map-machines", "folder of a process", (e as Error).message); return null; }
};
// What a shown process is: its name, its command line without secrets, its folder and start.
export function described(p: Proc, all: ReadonlyMap<number, Proc>, cwd: string | null, booted: number | null): { name: string; cmd: string; cwd?: string; script?: string; started?: number } {
  const parents: string[][] = [];
  for (let at = all.get(p.ppid); at && parents.length < 2; at = all.get(at.ppid)) parents.push(at.args);
  const { name, path } = programOf(p.args, parents);
  const script = path && (path.startsWith("/") ? path : cwd ? resolve(cwd, path) : null);
  return { name, cmd: scrubbed(p.args), ...(cwd ? { cwd } : {}), ...(script ? { script } : {}), ...(booted && p.start ? { started: booted + Number(p.start) * 10 } : {}) };
}
// pid -> chat, of the sessions whose process still is the one that wrote the file (as claude-agents does).
async function readSessions(dir: string, procs: readonly Proc[]): Promise<Map<number, string>> {
  const start = new Map(procs.map((p) => [p.pid, p.start])), out = new Map<number, string>();
  if (!existsSync(dir)) return out;
  for (const file of await readdir(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const s = JSON.parse(await readFile(`${dir}/${file}`, "utf8")) as { pid?: number; sessionId?: string; procStart?: string | number };
      if (s.pid && s.sessionId && start.has(s.pid) && (!s.procStart || String(s.procStart) === start.get(s.pid))) out.set(s.pid, s.sessionId);
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") failed("map-machines", `session ${file}`, (e as Error).message); }
  }
  return out;
}
const cgroupOf = (pid: number | "self"): string => {
  try { return containerOf(readFileSync(`/proc/${pid}/cgroup`, "utf8")); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") failed("map-machines", "cgroup", (e as Error).message); return ""; }
};

// Which processes are shown: a chat's, and the busiest over the last while. CPU is the share of one core
// since the reading before; `boxed`: one inside a container, which is not listed on its own.
type Load = { pid: number; cpu: number; chat?: string };
function picker() {
  let ticks = new Map<number, number>(), ticksAt = 0;
  const seenTop = new Map<number, number>(); // pid -> when it last was among the busiest
  // `at`: ms of the clock the ticks were read by
  return (procs: readonly Proc[], at: number, owned: ReadonlyMap<number, string>, boxed: (pid: number) => boolean): Load[] => {
    if (at < ticksAt) { ticks = new Map(); ticksAt = 0; seenTop.clear(); } // the machine started again
    const span = (at - ticksAt) / 1000;
    // Linux counts 100 ticks a second
    const cpu = (p: Proc) => (ticksAt && span > 0 && ticks.has(p.pid) ? Math.max(0, p.ticks - ticks.get(p.pid)!) / 100 / span : 0);
    const all: Load[] = procs.filter((p) => p.args.length).map((p) => ({ pid: p.pid, cpu: cpu(p), ...(owned.has(p.pid) ? { chat: owned.get(p.pid)! } : {}) }));
    ticks = new Map(procs.map((p) => [p.pid, p.ticks])); ticksAt = at;
    let taken = 0;
    for (const p of all.filter((p) => !p.chat && p.cpu > 0.01).sort((a, b) => b.cpu - a.cpu)) {
      if (taken >= TOP_PROCS) break;
      if (boxed(p.pid)) continue;
      seenTop.set(p.pid, at); taken++;
    }
    for (const [pid, last] of seenTop) if (at - last > TOP_STAYS_MS || !ticks.has(pid)) seenTop.delete(pid);
    return [...all.filter((p) => p.chat), ...all.filter((p) => !p.chat && seenTop.has(p.pid)).sort((a, b) => b.cpu - a.cpu).slice(0, TOP_MAX)];
  };
}

// #region another machine
export type Remote = { use: Usage; containers: Container[]; procs: Running[] };
// What one answer of remoteCommand says, against the answers before it.
export function remoteReader() {
  const pick = picker();
  let last: { sample: Sample; counted: Map<string, Counters>; ticks: Map<number, number>; shown: number[] } | null = null, readAt = -Infinity;
  const called = new Map<string, Answer["names"] extends Map<string, infer N> ? N : never>(); // what docker last called each
  const counters = (r: Reading): Map<string, Counters> => new Map([...r.boxes].flatMap(([id, b]) => (b.cpuUsec === undefined || b.current === undefined ? []
    : [[id, { at: r.at, cpuUsec: b.cpuUsec, mem: Math.max(0, b.current - b.inactive), ...(b.max ? { max: b.max } : {}) }] as [string, Counters]])));
  const stale = (clock: number) => !last || clock - readAt >= EVERY.ssh * 3;
  return {
    // what the next command compares with; null: nothing recent
    previous: (clock: number): Previous | null => (stale(clock) ? null : { ticks: last!.ticks, keep: last!.shown }),
    read(answer: Answer, clock: number): Remote | null {
      if (stale(clock)) last = null;
      let found: Remote | null = null;
      for (const [i, r] of answer.readings.entries()) {
        const sample = parseProc(r.proc, r.at);
        if (!sample) continue;
        const counted = counters(r), final = i === answer.readings.length - 1;
        // every process by its ticks; those that may be shown with the rest of what is known of them
        const byPid = new Map<number, Proc>([...r.ticks].map(([pid, ticks]) => [pid, { pid, ppid: 0, ticks, start: "", args: [] }]));
        if (final) for (const [pid, stat] of answer.stats) byPid.set(pid, parseStat(pid, stat, answer.cmd.get(pid) ?? ""));
        // a parent that came along to name its child is no candidate: it has no ticks here
        const picked = pick([...byPid.values()].filter((p) => r.ticks.has(p.pid)), r.at, new Map(), () => false);
        if (final) {
          const idle = new Map([...counted].map(([id]) => [id, answer.names.get(id)]));
          for (const [id, named] of answer.names) { idle.set(id, named); called.set(id, named); } // one whose cgroup is not found: listed without figures
          // no names this time (docker was slow there): a container still running keeps the one it had
          if (!answer.names.size) for (const id of [...idle.keys(), ...answer.first.keys()]) idle.set(id, called.get(id));
          const containers: Container[] = [...idle].map(([id, named]) => {
            const now = counted.get(id);
            // where docker may not be asked: its first program and the start of its id
            const args = parseStat(0, "", answer.cmd.get(answer.first.get(id) ?? -1) ?? "").args;
            const name = named?.name ?? [args.length && programOf(args).name, id.slice(0, 8)].filter(Boolean).join(" ");
            return { ...named, name, dir: "", id, ...(now ? containerUsage(last?.counted.get(id), now, sample.memTotal) : {}) };
          });
          const btime = /^btime (\d+)/m.exec(r.proc)?.[1], booted = btime ? Number(btime) * 1000 : null;
          found = {
            use: usage(last?.sample, sample), containers,
            procs: picked.map((p) => ({ ...p, ...described(byPid.get(p.pid)!, byPid, answer.cwd.get(p.pid) ?? null, booted) })),
          };
        }
        last = { sample, counted, ticks: r.ticks, shown: picked.map((p) => p.pid) };
      }
      if (found) readAt = clock;
      return found;
    },
  };
}
// #endregion

// cmd is scrubbed; cwd and script: absolute, only where /proc lets this user read them; started: ms.
type Running = { pid: number; name: string; cpu: number; chat?: string; cmd?: string; cwd?: string; script?: string; started?: number };
// containers, procs: of a machine reached over ssh; this host's are the snapshot's own.
type Machine = { def: MachineDef; up: boolean | null; use: Usage; containers?: Container[]; procs?: Running[] };
export type Snapshot = {
  machines: Machine[]; // this host first
  containers: Container[];
  procs: Running[];
  held: Map<string, string>; // device -> chat
  states?: Map<string, DeviceState>; // device -> what else is known of it
  locks?: LockEvent[]; // holders that changed, the last hour
  tailscale: boolean;
  lan: { address: string; netmask: string } | null;
};
const FIRST_WAIT_MS = 800;

export function machineStore(config: MapHosts | undefined, o: { sessionsDir: string; clock?: () => number }) {
  const { machines, devices } = hostsOf(config), clock = o.clock ?? Date.now;
  const here = machines.find((m) => !m.probe) ?? { id: "local", label: hostname() };
  const remote = machines.filter((m) => m.probe && m.id !== here.id);
  const pool = limiter(4);
  const samples = new Map<string, Sample>();
  const pick = picker(), readers = new Map(remote.map((def) => [def.id, remoteReader()]));
  const own = cgroupOf("self");

  // A program's answer, or null: logged once per program and caller until it answers again.
  const ask = async (key: string, argv: string[], timeoutMs: number, accept: (r: Ran) => boolean = (r) => r.code === 0): Promise<Ran | null> => {
    const r = await pool(() => runCommand(argv, { timeoutMs }));
    if (!r.fail && accept(r)) { ok("map-machines", key); return r; }
    failed("map-machines", key, r.fail ?? `exit ${r.code}`);
    return null;
  };
  const measure = (id: string, text: string): Usage | null => {
    const now = parseProc(text, clock());
    if (!now) return null;
    const use = usage(samples.get(id), now);
    samples.set(id, now);
    return use;
  };

  const probe = async (def: MachineDef): Promise<{ good: boolean; value: Machine }> => {
    const key = `machine ${def.id}`, off = { good: false, value: { def, up: false, use: {} } };
    if (def.probe?.ssh) {
      const reader = readers.get(def.id)!, mark = crypto.randomUUID();
      const command = remoteCommand(mark, PROC_FILES, reader.previous(clock()));
      // 255: ssh itself failed. Any other exit is a machine that answered.
      const r = await ask(key, ["ssh", "-C", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", def.probe.ssh, command], DEADLINE.ssh, (x) => x.code !== 255);
      if (!r) return off;
      const answer = parseAnswer(r.out, mark), read = answer ? reader.read(answer, clock()) : null;
      return { good: !!read, value: { def, up: true, use: {}, ...(read ?? {}) } };
    }
    try {
      const res = await fetch(def.probe?.url ?? "", { signal: AbortSignal.timeout(DEADLINE.url), redirect: "manual" });
      const up = res.status < 500, spec = def.probe?.json;
      let use: Usage = {};
      if (up && spec) {
        try { use = jsonUsage(await res.json(), spec); } catch (e) { failed("map-machines", `${key} answer`, (e as Error).message); }
      } else await res.body?.cancel();
      ok("map-machines", key);
      return { good: true, value: { def, up, use } };
    } catch (e) { failed("map-machines", key, (e as Error).message); return off; }
  };

  const processes = async (): Promise<Running[]> => {
    const procs = await readProcs(), now = clock(), sessions = await readSessions(o.sessionsDir, procs), owned = ownedProcs(procs, sessions);
    const shown = pick(procs, now, owned, (pid) => { const box = cgroupOf(pid); return !!box && box !== own; }); // inside another container: not this server's to show
    const byPid = new Map(procs.map((p) => [p.pid, p])), booted = bootedAt();
    return shown.map((p) => ({ ...p, ...described(byPid.get(p.pid)!, byPid, cwdOf(p.pid), booted) }));
  };

  const local = behind(EVERY.local, async () => {
    const texts = PROC_FILES.split(" ").map((f) => (existsSync(f) ? readFileSync(f, "utf8") : ""));
    return { use: measure(here.id, texts.join("\n")) ?? {}, procs: await processes(), lan: lanOf(networkInterfaces()) };
  }, clock, "map-machines local");
  const remotes = remote.map((def) => behind(def.probe!.ssh ? EVERY.ssh : EVERY.url, lasting(() => probe(def), clock), clock, `map-machines ${def.id}`));
  let counted = new Map<string, Counters>();
  const list = behind(EVERY.containers, lasting(async (): Promise<{ good: boolean; value: Container[] }> => {
    if (!Bun.which("docker")) return { good: true, value: [] };
    const ps = (await ask("docker ps", ["docker", "ps", "--no-trunc", "--format", '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Mounts}}\t{{.ID}}\t{{.Label "coolify.resourceName"}}\t{{.Label "coolify.projectName"}}'], DEADLINE.docker))?.out;
    if (ps === undefined) return { good: false, value: [] };
    const boxes = parseContainers(ps), next = new Map<string, Counters>(), memTotal = samples.get(here.id)?.memTotal ?? 0;
    for (const box of boxes) {
      const now = box.id ? containerCounters(box.id, clock()) : null;
      if (!now) continue;
      next.set(box.id!, now);
      Object.assign(box, containerUsage(counted.get(box.id!), now, memTotal));
    }
    counted = next;
    return { good: true, value: boxes };
  }, clock), clock, "map-machines containers");
  const locks: LockEvent[] = [], last = new Map<string, string>();
  // taken, released, handed on: a pulse between the device and the chat
  const noted = (device: string, holder: string) => {
    const before = last.get(device), to = `device:${device}`, ts = clock();
    last.set(device, holder);
    if (before === undefined || before === holder) return;
    if (before) locks.push({ ts, from: to, to: before, kind: "read" });
    if (holder) locks.push({ ts, from: holder, to, kind: "write" });
    while (locks.length && (ts - locks[0].ts > LOCKS_MS || locks.length > LOCKS_MAX)) locks.shift();
  };
  // good: false where the holder command gave no answer at all (not: "nobody", which it says by printing nothing)
  const readDevice = async (d: DeviceDef): Promise<{ good: boolean; value: DeviceState }> => {
    if (d.state) {
      const path = d.state.file.replace(/^(~|\$HOME)(?=\/)/, process.env.HOME ?? "");
      let text = "{}";
      // a file not there yet: nobody holds it. Anything else throws, and the last state stays.
      try { text = await readFile(path, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      return { good: true, value: deviceState(JSON.parse(text), d.state, clock()) };
    }
    const r = await pool(() => runCommand(["sh", "-c", d.holder ?? ""], { timeoutMs: DEADLINE.holder })); // the owner's own command from config.json
    if (!r.fail && r.code === 0) ok("map-machines", `holder of ${d.id}`);
    else failed("map-machines", `holder of ${d.id}`, r.fail ?? `exit ${r.code}`);
    return { good: !r.fail, value: { holder: r.fail || r.code !== 0 ? "" : r.out.trim().split("\n")[0].slice(0, 80), queue: [] } };
  };
  const holders = devices.map((d) => {
    const read = lasting(() => readDevice(d), clock);
    return behind(EVERY.holder, async () => {
      const state = await read();
      noted(d.id, state.holder);
      return [d.id, state] as const;
    }, clock, `map-machines holder ${d.id}`);
  });
  const tailscale = behind(EVERY.tailscale, lasting(async () => {
    if (!Bun.which("tailscale")) return { good: true, value: false };
    const r = await ask("tailscale", ["tailscale", "status", "--json"], DEADLINE.tailscale);
    return { good: !!r, value: !!r?.out.includes('"BackendState": "Running"') };
  }, clock), clock, "map-machines tailscale");
  const sources = [local, ...remotes, list, ...holders, tailscale];

  let asked = -Infinity;
  // The last values; null until this host has been read once.
  const peek = (): Snapshot | null => {
    const host = local.get();
    if (!host) return null;
    return {
      machines: [{ def: here, up: true, use: host.use }, ...remote.map((def, i) => remotes[i].get() ?? { def, up: null, use: {} })],
      containers: list.get() ?? [],
      procs: host.procs, lan: host.lan, tailscale: tailscale.get() ?? false,
      held: new Map(holders.flatMap((h) => { const v = h.get(); return v?.[1].holder ? [[v[0], v[1].holder] as [string, string]] : []; })),
      states: new Map(holders.flatMap((h) => { const v = h.get(); return v ? [v] : []; })), locks: [...locks],
    };
  };
  // Starts the reads that are due. `done`: only on the first ask and shortly after, for a first picture.
  const read = (): { snap: Snapshot | null; done: Promise<void> | null } => {
    for (const s of sources) s.poke();
    if (asked === -Infinity) asked = clock();
    const done = clock() - asked < FIRST_WAIT_MS ? Promise.all(sources.map((s) => s.first())).then(() => {}) : null;
    return { snap: peek(), done };
  };
  return { read, devices, peek };
}
// #endregion

// #region objects
type Out = { objects: Stacked[]; links: MapLink[] };
const thousandth = (v: number) => Math.round(v * 1000) / 1000;
// The same figures as the text rows, as numbers; undefined: none known.
function numbersOf({ cpu, mem, disk, net }: Usage): Stacked["use"] {
  const out = { ...(cpu === undefined ? {} : { cpu: thousandth(cpu) }), ...(mem === undefined ? {} : { mem: thousandth(mem) }), ...(disk === undefined ? {} : { disk: Math.round(disk) }), ...(net === undefined ? {} : { net: Math.round(net) }) };
  return Object.keys(out).length ? out : undefined;
}
const two = (n: number) => String(n).padStart(2, "0");
const clockTime = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };
const hubName = (hub: string) => { const id = hub.slice(hub.indexOf(":") + 1); return id.startsWith("dir:") ? basename(id) : id; };
// A device's holder and queue, as the phone plug-in writes them: a chat's id (its tools) or a name (the
// `phone` command, `--as`). `idOf` gives the chat a name means; anything it does not know stays as written.
export function resolveChats(snap: Snapshot, idOf: (ref: string) => string): Snapshot {
  const end = (x: string) => (x.startsWith("device:") ? x : idOf(x));
  return {
    ...snap,
    held: new Map([...snap.held].map(([d, who]) => [d, idOf(who)])),
    ...(snap.states ? { states: new Map([...snap.states].map(([d, s]) => [d, { ...s, holder: s.holder && idOf(s.holder), queue: s.queue.map(idOf) }])) } : {}),
    ...(snap.locks ? { locks: snap.locks.map((e) => ({ ...e, from: end(e.from), to: end(e.to) })) } : {}),
  };
}
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function machineMap(snap: Snapshot, devices: readonly DeviceDef[], roots: readonly { hub: string; root: string }[], chats: ReadonlySet<string>, chatName: (id: string) => string | undefined = () => undefined): Out {
  const out: Out = { objects: [], links: [] };
  const local = `machine:${snap.machines[0].def.id}`;
  for (const { def, up, use } of snap.machines) {
    const shares = [use.load, use.cpu, use.mem].filter((v): v is number => v !== undefined), load = shares.length ? Math.max(...shares) : undefined, rows = usageRows(use);
    const numbers = numbersOf(use);
    out.objects.push({
      id: `machine:${def.id}`, kind: "machine", label: def.label || def.id, icon: def.icon || "server",
      ...(up === false ? { status: "off" as const, dim: true } : {}), ...(load === undefined ? {} : { load: Math.round(load * 100) / 100 }),
      ...(numbers ? { use: numbers } : {}), ...(rows.length ? { detail: { rows } } : {}),
    });
  }
  // What runs on one machine. `tag` keeps the ids of another machine's apart from this host's (both run a
  // coolify-proxy, both have a pid 900); its folders are not this host's, so no project is read from them.
  const running = (at: string, tag: string, containers: readonly Container[], procs: readonly Running[]) => {
    // one of a listed project is its own object, and the busiest of the others; a host runs dozens, the rest is one
    const boxes = containers.map((c) => ({ c, hub: tag ? null : hubOfContainer(c, roots) })).sort((x, y) => Number(!!y.hub) - Number(!!x.hub) || (y.c.cpu ?? 0) - (x.c.cpu ?? 0));
    const own = boxes.filter((b) => b.hub).length + CONTAINERS_SHOWN; // sorted: those of a project, then the busiest
    const shown = (c: Container) => (c.cpu === undefined ? {} : { sub: `CPU ${Math.round(c.cpu * 100)}%` });
    for (const { c, hub } of boxes.slice(0, own)) {
      const label = containerName(c, containers), rows = label === c.name ? [] : [{ label: "Container", value: c.name }, ...(c.project ? [{ label: "Project", value: c.project }] : [])];
      out.objects.push({ id: `container:${tag}${c.name}`, kind: "container", label, ...(rows.length ? { detail: { rows } } : {}), group: hub ?? at, ...(c.cpu === undefined && c.mem === undefined ? {} : { load: Math.round(Math.min(1, Math.max(c.cpu ?? 0, c.mem ?? 0)) * 100) / 100 }), ...shown(c), ...(c.cpu === undefined ? {} : { cpu: thousandth(c.cpu) }) });
    }
    const rest = boxes.slice(own).map(({ c }) => ({ id: `container:${tag}${c.name}`, label: containerName(c, containers), ...shown(c) }));
    if (rest.length) out.objects.push({ id: tag ? `containers:rest:${tag.slice(0, -1)}` : "containers:rest", kind: "container-stack", label: "Containers", group: at, ...stackOf(rest) });
    for (const p of procs) {
      const chat = p.chat && chats.has(p.chat) ? p.chat : undefined;
      // the script's project, else the folder's
      const hub = tag ? null : hubOfDir(p.script ?? "", roots) ?? hubOfDir(p.cwd ?? "", roots);
      const where = hub ? hubName(hub) : p.cwd?.split("/").filter(Boolean).slice(-2).join("/");
      const pct = `CPU ${Math.round(p.cpu * 100)}%`, ran = chat ? chatName(chat) : undefined, id = `process:${tag}${p.pid}`;
      const rows = ([["Command", p.cmd], ["Folder", p.cwd], ["Project", hub && hubName(hub)], ["PID", String(p.pid)], ["Started", p.started && clockTime(p.started)], ["Chat", ran]] as const)
        .flatMap(([label, value]) => (value ? [{ label, value }] : []));
      out.objects.push({ id, kind: "process", label: shortIds(p.name), sub: where ? `${shortIds(where)} · ${pct}` : pct, cpu: thousandth(p.cpu), group: at, detail: { rows } });
      if (hub) out.links.push({ from: hub, to: id, kind: "on" });
      if (chat) out.links.push({ from: chat, to: id, kind: "runs" });
    }
  };
  running(local, "", snap.containers, snap.procs);
  for (const m of snap.machines.slice(1)) running(`machine:${m.def.id}`, `${m.def.id}/`, m.containers ?? [], m.procs ?? []);
  for (const d of devices) {
    const state = snap.states?.get(d.id), holder = snap.held.get(d.id), queue = state?.queue ?? [], off = state?.connected === false, id = `device:${d.id}`;
    const nameOf = (chat: string) => chatName(chat) ?? (UUID.test(chat) ? chat.slice(0, 8) : chat);
    const rows = ([["Holder", holder && nameOf(holder)], ["Note", holder && state?.note], ["Until", holder && state?.until && clockTime(state.until).slice(11)],
      ["Queue", queue.map(nameOf).join(", ")], ["Connected since", state?.connected && state.changed && clockTime(state.changed).slice(11)]] as const)
      .flatMap(([label, value]) => (value ? [{ label, value }] : []));
    out.objects.push({
      id, kind: "device", label: d.label || d.id, icon: d.icon, group: d.on && snap.machines.some((m) => m.def.id === d.on) ? `machine:${d.on}` : local,
      status: off ? "off" : holder ? "held" : "free", ...(off ? { dim: true } : {}), ...(holder ? { sub: nameOf(holder) } : {}),
      ...(holder && state?.until ? { until: state.until } : {}), waiting: queue.length, ...(holder || queue.length ? { weight: DEVICE_WEIGHT } : {}),
      ...(rows.length ? { detail: { rows } } : {}),
    });
    if (holder && chats.has(holder)) out.links.push({ from: holder, to: id, kind: "holds" });
    for (const chat of queue) if (chats.has(chat)) out.links.push({ from: chat, to: id, kind: "waits" });
  }
  const wire = (id: string, label: string, icon: string, members: Machine[]) => {
    out.objects.push({ id, kind: "network", label, icon });
    for (const m of members) out.links.push({ from: id, to: `machine:${m.def.id}`, kind: "net" });
  };
  if (snap.tailscale) wire("network:tailscale", "Tailscale", "network-mesh", snap.machines);
  const lan = snap.lan;
  if (lan) wire("network:lan", "LAN", "network-lan", snap.machines.filter((m, i) => i === 0 || sameSubnet(lan.address, hostOf(m.def), lan.netmask)));
  return out;
}
// #endregion
