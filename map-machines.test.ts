import { test, expect, afterAll } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

const tmp = tmpTracker();
afterAll(tmp.clean);
import { resolveChats, hostsOf, hubOfContainer, hubOfDir, lanOf, machineMap, machineStore, ownedProcs, parseContainers, parseProc, parseStat, remoteReader, deviceState, programOf, scrubbed, described, sameSubnet, usage, usageRows, type Snapshot } from "./map-machines";
import { parseAnswer, remoteCommand } from "./map-remote";
import { runCommand } from "./map-run";

const proc = (busy: number, idle: number, disk: number, rx: number) => `cpu  ${busy} 0 0 ${idle} 0 0 0 0\nMemTotal: 1000 kB\nMemAvailable: 250 kB\n   8 0 sda 1 0 ${disk} 0 1 0 0 0\n   8 1 sda1 1 0 999 0 1 0 999 0\n  eth0: ${rx} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n    lo: 500 0 0 0 0 0 0 0 500 0 0 0 0 0 0 0\n`;

test("usage between two readings of /proc; whole disks and real interfaces only", () => {
  const a = parseProc(proc(100, 900, 0, 0), 0)!, b = parseProc(proc(200, 1000, 2000, 3_000_000), 1000)!;
  expect(usage(a, b)).toEqual({ mem: 0.75, cpu: 0.5, disk: 1_024_000, net: 3_000_000 });
  expect(usage(undefined, a)).toEqual({ mem: 0.75 });
  expect(usageRows(usage(a, b)).map((r) => r.value)).toEqual(["50%", "75%", "1.0 MB/s", "3.0 MB/s"]);
  expect(parseProc("", 0)).toBeNull();
});

test("a chat's processes: what runs under its shell, no helpers, no arguments in the name", () => {
  const p = (pid: number, ppid: number, ...args: string[]) => ({ pid, ppid, ticks: 0, start: "1", args });
  const procs = [p(1, 0, "claude"), p(2, 1, "bun", "/x/mcp-bridge.ts"), p(3, 1, "/bin/bash", "-c", "uv run x"), p(4, 3, "python3", "/a/train.py", "--token=abc")];
  expect([...ownedProcs(procs, new Map([[1, "chat"]]))]).toEqual([[4, "chat"]]);
  expect(programOf(procs[3].args).name).toBe("train.py");
  expect(programOf(["curl", "-H", "Authorization: x"]).name).toBe("curl");
  expect(programOf(["/system/bin/linker64", "/data/app/x/libgame.so"]).name).toBe("libgame.so");
  expect(parseStat(7, "7 (a b) S 1 0 0 0 0 0 0 0 0 0 5 6 0 0 0 0 0 0 99 0", "a\0b\0")).toEqual({ pid: 7, ppid: 1, ticks: 11, start: "99", args: ["a", "b"] });
});

test("containers, their project, the local subnet, and config entries that cannot be used", () => {
  const id = "ab".repeat(32);
  expect(parseContainers(`a\t/p/x\t\t${id}\nb\t\n`)).toEqual([{ name: "a", dir: "/p/x", id }, { name: "b", dir: "" }]);
  expect(hubOfDir("/p/x/y", [{ hub: "h1", root: "/p" }, { hub: "h2", root: "/p/x" }])).toBe("h2");
  expect(hubOfDir("/px", [{ hub: "h1", root: "/p" }])).toBeNull();
  const run = parseContainers("g\t\t/home/u/g/.claude/x,/var/x,/home/u/g/data,vol\n")[0];
  expect([run.mounts, hubOfContainer(run, [{ hub: "guest", root: "/home/u/g" }])]).toEqual([["/home/u/g/.claude/x", "/var/x", "/home/u/g/data"], "guest"]);
  const lan = lanOf({ docker0: [{ address: "172.17.0.1", netmask: "255.255.0.0", family: "IPv4", internal: false, mac: "", cidr: null }], eth0: [{ address: "192.168.1.2", netmask: "255.255.255.0", family: "IPv4", internal: false, mac: "", cidr: null }] });
  expect(lan?.address).toBe("192.168.1.2");
  expect(sameSubnet(lan!.address, "192.168.1.9", lan!.netmask) && !sameSubnet(lan!.address, "example.com", lan!.netmask)).toBe(true);
  expect(hostsOf(undefined)).toEqual({ machines: [], devices: [] });
  expect(hostsOf({ machines: [{ id: "a", probe: { ssh: "-oProxyCommand=x" } }, { id: "b" }], devices: [{ id: "d", holder: " " }] })).toEqual({ machines: [{ id: "b" }], devices: [] });
});

