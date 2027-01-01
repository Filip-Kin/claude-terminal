// What is read from another machine over one ssh call: its counters, processes and containers. The command
// is built from constants, a random mark and numbers only (never from config text), and what comes back is data.
// It is filtered there: of the processes, only the ones that may be shown come back with their command lines.

// #region the command
// Every section starts with the mark, which nothing on the machine can know: a command line or a
// container's name cannot pass for a section.
const DOCKER_DIRS = [
  "sys/fs/cgroup/system.slice/docker-*.scope",
  "sys/fs/cgroup/docker/*",
  "sys/fs/cgroup/user.slice/user-*.slice/user@*.service/app.slice/docker-*.scope",
];
const COUNTER_FILES = DOCKER_DIRS.flatMap((d) => ["cpu.stat", "memory.current", "memory.stat", "memory.max"].map((f) => `${d}/${f}`)).join(" ");
const CMD_BYTES = 1000; // of each line of a command line, its path included
const CANDIDATES = 15; // the busiest since the reading before, of those outside containers
const TICKS_MAX = 5000;
// Of /proc/stat, meminfo, diskstats and net/dev: the lines that are read, without the virtual interfaces.
const PROC_LINES = "^(cpu |btime |MemTotal:|MemAvailable:)|^ *[0-9]+ +[0-9]+ (sd[a-z]+|nvme[0-9]+n[0-9]+|vd[a-z]+|mmcblk[0-9]+) |^ *[^ :]+: *[0-9]+ +[0-9]+ ";
const VIRTUAL_LINES = "^ *(lo|veth|br-|docker|virbr|tailscale|tun|wg)";
const BOXED = "(docker|libpod|crio|cri-containerd)[-/]|/lxc[./]|kubepods|machine\\.slice/"; // as containerOf

