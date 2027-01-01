// Machines, networks, containers, processes and devices for the chat map. This host is read from /proc,
// others as config.json `machines` says, devices as `devices` says. Nothing here names a machine or a
// device. Each source has its own period (EVERY) and is read behind the polls, only while someone asks:
// a slow or hung one holds back neither a poll nor the other sources.
import { existsSync, readFileSync } from "fs";
import { readdir, readFile } from "fs/promises";
import { hostname, networkInterfaces } from "os";
import { basename, sep } from "path";
import { stackLines, type MapLink, type MapObject } from "./app/map-model.ts";
import { behind, failed, limiter, ok, runCommand, type Ran } from "./map-run.ts";

// A number in a JSON answer: the path to a share of 1, or [path, path or number] for a part of a whole.
export type JsonValue = string | [string, string | number];
export type JsonLoad = { load?: JsonValue; cpu?: JsonValue; mem?: JsonValue };
export type MachineDef = { id: string; label?: string; icon?: string; probe?: { ssh?: string; url?: string; json?: JsonLoad } }; // no probe: this host
export type DeviceDef = { id: string; label?: string; icon?: string; holder: string }; // holder prints a chat id, or nothing
export type MapHosts = { machines?: MachineDef[]; devices?: DeviceDef[] };

const TOP_STAYS_MS = 120_000, TOP_MAX = 8, TOP_PROCS = 5, PER_CHAT = 5, CONTAINERS_SHOWN = 8;
// Period and deadline of each source, ms.
export const EVERY = { local: 5000, containers: 15_000, ssh: 30_000, url: 15_000, holder: 5000, tailscale: 60_000 };
export const DEADLINE = { ssh: 8000, url: 4000, docker: 10_000, holder: 3000, tailscale: 5000 };
const LOCAL = "machine:local";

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
export function jsonUsage(body: unknown, spec: JsonLoad): Usage {
  const at = (path: string | number): number | undefined => {
    if (typeof path === "number") return path;
    let v = body;
    for (const key of path.split(".")) v = v && typeof v === "object" && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined;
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
// The program and the file it runs, never the whole command line: an argument can be a secret.
export function procName(args: readonly string[]): string {
  if (!args.length) return "";
  const head = basename(args[0].split(" ")[0]);
  const file = /^(bun|node|python3?|uv|deno|ruby|bash|sh|zsh|linker(64)?)$/.test(head) ? args.slice(1).find((a) => !a.startsWith("-") && !a.includes("=") && !a.includes(" ")) : undefined;
  // only a script's name or a bun/uv verb: the value of an option (`--token x.y`) looks like the first argument
  return (file && SCRIPT.test(file) ? `${head} ${basename(file)}` : file && /^(run|test|build)$/.test(file) ? `${head} ${file}` : head).slice(0, 40);
}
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
export type Container = { name: string; dir: string; mounts?: string[]; id?: string; cpu?: number; mem?: number }; // cpu in cores, mem 0..1
// `docker ps` as name, compose working dir, mounts (untruncated), id.
export function parseContainers(ps: string): Container[] {
  return ps.split("\n").filter((l) => l.trim()).map((l) => {
    const [name, dir = "", mounts = "", id = ""] = l.split("\t"), paths = mounts.split(",").filter((m) => m.startsWith("/"));
    return { name, dir, ...(paths.length ? { mounts: paths } : {}), ...(/^[0-9a-f]{64}$/.test(id) ? { id } : {}) };
  });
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
  for (const r of roots) if (dir && (dir === r.root || dir.startsWith(r.root + sep)) && (!best || r.root.length > best.root.length)) best = r;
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
    devices: list<DeviceDef>(raw?.devices, (d) => typeof d.holder === "string" && !!d.holder.trim()),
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

type Running = { pid: number; name: string; cpu: number; chat?: string };
type Machine = { def: MachineDef; up: boolean | null; use: Usage };
export type Snapshot = {
  machines: Machine[]; // this host first
  containers: Container[];
  procs: Running[];
  held: Map<string, string>; // device -> chat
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
  let ticks = new Map<number, number>(), ticksAt = 0;
  const seenTop = new Map<number, number>(); // pid -> when it last was among the busiest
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

  const probe = async (def: MachineDef): Promise<Machine> => {
    const key = `machine ${def.id}`, off = { def, up: false, use: {} };
    if (def.probe?.ssh) {
      // 255: ssh itself failed. Any other exit is a machine that answered.
      const r = await ask(key, ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", def.probe.ssh, `cat ${PROC_FILES}`], DEADLINE.ssh, (x) => x.code !== 255);
      return r ? { def, up: true, use: measure(def.id, r.out) ?? {} } : off;
    }
    try {
      const res = await fetch(def.probe?.url ?? "", { signal: AbortSignal.timeout(DEADLINE.url), redirect: "manual" });
      const up = res.status < 500, spec = def.probe?.json;
      let use: Usage = {};
      if (up && spec) {
        try { use = jsonUsage(await res.json(), spec); } catch (e) { failed("map-machines", `${key} answer`, (e as Error).message); }
      } else await res.body?.cancel();
      ok("map-machines", key);
      return { def, up, use };
    } catch (e) { failed("map-machines", key, (e as Error).message); return off; }
  };

  const processes = async (): Promise<Running[]> => {
    const procs = await readProcs(), now = clock(), sessions = await readSessions(o.sessionsDir, procs), owned = ownedProcs(procs, sessions);
    const span = (now - ticksAt) / 1000;
    // Linux counts 100 ticks a second
    const cpu = (p: Proc) => (ticksAt && span > 0 && ticks.has(p.pid) ? Math.max(0, p.ticks - ticks.get(p.pid)!) / 100 / span : 0);
    const all = procs.filter((p) => p.args.length).map((p) => ({ pid: p.pid, name: procName(p.args), cpu: cpu(p), ...(owned.has(p.pid) ? { chat: owned.get(p.pid)! } : {}) }));
    ticks = new Map(procs.map((p) => [p.pid, p.ticks])); ticksAt = now;
    let taken = 0;
    for (const p of all.filter((p) => !p.chat && p.cpu > 0.01).sort((a, b) => b.cpu - a.cpu)) {
      if (taken >= TOP_PROCS) break;
      const box = cgroupOf(p.pid);
      if (box && box !== own) continue; // inside another container: not this server's to show
      seenTop.set(p.pid, now); taken++;
    }
    for (const [pid, last] of seenTop) if (now - last > TOP_STAYS_MS || !ticks.has(pid)) seenTop.delete(pid);
    const top = all.filter((p) => !p.chat && seenTop.has(p.pid)).sort((a, b) => b.cpu - a.cpu).slice(0, TOP_MAX);
    return [...all.filter((p) => p.chat), ...top];
  };

  const local = behind(EVERY.local, async () => {
    const texts = PROC_FILES.split(" ").map((f) => (existsSync(f) ? readFileSync(f, "utf8") : ""));
    return { use: measure(here.id, texts.join("\n")) ?? {}, procs: await processes(), lan: lanOf(networkInterfaces()) };
  }, clock, "map-machines local");
  const remotes = remote.map((def) => behind(def.probe!.ssh ? EVERY.ssh : EVERY.url, () => probe(def), clock, `map-machines ${def.id}`));
  let counted = new Map<string, Counters>();
  const list = behind(EVERY.containers, async () => {
    if (!Bun.which("docker")) return [];
    const ps = (await ask("docker ps", ["docker", "ps", "--no-trunc", "--format", '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Mounts}}\t{{.ID}}'], DEADLINE.docker))?.out ?? "";
    const boxes = parseContainers(ps), next = new Map<string, Counters>(), memTotal = samples.get(here.id)?.memTotal ?? 0;
    for (const box of boxes) {
      const now = box.id ? containerCounters(box.id, clock()) : null;
      if (!now) continue;
      next.set(box.id!, now);
      Object.assign(box, containerUsage(counted.get(box.id!), now, memTotal));
    }
    counted = next;
    return boxes;
  }, clock, "map-machines containers");
  const holders = devices.map((d) => behind(EVERY.holder, async () => {
    const r = await ask(`holder of ${d.id}`, ["sh", "-c", d.holder], DEADLINE.holder); // the owner's own command from config.json
    return [d.id, r?.out.trim().split("\n")[0].slice(0, 80) ?? ""] as const;
  }, clock, `map-machines holder ${d.id}`));
  const tailscale = behind(EVERY.tailscale, async () => {
    if (!Bun.which("tailscale")) return false;
    return !!(await ask("tailscale", ["tailscale", "status", "--json"], DEADLINE.tailscale))?.out.includes('"BackendState": "Running"');
  }, clock, "map-machines tailscale");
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
      held: new Map(holders.flatMap((h) => { const v = h.get(); return v?.[1] ? [[v[0], v[1]] as [string, string]] : []; })),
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
type Out = { objects: Omit<MapObject, "weight">[]; links: MapLink[] };
export function machineMap(snap: Snapshot, devices: readonly DeviceDef[], roots: readonly { hub: string; root: string }[], chats: ReadonlySet<string>): Out {
  const out: Out = { objects: [], links: [] };
  const local = `machine:${snap.machines[0].def.id}`;
  for (const { def, up, use } of snap.machines) {
    const shares = [use.load, use.cpu, use.mem].filter((v): v is number => v !== undefined), load = shares.length ? Math.max(...shares) : undefined, rows = usageRows(use);
    out.objects.push({
      id: `machine:${def.id}`, kind: "machine", label: def.label || def.id, icon: def.icon || "server",
      ...(up === false ? { status: "off" as const, dim: true } : {}), ...(load === undefined ? {} : { load: Math.round(load * 100) / 100 }),
      ...(rows.length ? { detail: { rows } } : {}),
    });
  }
  // one of a listed project is its own object, and the busiest of the others; a host runs dozens, the rest is one
  const boxes = snap.containers.map((c) => ({ c, hub: hubOfContainer(c, roots) })).sort((x, y) => Number(!!y.hub) - Number(!!x.hub) || (y.c.cpu ?? 0) - (x.c.cpu ?? 0));
  const own = boxes.filter((b) => b.hub).length + CONTAINERS_SHOWN; // sorted: those of a project, then the busiest
  for (const { c, hub } of boxes.slice(0, own)) {
    out.objects.push({ id: `container:${c.name}`, kind: "container", label: c.name, group: hub ?? local, ...(c.cpu === undefined && c.mem === undefined ? {} : { load: Math.round(Math.min(1, Math.max(c.cpu ?? 0, c.mem ?? 0)) * 100) / 100 }), ...(c.cpu === undefined ? {} : { sub: `CPU ${Math.round(c.cpu * 100)}%` }) });
  }
  const rest = boxes.slice(own).map((b) => b.c.name);
  if (rest.length) out.objects.push({ id: "containers:rest", kind: "container-stack", label: "Containers", sub: String(rest.length), group: local, detail: { lines: stackLines(rest) } });
  for (const p of snap.procs) {
    const chat = p.chat && chats.has(p.chat) ? p.chat : undefined;
    out.objects.push({ id: `process:${p.pid}`, kind: "process", label: p.name, sub: `CPU ${Math.round(p.cpu * 100)}%`, group: local });
    if (chat) out.links.push({ from: chat, to: `process:${p.pid}`, kind: "runs" });
  }
  for (const d of devices) {
    const chat = snap.held.get(d.id);
    out.objects.push({ id: `device:${d.id}`, kind: "device", label: d.label || d.id, icon: d.icon, group: local });
    if (chat && chats.has(chat)) out.links.push({ from: chat, to: `device:${d.id}`, kind: "holds" });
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