test("objects and wires; an unreachable machine is off; a device is wired to the chat that holds it", () => {
  const snap: Snapshot = {
    machines: [{ def: { id: "local", label: "box" }, up: true, use: { cpu: 0.2, mem: 0.6 } }, { def: { id: "pi", probe: { ssh: "u@192.168.1.9" } }, up: false, use: {} }],
    containers: [{ name: "web", dir: "/p" }, { name: "db", dir: "" }], procs: [{ pid: 5, name: "bun test", cpu: 0.5, chat: "c" }],
    held: new Map([["cam", "c"]]), tailscale: true, lan: { address: "192.168.1.2", netmask: "255.255.255.0" },
  };
  const out = machineMap(snap, [{ id: "cam", holder: "x" }], [{ hub: "project:p", root: "/p" }], new Set(["c"]));
  const by = new Map(out.objects.map((o) => [o.id, o]));
  expect(by.get("machine:local")).toMatchObject({ label: "box", load: 0.6 });
  expect(by.get("machine:pi")).toMatchObject({ status: "off", dim: true });
  expect([by.get("container:web")?.group, by.get("container:db")?.group]).toEqual(["project:p", "machine:local"]);
  expect(out.links.map((l) => `${l.from}>${l.to}:${l.kind}`).sort()).toEqual(["c>device:cam:holds", "c>process:5:runs", "network:lan>machine:local:net", "network:lan>machine:pi:net", "network:tailscale>machine:local:net", "network:tailscale>machine:pi:net"]);
});

test("a host's many containers: the listed projects' and the busiest, the rest is one stack", () => {
  const containers = Array.from({ length: 30 }, (_, i) => ({ name: "c" + i, dir: i === 29 ? "/p" : "", cpu: i / 100 }));
  const snap: Snapshot = { machines: [{ def: { id: "local" }, up: true, use: {} }], containers, procs: [], held: new Map(), tailscale: false, lan: null };
  const out = machineMap(snap, [], [{ hub: "project:p", root: "/p" }], new Set()).objects;
  expect(out.filter((o) => o.kind === "container").map((o) => o.label)).toEqual(["c29", "c28", "c27", "c26", "c25", "c24", "c23", "c22", "c21"]);
  expect(out.find((o) => o.kind === "container-stack")).toMatchObject({ sub: "21", group: "machine:local" });
});

test("no config: this host is read, nothing else is asked for", async () => {
  const store = machineStore(undefined, { sessionsDir: "/nonexistent" });
  await store.read().done;
  expect(store.peek()?.machines.length).toBe(1);
  expect(store.peek()?.held.size).toBe(0);
}, 20_000);

test("a python process says its script, project, folder and chat", () => {
  const p = (pid: number, ppid: number, ...args: string[]) => ({ pid, ppid, ticks: 0, start: "500", args });
  const all = new Map([p(1, 0, ".venv/bin/python", "-u", "gate.py", "--force"), p(2, 1, "/p/bot/.venv/bin/python", "-c", "from multiprocessing.spawn import spawn_main", "--multiprocessing-fork"), p(3, 0, "python3")].map((x) => [x.pid, x]));
  const run = (pid: number, cwd: string | null) => ({ pid, cpu: 0.68, ...described(all.get(pid)!, all, cwd, 1_000_000) });
  expect(run(1, "/p/bot-wt/lock")).toMatchObject({ name: "gate.py", script: "/p/bot-wt/lock/gate.py", started: 1_005_000 });
  expect(run(2, "/p/bot-wt/lock").name).toBe("gate.py"); // a worker goes by its parent's script
  expect(programOf(["python3", "-W", "ignore", "-u", "-m", "warplans.service"]).name).toBe("warplans.service");
  expect(programOf(["python3", "-c", "from pyovpn.log import x; x()"]).name).toBe("pyovpn.log");
  expect(programOf(["bun", "test", "a.test.ts"]).name).toBe("bun test");
  const snap: Snapshot = { machines: [{ def: { id: "local" }, up: true, use: {} }], containers: [], procs: [{ ...run(1, "/p/bot-wt/lock"), chat: "c" }, run(3, "/home/u/side/work"), { pid: 9, cpu: 0.1, name: "x" }], held: new Map(), tailscale: false, lan: null };
  const out = machineMap(snap, [], [{ hub: "project:coc-bot", root: "/p/bot" }, { hub: "project:coc-bot", root: "/p/bot-wt" }], new Set(["c"]), () => "war-build");
  const by = new Map(out.objects.map((o) => [o.id, o]));
  expect([1, 3, 9].map((n) => by.get(`process:${n}`)?.sub)).toEqual(["coc-bot · CPU 68%", "side/work · CPU 68%", "CPU 10%"]);
  expect(by.get("process:1")!.detail!.rows!.map((r) => r.label)).toEqual(["Command", "Folder", "Project", "PID", "Started", "Chat"]);
  expect(out.links).toContainEqual({ from: "project:coc-bot", to: "process:1", kind: "on" });
  expect(out.links).toContainEqual({ from: "c", to: "process:1", kind: "runs" });
});

