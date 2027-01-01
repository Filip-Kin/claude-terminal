// What is read from another machine over one ssh call: its counters, processes and containers. The command
// is built from constants and a random mark only (never from config text), and what comes back is data.

// #region the command
// Every section starts with the mark, which nothing on the machine can know, and every line of a file
// starts with its path (put there by grep): a command line or a container's name cannot pass for either.
const DOCKER_DIRS = [
  "/sys/fs/cgroup/system.slice/docker-*.scope",
  "/sys/fs/cgroup/docker/*",
  "/sys/fs/cgroup/user.slice/user-*.slice/user@*.service/app.slice/docker-*.scope",
];
const COUNTER_FILES = DOCKER_DIRS.flatMap((d) => ["cpu.stat", "memory.current", "memory.stat", "memory.max"].map((f) => `${d}/${f}`)).join(" ");
const CMD_BYTES = 1000; // of each line of a command line, its path included

// `twice`: nothing recent to compare with, so the counters are read a second time, one second later.
export function remoteCommand(mark: string, procFiles: string, twice: boolean): string {
  if (!/^[0-9a-z-]+$/i.test(mark)) throw new Error("mark");
  const script = [
    "export LC_ALL=C",
    `s() { echo "@@${mark} $1"; }`,
    `r() { s time; cat /proc/uptime; s proc; cat ${procFiles}; s stat; grep -aH '' /proc/[0-9]*/stat; s box; grep -H -E '^(usage_usec|inactive_file) |^([0-9]+|max)$' ${COUNTER_FILES}; }`,
    ...(twice ? ["r", "sleep 1"] : []),
    "r",
    "s self; echo $$",
    `s cmd; grep -aH '' /proc/[0-9]*/cmdline | cut -b1-${CMD_BYTES}`,
    "s cgroup; grep -H '' /proc/[0-9]*/cgroup",
    "s cwd; find /proc/[0-9]*/cwd -maxdepth 0 -printf '%p\\0%l\\0'; echo",
    "s ps; timeout 4 docker ps --no-trunc --format '{{.ID}} {{.Names}}'",
    "exit 0",
  ].join("\n");
  return `exec sh -c '${script.replace(/'/g, `'\\''`)}'`; // whatever the login shell is
}
// #endregion

// #region the answer
export type BoxRead = { cpuUsec?: number; current?: number; inactive?: number; max?: number };
export type Reading = { at: number; proc: string; stats: Map<number, string>; boxes: Map<string, BoxRead> };
export type Answer = {
  readings: Reading[]; // one, or two a second apart
  self: number; // the pid of the shell that ran the probe
  cmd: Map<number, string>; cgroup: Map<number, string>; cwd: Map<number, string>;
  names: Map<string, string>; // container id -> name; empty where docker may not be asked
};

// The lines of `grep -H` on /proc/<pid>/<file>, one text per pid.
function perPid(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("/proc/")) continue;
    const slash = line.indexOf("/", 6), colon = line.indexOf(":", slash), pid = Number(line.slice(6, slash));
    if (slash < 0 || colon < 0 || !Number.isInteger(pid)) continue;
    const had = out.get(pid), part = line.slice(colon + 1);
    out.set(pid, had === undefined ? part : `${had}\n${part}`);
  }
  return out;
}
function boxesOf(text: string): Map<string, BoxRead> {
  const out = new Map<string, BoxRead>();
  for (const line of text.split("\n")) {
    const m = /\/(?:docker-([0-9a-f]{64})\.scope|docker\/([0-9a-f]{64}))\/(cpu\.stat|memory\.current|memory\.stat|memory\.max):(.*)$/.exec(line);
    if (!m) continue;
    const id = m[1] ?? m[2], value = m[4], box = out.get(id) ?? {};
    out.set(id, box);
    if (m[3] === "cpu.stat") box.cpuUsec = Number(value.split(" ")[1]);
    else if (m[3] === "memory.stat") box.inactive = Number(value.split(" ")[1]);
    else if (m[3] === "memory.current") box.current = Number(value);
    else if (value !== "max") box.max = Number(value);
  }
  return out;
}
// null: not the answer of this command (no /proc, another shell).
export function parseAnswer(text: string, mark: string): Answer | null {
  const out: Answer = { readings: [], self: 0, cmd: new Map(), cgroup: new Map(), cwd: new Map(), names: new Map() };
  for (const part of `\n${text}`.split(`\n@@${mark} `).slice(1)) {
    const end = part.indexOf("\n"), name = end < 0 ? part : part.slice(0, end), body = end < 0 ? "" : part.slice(end + 1);
    const now = out.readings.at(-1);
    if (name === "time") out.readings.push({ at: Number(body.split(" ")[0]) * 1000, proc: "", stats: new Map(), boxes: new Map() });
    else if (name === "proc" && now) now.proc = body;
    else if (name === "stat" && now) now.stats = perPid(body);
    else if (name === "box" && now) now.boxes = boxesOf(body);
    else if (name === "self") out.self = Number(body.trim()) || 0;
    else if (name === "cmd") out.cmd = perPid(body);
    else if (name === "cgroup") out.cgroup = perPid(body);
    else if (name === "cwd") {
      const f = body.split("\0");
      for (let i = 0; i + 1 < f.length; i += 2) { const pid = /^\/proc\/(\d+)\/cwd$/.exec(f[i].replace(/^\n/, ""))?.[1]; if (pid && f[i + 1]) out.cwd.set(Number(pid), f[i + 1].replace(/ \(deleted\)$/, "")); }
    } else if (name === "ps") {
      for (const line of body.split("\n")) { const m = /^([0-9a-f]{64}) (\S+)$/.exec(line); if (m) out.names.set(m[1], m[2]); }
    }
  }
  return out.readings.length && out.readings[0].proc ? out : null;
}
// #endregion