// One line per container: short id, CPU µs, memory, cache that can be freed, limit.
const AWK_BOXES = `{ c = index($0, ":"); n = split(substr($0, 1, c - 1), p, "/"); v = substr($0, c + 1); id = p[n - 1]; sub(/^docker-/, "", id); sub(/[.]scope$/, "", id); id = substr(id, 1, 12); all[id] = 1
if (p[n] == "cpu.stat") { split(v, w, " "); cpu[id] = w[2] } else if (p[n] == "memory.stat") { split(v, w, " "); cache[id] = w[2] } else if (p[n] == "memory.current") cur[id] = v; else max[id] = v }
END { for (id in all) print id, cpu[id], cur[id], cache[id] + 0, max[id] }`;
// From the stat files: the CPU ticks of every process outside a container (kernel threads and this probe
// not), and the whole lines of the busiest since `prev`, of those in `keep`, and of their parents.
const AWK_PROCS = `BEGIN { n = split(prev, a, ","); for (i = 1; i <= n; i++) { split(a[i], b, ":"); was[b[1]] = b[2] }
n = split(boxed, a, " "); for (i = 1; i <= n; i++) { split(a[i], b, "/"); box[b[2]] = 1 }
n = split(keep, a, " "); for (i = 1; i <= n; i++) want[a[i]] = 1 }
{ c = index($0, ":"); split(substr($0, 1, c - 1), p, "/"); rest = substr($0, c + 1)
if (match(rest, /.*[)] /)) { split(substr(rest, RLENGTH + 1), f, " "); up[p[2]] = f[2]; ticks[p[2]] = f[12] + f[13]; line[p[2]] = $0 } }
END { for (at = self; at > 1 && !(at in probe); at = up[at]) probe[at] = 1
list = ""; for (pid in ticks) { if (pid in box || pid in probe || up[pid] == self || pid == 2 || up[pid] == 2) continue; list = list pid ":" ticks[pid] ","; if (pid in was && ticks[pid] > was[pid]) did[pid] = ticks[pid] - was[pid] }
print "ticks=" list
for (i = 0; i < ${CANDIDATES}; i++) { best = ""; for (pid in did) if (best == "" || did[pid] > did[best]) best = pid; if (best == "") break; want[best] = 1; delete did[best] }
for (pid in want) if (pid in line && !(pid in box)) { show[pid] = 1; at = up[pid]; for (i = 0; i < 2 && at > 1; i++) { show[at] = 1; at = up[at] } }
ids = ""; for (pid in show) if (pid in line) ids = ids " " pid
print "pids=" ids
for (pid in show) if (pid in line) print line[pid] }`;
// The first process of each container: what names it where docker may not be asked.
const AWK_FIRST = `{ split($0, p, "/"); if (match($0, /docker[-/][0-9a-f]+/)) { id = substr($0, RSTART + 7, 12); if (!(id in low) || p[2] + 0 < low[id]) low[id] = p[2] + 0 } }
END { for (id in low) print id, low[id] }`;
const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// The reading before this one: CPU ticks by pid, and the processes shown from it.
export type Previous = { ticks: ReadonlyMap<number, number>; keep: readonly number[] };
// `previous` null: nothing recent to compare with, so there is a second reading, one second after the first.
export function remoteCommand(mark: string, procFiles: string, previous: Previous | null): string {
  if (!/^[0-9a-z-]+$/i.test(mark)) throw new Error("mark");
  const count = (v: number) => (Number.isInteger(v) && v >= 0 ? v : 0);
  const ticks = [...(previous?.ticks ?? [])].slice(0, TICKS_MAX).map(([pid, t]) => `${count(pid)}:${count(t)}`).join(",");
  const script = [
    "export LC_ALL=C",
    "cd /",
    `PREV='${ticks}'`,
    `KEEP='${(previous?.keep ?? []).map(count).join(" ")}'`,
    `s() { echo "@@${mark} $1"; }`,
    "r() {",
    "s time; cat proc/uptime",
    `s proc; cat ${procFiles.replace(/(^| )\//g, "$1")} | grep -E ${quoted(PROC_LINES)} | grep -vE ${quoted(VIRTUAL_LINES)}`,
    `s box; grep -H -E '^(usage_usec|inactive_file) |^([0-9]+|max)$' ${COUNTER_FILES} | awk ${quoted(AWK_BOXES)}`,
    `B=$(echo $(grep -lE ${quoted(BOXED)} proc/[0-9]*/cgroup))`,
    `A=$(grep -aH '' proc/[0-9]*/stat | awk -v prev="$PREV" -v keep="$KEEP" -v boxed="$B" -v self=$$ ${quoted(AWK_PROCS)})`,
    `T=$(printf '%s\\n' "$A" | sed -n 's/^ticks=//p')`,
    `s ticks; printf '%s\\n' "$T"`,
    "}",
    ...(previous ? [] : ["r", "PREV=$T", "sleep 1"]),
    "r",
    `s stat; printf '%s\\n' "$A" | grep '^proc/'`,
    `P=$(printf '%s\\n' "$A" | sed -n 's/^pids=//p')`,
    `D=$(timeout 4 docker ps --format '{{.ID}} {{.Names}}\t{{.Label "coolify.resourceName"}}\t{{.Label "coolify.projectName"}}')`,
    `s ps; printf '%s\\n' "$D"`,
    `if [ -z "$D" ]; then N=$(grep -H -E 'docker[-/][0-9a-f]{64}' proc/[0-9]*/cgroup | awk ${quoted(AWK_FIRST)}); s first; printf '%s\\n' "$N"; P="$P $(echo $(printf '%s\\n' "$N" | cut -d' ' -f2))"; fi`,
    `F=; W=; for p in $P; do F="$F proc/$p/cmdline"; W="$W proc/$p/cwd"; done`,
    `s cmd; grep -aH '' /dev/null $F | cut -b1-${CMD_BYTES}`,
    `s cwd; [ -n "$W" ] && find $W -maxdepth 0 -printf '%p\\0%l\\0'; echo`,
    "exit 0",
  ].join("\n");
  return `exec sh -c ${quoted(script)}`; // whatever the login shell is
}
// #endregion