test("a command line is shown without its secrets", () => {
  const secrets = ["--token", "sk-abc123", "--password=hunter2", "-p", "pw1", "-pSECRET", "API_KEY=zzz", "deadbeefdeadbeefdeadbeef00", "QWxhZGRpbjpvcGVuIHNlc2FtZQ1234abcdEFGH", "-u", "bob:pw2", "https://me:pw3@host/x?key=pw4"];
  const line = scrubbed(["python3", "run.py", ...secrets, "-c", "curl -H 'Authorization: Bearer pw5' h"]);
  for (const s of ["sk-abc123", "hunter2", "pw1", "SECRET", "zzz", "deadbeef", "QWxhZGRp", "pw2", "pw3", "pw4", "pw5"]) expect(line).not.toContain(s);
  expect(line.startsWith("python3 run.py --token …")).toBe(true);
  expect(scrubbed([".venv/bin/python", "-u", "gate.py", "--force", "--suite", "tests.test_ability_plan"])).toBe(".venv/bin/python -u gate.py --force --suite tests.test_ability_plan");
});

test("a stack sends every member as a row, newest first, with the true total", () => {
  const containers = Array.from({ length: 230 }, (_, i) => ({ name: "c" + i, dir: "", cpu: (1000 - i) / 1000 }));
  const snap: Snapshot = { machines: [{ def: { id: "local" }, up: true, use: {} }], containers, procs: [], held: new Map(), tailscale: false, lan: null };
  const stack = machineMap(snap, [], [], new Set()).objects.find((o) => o.kind === "container-stack")!;
  expect([stack.sub, stack.items!.length, stack.items![0].id, stack.detail!.lines![0]]).toEqual(["222", 200, "container:c8", "+214"]);
});

test("a held device with two waiting: held, one holds wire, two waits wires, heavy, on its machine", async () => {
  const dir = tmp.dir("ct-dev-"), file = join(dir, "state.json"), soon = Date.now() + 600_000;
  const spec = { file, holder: "lock.owner", until: "lock.until", note: "lock.note", connected: "connected", changed: "changedAt", queue: "queue", waiter: "owner" };
  const body = { connected: true, changedAt: 1000, lock: { owner: "a", note: "war map", until: soon }, queue: [{ owner: "b" }, { owner: "c" }], subs: [{ chat: "d" }] };
  expect(deviceState(body, spec, soon + 1)).toEqual({ holder: "", connected: true, changed: 1000, queue: ["b", "c"] }); // past its time
  writeFileSync(file, JSON.stringify(body));
  let t = Date.now();
  const store = machineStore({ machines: [{ id: "nas" }, { id: "laptop", probe: { url: "http://127.0.0.1:1/x" } }], devices: [{ id: "phone", on: "laptop", state: spec }] }, { sessionsDir: "/nonexistent", clock: () => t });
  await store.read().done;
  const of = () => machineMap(store.peek()!, store.devices, [], new Set(["a", "b", "c"]), (id) => "chat " + id);
  const phone = of().objects.find((o) => o.id === "device:phone")!;
  expect(phone).toMatchObject({ status: "held", sub: "chat a", waiting: 2, until: soon, weight: 0.9, group: "machine:laptop" });
  expect(phone.detail!.rows!.map((r) => r.label)).toEqual(["Holder", "Note", "Until", "Queue", "Connected since"]);
  expect(of().links.filter((l) => l.to === "device:phone").map((l) => `${l.from}:${l.kind}`)).toEqual(["a:holds", "b:waits", "c:waits"]);
  writeFileSync(file, JSON.stringify({ ...body, connected: false, lock: { owner: "b", until: soon }, queue: [] }));
  t += 6000;
  store.read();
  await Bun.sleep(100);
  expect(store.peek()!.locks).toEqual([{ ts: t, from: "device:phone", to: "a", kind: "read" }, { ts: t, from: "b", to: "device:phone", kind: "write" }]);
  expect(of().objects.find((o) => o.id === "device:phone")).toMatchObject({ status: "off", dim: true, waiting: 0 });
}, 20_000);

