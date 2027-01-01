import { test, expect } from "bun:test";
import { hostsOf, hubOfContainer, hubOfDir, lanOf, machineMap, machineStore, ownedProcs, parseContainers, parseProc, parseStat, programOf, scrubbed, described, sameSubnet, usage, usageRows, type Snapshot } from "./map-machines";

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
