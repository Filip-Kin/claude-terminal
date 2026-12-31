// Machines, networks, containers, processes and devices for the chat map. This host is read from /proc,
// others as config.json `machines` says, devices as `devices` says. Nothing here names a machine or a
// device: with no config the map gets this host and what runs on it. Probes run behind the polls, only
// while someone asks, at most every FRESH_MS.
import { existsSync, readdirSync, readFileSync } from "fs";
import { hostname, networkInterfaces } from "os";
import { basename, sep } from "path";
import { stackLines, type MapLink, type MapObject } from "./app/map-model.ts";

export type MachineDef = { id: string; label?: string; icon?: string; probe?: { ssh?: string; url?: string } }; // no probe: this host
export type DeviceDef = { id: string; label?: string; icon?: string; holder: string }; // holder prints a chat id, or nothing
export type MapHosts = { machines?: MachineDef[]; devices?: DeviceDef[] };

const TOP_STAYS_MS = 120_000, TOP_MAX = 8, FRESH_MS = 15_000, PROBE_TIMEOUT_MS = 8000, TOP_PROCS = 5, PER_CHAT = 5, CONTAINERS_SHOWN = 8;
const LOCAL = "machine:local";

// #region pure: counters
export type Sample = { at: number; busy: number; total: number; memUsed: number; memTotal: number; disk: number; net: number };
export type Usage = { cpu?: number; mem?: number; disk?: number; net?: number }; // cpu, mem 0..1; disk, net bytes/s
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
// The program and the file it runs, never the whole command line: an argument can be a secret.
export function procName(args: readonly string[]): string {
  if (!args.length) return "";
  const head = basename(args[0].split(" ")[0]);
  const file = /^(bun|node|python3?|uv|deno|ruby|bash|sh|zsh|linker(64)?)$/.test(head) ? args.slice(1).find((a) => !a.startsWith("-") && !a.includes("=") && !a.includes(" ")) : undefined;
  return (file && /[./]/.test(file) ? `${head} ${basename(file)}` : file && /^(run|test|build)$/.test(file) ? `${head} ${file}` : head).slice(0, 40);
}
// Children every session has (MCP servers, the CLI's helpers, the shell around a command): not what it runs.
const NOISE = /mcp|modelcontextprotocol|claude-agent-sdk|node_modules\/\.bin|shell-snapshots|(^|\/)(rg|sleep|ps)( |$)|claude-agents/i;
const SHELL = /(^|\/)((ba|z|da)?sh|sudo|timeout|env|nice|flock|setsid)( |$)/; // wraps a command
export function ownedProcs(procs: readonly Proc[], sessions: ReadonlyMap<number, string>): Map<number, string> {
  const kids = new Map<number, Proc[]>();
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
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

// #region pure: containers, networks
export type Container = { name: string; dir: string; mounts?: string[]; cpu?: number; mem?: number };
// `docker ps` as name, compose working dir, mounts (untruncated); `docker stats` as name, cpu%, mem%.
export function parseContainers(ps: string, stats: string): Container[] {
  const used = new Map(stats.split("\n").map((l) => l.split("\t")).filter((f) => f.length === 3).map(([name, cpu, mem]) => [name, { cpu: parseFloat(cpu) / 100, mem: parseFloat(mem) / 100 }]));
  return ps.split("\n").filter((l) => l.trim()).map((l) => { const [name, dir = "", mounts = ""] = l.split("\t"), paths = mounts.split(",").filter((m) => m.startsWith("/")); return { name, dir, ...(paths.length ? { mounts: paths } : {}), ...used.get(name) }; });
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
    machines: list<MachineDef>(raw?.machines, (m) => !m.probe?.ssh?.startsWith("-")), // else ssh reads it as an option
    devices: list<DeviceDef>(raw?.devices, (d) => typeof d.holder === "string" && !!d.holder.trim()),
  };
}
// #endregion