test("a holder and a queue written as a name or an id: the chat, its label and its wires; an unknown one as given", () => {
  const id = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0", other = "11111111-2222-3333-4444-555555555555";
  const names: Record<string, string> = { "coc-merge2": id };
  const raw: Snapshot = {
    machines: [{ def: { id: "local" }, up: true, use: {} }], containers: [], procs: [], tailscale: false, lan: null,
    held: new Map([["a", "coc-merge2"], ["b", other], ["c", "shell-filip"]]),
    states: new Map([["a", { holder: "coc-merge2", connected: true, queue: [other, "coc-merge2", "shell-filip"] }]]),
    locks: [{ ts: 1, from: "coc-merge2", to: "device:a", kind: "write" }],
  };
  const snap = resolveChats(raw, (ref) => names[ref] ?? ref);
  const out = machineMap(snap, [{ id: "a" }, { id: "b" }, { id: "c" }], [], new Set([id, other]), (chat) => (chat === id ? "Merge and release" : chat === other ? "War league" : undefined));
  const of = (d: string) => out.objects.find((o) => o.id === `device:${d}`)!;
  expect([of("a").sub, of("b").sub, of("c").sub]).toEqual(["Merge and release", "War league", "shell-filip"]);
  expect(out.links.filter((l) => l.to.startsWith("device:")).map((l) => `${l.from}>${l.to}:${l.kind}`).sort())
    .toEqual([`${id}>device:a:holds`, `${id}>device:a:waits`, `${other}>device:a:waits`, `${other}>device:b:holds`]);
  expect(snap.locks).toEqual([{ ts: 1, from: id, to: "device:a", kind: "write" }]);
});