// #region the answer
export type BoxRead = { cpuUsec?: number; current?: number; inactive: number; max?: number };
export type Reading = { at: number; proc: string; ticks: Map<number, number>; boxes: Map<string, BoxRead> }; // boxes by short id
export type Named = { name: string; resource?: string; project?: string };
export type Answer = {
  readings: Reading[]; // one, or two a second apart
  stats: Map<number, string>; cmd: Map<number, string>; cwd: Map<number, string>; // of the processes that may be shown
  names: Map<string, Named>; // container id -> what docker calls it; empty where docker may not be asked
  first: Map<string, number>; // then: container id -> its first process
};

// The lines of `grep -H` on proc/<pid>/<file>, one text per pid.
function perPid(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("proc/")) continue;
    const slash = line.indexOf("/", 5), colon = line.indexOf(":", slash), pid = Number(line.slice(5, slash));
    if (slash < 0 || colon < 0 || !Number.isInteger(pid)) continue;
    const had = out.get(pid), part = line.slice(colon + 1);
    out.set(pid, had === undefined ? part : `${had}\n${part}`);
  }
  return out;
}
function boxesOf(text: string): Map<string, BoxRead> {
  const out = new Map<string, BoxRead>();
  for (const line of text.split("\n")) {
    const [id, cpu, current, inactive, max] = line.split(" ");
    if (!/^[0-9a-f]{12}$/.test(id)) continue;
    out.set(id, { ...(cpu ? { cpuUsec: Number(cpu) } : {}), ...(current ? { current: Number(current) } : {}), inactive: Number(inactive) || 0, ...(Number(max) > 0 ? { max: Number(max) } : {}) });
  }
  return out;
}
// null: not the answer of this command (no /proc, another shell).
export function parseAnswer(text: string, mark: string): Answer | null {
  const out: Answer = { readings: [], stats: new Map(), cmd: new Map(), cwd: new Map(), names: new Map(), first: new Map() };
  for (const part of `\n${text}`.split(`\n@@${mark} `).slice(1)) {
    const end = part.indexOf("\n"), name = end < 0 ? part : part.slice(0, end), body = end < 0 ? "" : part.slice(end + 1);
    const now = out.readings.at(-1);
    if (name === "time") out.readings.push({ at: Number(body.split(" ")[0]) * 1000, proc: "", ticks: new Map(), boxes: new Map() });
    else if (name === "proc" && now) now.proc = body;
    else if (name === "box" && now) now.boxes = boxesOf(body);
    else if (name === "ticks" && now) now.ticks = new Map(body.trim().split(",").filter(Boolean).map((e) => e.split(":").map(Number) as [number, number]));
    else if (name === "stat") out.stats = perPid(body);
    else if (name === "cmd") out.cmd = perPid(body);
    else if (name === "cwd") {
      const f = body.split("\0");
      for (let i = 0; i + 1 < f.length; i += 2) { const pid = /^proc\/(\d+)\/cwd$/.exec(f[i].replace(/^\n/, ""))?.[1]; if (pid && f[i + 1]) out.cwd.set(Number(pid), f[i + 1].replace(/ \(deleted\)$/, "")); }
    } else if (name === "ps") {
      for (const line of body.split("\n")) {
        const [head, resource, project] = line.split("\t"), m = /^([0-9a-f]{12}) (\S+)$/.exec(head);
        if (m) out.names.set(m[1], { name: m[2], ...(resource ? { resource: resource.slice(0, 80) } : {}), ...(project ? { project: project.slice(0, 80) } : {}) });
      }
    } else if (name === "first") {
      for (const line of body.split("\n")) { const m = /^([0-9a-f]{12}) (\d+)$/.exec(line); if (m) out.first.set(m[1], Number(m[2])); }
    }
  }
  return out.readings.length && out.readings[0].proc ? out : null;
}
// #endregion