// #region reading
async function run(cmd: string[]): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: PROBE_TIMEOUT_MS });
  const out = await new Response(p.stdout).text();
  return { code: await p.exited, out };
}
function readProcs(): Proc[] {
  const out: Proc[] = [];
  let names: string[] = [];
  try { names = readdirSync("/proc"); } catch (e) { console.error("[map-machines] /proc:", (e as Error).message); }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try { out.push(parseStat(Number(name), readFileSync(`/proc/${name}/stat`, "utf8"), readFileSync(`/proc/${name}/cmdline`, "utf8"))); }
    catch (e) { if (!["ENOENT", "ESRCH", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) console.error(`[map-machines] process ${name}:`, (e as Error).message); } // ended while read
  }
  return out;
}
// pid -> chat, of the sessions whose process still is the one that wrote the file (as claude-agents does).
function readSessions(dir: string, procs: readonly Proc[]): Map<number, string> {
  const start = new Map(procs.map((p) => [p.pid, p.start])), out = new Map<number, string>();
  if (!existsSync(dir)) return out;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const s = JSON.parse(readFileSync(`${dir}/${file}`, "utf8")) as { pid?: number; sessionId?: string; procStart?: string | number };
      if (s.pid && s.sessionId && start.has(s.pid) && (!s.procStart || String(s.procStart) === start.get(s.pid))) out.set(s.pid, s.sessionId);
    } catch (e) { console.error(`[map-machines] session ${file}:`, (e as Error).message); }
  }
  return out;
}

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