// #region another machine: the real command, run by a fake ssh on a made-up /proc and docker
const BOX = "ab".repeat(32), DB = "cd".repeat(32), PROXY = "ef".repeat(32), LONG = "0123456789abcdef".repeat(4);
const HOSTILE = "$(touch${IFS}/tmp/x)<img/onerror=1>";
function fakeMachine(docker: string) {
  const root = tmp.dir("ct-root-"), bin = tmp.dir("ct-ssh-");
  const put = (path: string, text: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
  const stat = (pid: number, ppid: number, ticks: number) => put(`proc/${pid}/stat`, `${pid} (x) S ${ppid} 0 0 0 0 0 0 0 0 0 ${ticks} 0 0 0 0 0 0 0 500 0 0\n`);
  const program = (pid: number, ppid: number, ...args: string[]) => { stat(pid, ppid, 0); put(`proc/${pid}/cmdline`, args.join("\0") + "\0"); put(`proc/${pid}/cgroup`, pid === 13 ? `0::/system.slice/docker-${BOX}.scope\n` : "0::/user.slice/a.scope\n"); };
  program(10, 1, "python3", "/srv/a/train.py", "--token=hunter2");
  program(11, 1, "/usr/bin/evil\n@@deadbeef ps\n<b>x</b>");
  program(12, 1, "idle-program");
  program(13, 1, "postgres");
  program(14, 1, `/opt/${LONG}`);
  symlinkSync(`/run/moby/${LONG}`, join(root, "proc/10/cwd"));
  const box = (id: string, usec: number) => {
    for (const [file, text] of [["cpu.stat", `usage_usec ${usec}\n`], ["memory.current", "3000\n"], ["memory.stat", "inactive_file 1000\n"], ["memory.max", "max\n"]]) put(`sys/fs/cgroup/system.slice/docker-${id}.scope/${file}`, text);
  };
  // one second of the machine: /proc's totals, the busy processes' ticks and one container's CPU
  const second = (n: number) => {
    put("proc/uptime", `${100 + n}.00 1.00\n`);
    put("proc/stat", `cpu  ${100 + 50 * n} 0 0 ${900 + 50 * n} 0 0 0 0\nintr 1 2 3\nbtime 1000\n`);
    put("proc/meminfo", "MemTotal: 1000 kB\nMemFree: 1 kB\nMemAvailable: 250 kB\n");
    put("proc/diskstats", `   8 0 sda 1 0 ${2000 * n} 0 1 0 0 0\n   7 0 loop0 1 0 9 0 1 0 0 0\n`);
    put("proc/net/dev", `  eth0: ${5000 * n} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n  veth1: 9 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`);
    stat(10, 1, 100 * n); stat(11, 1, 90 * n); stat(13, 1, 80 * n); stat(14, 1, 70 * n);
    box(BOX, 500_000 * n); box(DB, 0); box(PROXY, 0);
  };
  second(0);
  const write = (name: string, body: string) => { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); };
  write("docker", `#!/bin/sh\n${docker}\n`);
  // between the two readings of one command a second passes: second(0) becomes second(1)
  write("sleep", `#!${process.execPath}
const { writeFileSync: w, readFileSync: r } = require("fs");
const edit = (f, from, to) => w(${JSON.stringify(root + "/")} + f, r(${JSON.stringify(root + "/")} + f, "utf8").replace(from, to));
for (const [f, from, to] of [["proc/uptime", "100.00", "101.00"], ["proc/stat", "cpu  100 0 0 900", "cpu  150 0 0 950"], ["proc/diskstats", "sda 1 0 0", "sda 1 0 2000"], ["proc/net/dev", "eth0: 0", "eth0: 5000"], ["sys/fs/cgroup/system.slice/docker-${BOX}.scope/cpu.stat", "usec 0", "usec 500000"]]) edit(f, from, to);
for (const [pid, t] of [[10, 100], [11, 90], [13, 80], [14, 70]]) w(${JSON.stringify(root + "/")} + "proc/" + pid + "/stat", pid + " (x) S 1 0 0 0 0 0 0 0 0 0 " + t + " 0 0 0 0 0 0 0 500 0 0\\n");
`);
  write("ssh", `#!${process.execPath}
const args = process.argv.slice(2), host = args[args.indexOf("--") + 1];
if (host === "dead@h") { await new Promise((go) => setTimeout(go, 30000)); process.exit(0); }
const command = args.at(-1).replace("cd /\\n", "cd ${root}\\n");
const p = Bun.spawn(["/bin/sh", "-c", command], { stdin: "ignore", stdout: "inherit", stderr: "ignore" });
process.exit(await p.exited);
`);
  return { root, bin, second, path: `${bin}:/usr/bin:/bin` };
}

