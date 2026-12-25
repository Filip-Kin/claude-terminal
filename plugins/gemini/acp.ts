// Newline-delimited JSON-RPC client for `agy acp`: one child process, its own process group.
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { appendFileSync, readdirSync, readFileSync } from "fs";

export type Json = Record<string, unknown>;
export const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string => (typeof v === "string" ? v : "");

export class RpcError extends Error {
  constructor(message: string, readonly code: number) { super(message); }
}

export type AcpOpts = {
  bin: string; cwd: string; env: Record<string, string | undefined>;
  args?: string[]; // flags after `acp`
  onUpdate?: (update: Json, sessionId: string) => void;
  onPermission?: (toolCall: Json) => Promise<boolean>; // without it every request is refused
  log: (...a: unknown[]) => void;
};

type Pending = { resolve: (r: Json) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> };

// Every descendant of a pid, from /proc: shell tools can leave the child's process group.
function descendants(root: number): number[] {
  const kids = new Map<number, number[]>();
  try {
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const s = readFileSync(`/proc/${d}/stat`, "utf8");
        const ppid = Number(s.slice(s.lastIndexOf(")") + 2).split(" ")[1]);
        const list = kids.get(ppid) ?? [];
        list.push(Number(d));
        kids.set(ppid, list);
      } catch { /* the process ended while we read */ }
    }
  } catch { return []; }
  const out: number[] = [];
  const walk = (p: number) => { for (const c of kids.get(p) ?? []) { out.push(c); walk(c); } };
  walk(root);
  return out;
}

export class AcpClient {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf = "";
  private errTail = "";
  private killed = false;
  dead?: Error;

  constructor(private o: AcpOpts) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.env)) if (v !== undefined) env[k] = v;
    const script = /\.[cm]?[jt]s$/.test(o.bin); // a script (the test agent) runs under this bun
    const args = ["acp", ...(o.args ?? [])];
    this.child = spawn(script ? process.execPath : o.bin, script ? [o.bin, ...args] : args, { cwd: o.cwd, env, detached: true, stdio: "pipe" });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (d: string) => this.read(d));
    this.child.stderr.on("data", (d: string) => { this.errTail = (this.errTail + d).slice(-4000); });
    this.child.stdin.on("error", (e) => o.log("stdin:", e.message));
    this.child.on("error", (e) => this.fail(new Error(`Antigravity CLI did not start: ${e.message}`)));
    // "close", not "exit": stderr is fully read by then, so the reason is in the message
    this.child.on("close", (code, signal) => {
      const why = this.lastStderr();
      this.fail(new Error(`Antigravity CLI exited (${signal ?? `code ${code}`})${why ? `: ${why}` : ""}`));
    });
  }

  get pid(): number | undefined { return this.child.pid; }

  lastStderr(): string {
    const lines = this.errTail.split("\n").map((l) => l.trim()).filter((l) => l && !/^at /.test(l));
    return (lines.findLast((l) => /error|fail|denied|quota|auth|limit/i.test(l)) ?? lines.at(-1) ?? "").slice(0, 200);
  }

  private fail(e: Error) {
    if (this.dead) return;
    this.dead = e;
    if (!this.killed) this.o.log(e.message, this.errTail.slice(-1000));
    for (const p of this.pending.values()) { if (p.timer) clearTimeout(p.timer); p.reject(e); }
    this.pending.clear();
  }

  private read(d: string) {
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let m: Json;
      if (process.env.CT_ACP_TRACE) appendFileSync(process.env.CT_ACP_TRACE, `<< ${line}\n`);
      try { m = obj(JSON.parse(line)); } catch { this.errTail = (this.errTail + line + "\n").slice(-4000); continue; }
      try { this.dispatch(m); } catch (e) { this.o.log("dispatch:", e instanceof Error ? e.stack : e); }
    }
  }

  private dispatch(m: Json) {
    const method = str(m.method);
    if (method && m.id !== undefined) return this.serve(m.id, method, obj(m.params));
    if (method === "session/update") {
      const p = obj(m.params);
      this.o.onUpdate?.(obj(p.update), str(p.sessionId));
      return;
    }
    if (method) return;
    const p = this.pending.get(Number(m.id));
    if (!p) return;
    this.pending.delete(Number(m.id));
    if (p.timer) clearTimeout(p.timer);
    if (m.error) {
      const e = obj(m.error);
      const data = obj(e.data);
      const detail = str(data.details) || str(data.message);
      p.reject(new RpcError([str(e.message), detail].filter(Boolean).join(": ") || "Request failed", Number(e.code)));
    } else p.resolve(obj(m.result));
  }

  // Requests from the agent. A permission is allowed once or rejected, never "always".
  private serve(id: unknown, method: string, params: Json) {
    if (method !== "session/request_permission") {
      this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
    }
    const options = arr(params.options).map(obj);
    const answer = (allow: boolean) => {
      const pick = options.find((x) => x.kind === (allow ? "allow_once" : "reject_once"));
      this.write({ jsonrpc: "2.0", id, result: { outcome: pick ? { outcome: "selected", optionId: str(pick.optionId) } : { outcome: "cancelled" } } });
    };
    Promise.resolve(this.o.onPermission?.(obj(params.toolCall)) ?? false).then(answer, (e) => { this.o.log("permission:", e instanceof Error ? e.message : e); answer(false); });
  }

  private write(m: Json) {
    if (process.env.CT_ACP_TRACE) appendFileSync(process.env.CT_ACP_TRACE, `>> ${JSON.stringify(m)}\n`);
    if (!this.dead && this.child.stdin.writable) this.child.stdin.write(JSON.stringify(m) + "\n");
  }

  request(method: string, params: Json, timeoutMs = 0): Promise<Json> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise<Json>((resolve, reject) => {
      const p: Pending = { resolve, reject };
      if (timeoutMs) p.timer = setTimeout(() => {
        this.pending.delete(id);
        const why = this.lastStderr();
        reject(new Error(`Antigravity CLI did not answer ${method} in ${Math.round(timeoutMs / 1000)} s${why ? `: ${why}` : ""}`));
        this.kill();
      }, timeoutMs);
      this.pending.set(id, p);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Json) { this.write({ jsonrpc: "2.0", method, params }); }

  // SIGTERM to the whole group and every descendant, SIGKILL for what is left.
  kill() {
    if (this.killed) return;
    this.killed = true;
    const pid = this.child.pid;
    this.fail(new Error("Antigravity CLI stopped"));
    if (!pid) return;
    const tree = descendants(pid);
    const signal = (sig: NodeJS.Signals) => {
      for (const p of [-pid, ...tree]) {
        try { process.kill(p, sig); } catch { /* already gone */ }
      }
    };
    this.child.stdin.end();
    signal("SIGTERM");
    setTimeout(() => signal("SIGKILL"), 1500).unref();
  }
}