export function machineStore(config: MapHosts | undefined, o: { sessionsDir: string; clock?: () => number }) {
  const { machines, devices } = hostsOf(config), clock = o.clock ?? Date.now;
  const here = machines.find((m) => !m.probe) ?? { id: "local", label: hostname() };
  const defs = [here, ...machines.filter((m) => m.probe && m.id !== here.id)];
  const samples = new Map<string, Sample>();
  let ticks = new Map<number, number>(), ticksAt = 0;
  const seenTop = new Map<number, number>(); // pid -> when it last was among the busiest
  let snap: Snapshot | null = null, at = 0, busy: Promise<void> | null = null;

  const measure = (id: string, text: string): Usage | null => {
    const now = parseProc(text, clock());
    if (!now) return null;
    const use = usage(samples.get(id), now);
    samples.set(id, now);
    return use;
  };
  const probe = async (def: MachineDef): Promise<Machine> => {
    try {
      if (!def.probe) return { def, up: true, use: measure(def.id, PROC_FILES.split(" ").map((f) => (existsSync(f) ? readFileSync(f, "utf8") : "")).join("\n")) ?? {} };
      if (def.probe.ssh) {
        const r = await run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", def.probe.ssh, `cat ${PROC_FILES}`]);
        const use = measure(def.id, r.out);
        return { def, up: r.code !== 255 && (r.code === 0 || !!use), use: use ?? {} }; // 255: ssh itself failed
      }
      const res = await fetch(def.probe.url ?? "", { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "manual" });
      return { def, up: res.status < 500, use: {} };
    } catch (e) { console.error(`[map-machines] ${def.id} not reached:`, (e as Error).message); return { def, up: false, use: {} }; }
  };
  const containers = async (): Promise<Container[]> => {
    if (!Bun.which("docker")) return [];
    const [ps, stats] = await Promise.all([
      run(["docker", "ps", "--no-trunc", "--format", '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Mounts}}']),
      run(["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemPerc}}"]),
    ]);
    return ps.code === 0 ? parseContainers(ps.out, stats.code === 0 ? stats.out : "") : [];
  };
  const processes = (): Running[] => {
    const procs = readProcs(), now = clock(), sessions = readSessions(o.sessionsDir, procs), owned = ownedProcs(procs, sessions);
    const span = (now - ticksAt) / 1000;
    // Linux counts 100 ticks a second
    const cpu = (p: Proc) => (ticksAt && span > 0 && ticks.has(p.pid) ? Math.max(0, p.ticks - ticks.get(p.pid)!) / 100 / span : 0);
    const all = procs.filter((p) => p.args.length).map((p) => ({ pid: p.pid, name: procName(p.args), cpu: cpu(p), ...(owned.has(p.pid) ? { chat: owned.get(p.pid)! } : {}) }));
    ticks = new Map(procs.map((p) => [p.pid, p.ticks])); ticksAt = now;
    for (const p of all.filter((p) => !p.chat && p.cpu > 0.01).sort((a, b) => b.cpu - a.cpu).slice(0, TOP_PROCS)) seenTop.set(p.pid, now);
    for (const [pid, last] of seenTop) if (now - last > TOP_STAYS_MS || !ticks.has(pid)) seenTop.delete(pid);
    const top = all.filter((p) => !p.chat && seenTop.has(p.pid)).sort((a, b) => b.cpu - a.cpu).slice(0, TOP_MAX);
    return [...all.filter((p) => p.chat), ...top];
  };
  const holders = async (): Promise<Map<string, string>> => new Map((await Promise.all(devices.map(async (d): Promise<[string, string]> => {
    try { const r = await run(["sh", "-c", d.holder]); return [d.id, r.code === 0 ? r.out.trim().split("\n")[0] : ""]; }
    catch (e) { console.error(`[map-machines] holder of ${d.id}:`, (e as Error).message); return [d.id, ""]; }
  }))).filter(([, chat]) => chat));

  const refresh = async () => {
    const [seen, boxes, held, tailscale] = await Promise.all([
      Promise.all(defs.map(probe)), containers(), holders(),
      Bun.which("tailscale") ? run(["tailscale", "status", "--json"]).then((r) => r.code === 0 && r.out.includes('"BackendState": "Running"')) : false,
    ]);
    snap = { machines: seen, containers: boxes, procs: processes(), held, tailscale, lan: lanOf(networkInterfaces()) };
  };
  const read = (): { snap: Snapshot | null; done: Promise<void> | null } => {
    if (!busy && clock() - at >= FRESH_MS) busy = refresh().catch((e) => console.error("[map-machines] not read:", e)).finally(() => { at = clock(); busy = null; });
    return { snap, done: busy };
  };
  return { read, devices, peek: () => snap };
}
// #endregion

// #region objects
type Out = { objects: Omit<MapObject, "weight">[]; links: MapLink[] };
export function machineMap(snap: Snapshot, devices: readonly DeviceDef[], roots: readonly { hub: string; root: string }[], chats: ReadonlySet<string>): Out {
  const out: Out = { objects: [], links: [] };
  const local = `machine:${snap.machines[0].def.id}`;
  for (const { def, up, use } of snap.machines) {
    const load = use.cpu === undefined && use.mem === undefined ? undefined : Math.max(use.cpu ?? 0, use.mem ?? 0), rows = usageRows(use);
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
    out.objects.push({ id: `container:${c.name}`, kind: "container", label: c.name, group: hub ?? local, ...(c.cpu === undefined ? {} : { load: Math.round(Math.max(c.cpu, c.mem ?? 0) * 100) / 100, sub: `CPU ${Math.round(c.cpu * 100)}%` }) });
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
  const wire = (id: string, label: string, members: Machine[]) => {
    out.objects.push({ id, kind: "network", label, icon: "network" });
    for (const m of members) out.links.push({ from: id, to: `machine:${m.def.id}`, kind: "net" });
  };
  if (snap.tailscale) wire("network:tailscale", "Tailscale", snap.machines);
  const lan = snap.lan;
  if (lan) wire("network:lan", "LAN", snap.machines.filter((m, i) => i === 0 || sameSubnet(lan.address, hostOf(m.def), lan.netmask)));
  return out;
}
// #endregion