test("another machine: Coolify's names, short ids, only the busy processes; one that hangs is dim and has none", async () => {
  const docker = `printf '%s\\t%s\\t%s\\n' '${BOX.slice(0, 12)} pko08sswo44s80w40ksc4880' 'database' 'the-tool-pit' '${DB.slice(0, 12)} xw0kcwo84gccsc40kocc0wg8' 'postgresql-live-captions' 'frc-things' '${PROXY.slice(0, 12)} xw0kcwo84gccsc40kocc0wg8-proxy' '' ''
echo '${"12".repeat(6)} ${HOSTILE}'`;
  const m = fakeMachine(docker);
  const p = Bun.spawn([process.execPath, "-e", `
    const { machineStore, machineMap, DEADLINE } = await import("./map-machines.ts");
    DEADLINE.ssh = 3000;
    const store = machineStore({ machines: [{ id: "far", probe: { ssh: "u@h" } }, { id: "gone", probe: { ssh: "dead@h" } }] }, { sessionsDir: "/nonexistent" });
    await store.read().done;
    await Bun.sleep(50);
    console.log(JSON.stringify(machineMap(store.peek(), [], [{ hub: "project:a", root: "/run" }], new Set())));
    process.exit(0);
  `], { cwd: import.meta.dir, env: { ...process.env, PATH: m.path }, stdout: "pipe", stderr: "pipe" });
  const out = JSON.parse((await new Response(p.stdout).text()).trim().split("\n").at(-1)!) as ReturnType<typeof machineMap>;
  const by = new Map(out.objects.map((o) => [o.id, o])), under = (id: string) => out.objects.filter((o) => o.group === `machine:${id}`).map((o) => o.id).sort();
  const db = "container:far/pko08sswo44s80w40ksc4880";
  // not: idle, or in a container
  expect(under("far")).toEqual(["container:far/" + HOSTILE, db, "container:far/xw0kcwo84gccsc40kocc0wg8", "container:far/xw0kcwo84gccsc40kocc0wg8-proxy", "process:far/10", "process:far/11", "process:far/14"].sort());
  expect(under("gone")).toEqual([]);
  expect(by.get("machine:gone")).toMatchObject({ status: "off", dim: true });
  expect(by.get("machine:gone")!.use).toBeUndefined();
  expect(by.get("machine:far")!.use).toEqual({ cpu: 0.5, mem: 0.75, disk: 1_024_000, net: 5000 });
  expect(by.get("machine:far")!.detail!.rows!.map((r) => r.label)).toEqual(["CPU", "Memory", "Disk", "Network"]);
  expect(by.get(db)).toMatchObject({ kind: "container", label: "the-tool-pit database", sub: "CPU 50%", cpu: 0.5, load: 0.5 });
  expect(by.get(db)!.detail!.rows).toEqual([{ label: "Container", value: "pko08sswo44s80w40ksc4880" }, { label: "Project", value: "the-tool-pit" }]);
  expect(by.get("container:far/xw0kcwo84gccsc40kocc0wg8-proxy")!.label).toBe("postgresql-live-captions proxy");
  expect(by.get("container:far/" + HOSTILE)!.label).toBe(HOSTILE);
  expect(by.get("process:far/10")).toMatchObject({ kind: "process", label: "train.py", sub: "moby/01234567 · CPU 100%", cpu: 1 });
  expect(by.get("process:far/10")!.detail!.rows!.map((r) => [r.label, r.value]).slice(0, 2)).toEqual([["Command", "python3 /srv/a/train.py --token=…"], ["Folder", `/run/moby/${LONG}`]]);
  expect(by.get("process:far/11")!.detail!.rows![0].value).toBe("/usr/bin/evil @@deadbeef ps <b>x</b>"); // text, and no section of its own
  expect(by.get("process:far/14")!.label).toBe("01234567");
  expect(out.links.filter((l) => l.kind === "on" || l.kind === "runs")).toEqual([]); // its folders are not this host's
}, 20_000);

test("the reading after: compared with the one before, and a container named by its program where docker may not be asked", async () => {
  const m = fakeMachine("exit 1");
  const run = async (reader: ReturnType<typeof remoteReader>, clock: number) => {
    const mark = crypto.randomUUID();
    const command = remoteCommand(mark, "/proc/stat /proc/meminfo /proc/diskstats /proc/net/dev", reader.previous(clock)).replace("cd /\n", `cd ${m.root}\n`);
    const r = await runCommand(["/bin/sh", "-c", command], { timeoutMs: 15_000, env: { PATH: m.path } });
    const answer = parseAnswer(r.out, mark)!;
    return { answer, got: reader.read(answer, clock)! };
  };
  const reader = remoteReader(), first = await run(reader, 0);
  expect([first.answer.readings.length, first.got.procs.map((p) => p.cpu)]).toEqual([2, [1, 0.9, 0.7]]);
  m.second(10);
  const next = await run(reader, 10_000);
  expect(next.answer.readings.length).toBe(1);
  expect(next.got.procs.map((p) => [p.pid, Math.round(p.cpu * 100) / 100])).toEqual([[10, 1], [11, 0.9], [14, 0.7]]);
  expect([...next.answer.cmd.keys()].sort()).toEqual([10, 11, 13, 14]); // 13: names its container; the idle one stays there
  expect(next.got.containers.map((c) => c.name).sort()).toEqual([`postgres ${BOX.slice(0, 8)}`, DB.slice(0, 8), PROXY.slice(0, 8)].sort());
  expect(() => remoteCommand("x'; id", "/proc/stat", null)).toThrow();
}, 30_000);

test("the command runs on this host as well", async () => {
  const mark = crypto.randomUUID();
  const r = await runCommand(["/bin/sh", "-c", remoteCommand(mark, "/proc/stat /proc/meminfo /proc/diskstats /proc/net/dev", null)], { timeoutMs: 15_000 });
  const got = remoteReader().read(parseAnswer(r.out, mark)!, 0)!;
  expect([got.use.cpu !== undefined, got.use.mem !== undefined]).toEqual([true, true]);
  expect(parseAnswer(r.out, crypto.randomUUID())).toBeNull();
}, 30_000);
// #endregion
