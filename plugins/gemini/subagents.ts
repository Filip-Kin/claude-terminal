// A chat's subagents, from agy's own logs, in the form the core already shows for Claude's: the Agent
// card (launch ack, task_progress, task_notification) and one transcript per subagent in
// <project>/<session>/subagents/agent-<id>.jsonl beside a .meta.json (spawned.ts reads both).
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { arr, obj, str, type Json } from "./acp";
import { whole } from "./long-message";

type Row = Record<string, unknown>;
export type MapTool = (name: string, args: Json) => { name: string; input: Json };
const ID = /^[A-Za-z0-9-]+$/;
const brainOf = (geminiDir: string, id: string) => join(geminiDir, "antigravity-cli", "brain", id, ".system_generated");
export const logOf = (geminiDir: string, id: string) => join(brainOf(geminiDir, id), "logs", "transcript_full.jsonl");
// spawned.ts takes letters and digits only
export const agentIdOf = (conversation: string): string => conversation.replace(/-/g, "");

// #region agy's log
export function readSteps(file: string): Json[] {
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  const steps = new Map<number, Json>(); // a step can be written again with its final state
  for (const line of text.split("\n")) {
    if (!line) continue;
    try { const row = obj(JSON.parse(line)); steps.set(Number(row.step_index), row); } catch { /* a half-written last line */ }
  }
  return [...steps.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row);
}
const plannerCalls = (s: Json): Json[] => arr(s.tool_calls).map(obj);
const isReply = (s: Json | undefined): boolean => !!s && s.type === "PLANNER_RESPONSE" && !plannerCalls(s).length;
// The brief and later messages reach a subagent wrapped as a system message.
const messageText = (s: Json): string => /^\[Message\][^\n]*? content=([\s\S]*?)\n?<\/SYSTEM_MESSAGE>\s*$/m.exec(str(s.content))?.[1] ?? "";

export function agentRows(steps: Json[], prompt: string, mapTool: MapTool, modelId: (id: string) => string): Row[] {
  const out: Row[] = [];
  let pending: string[] = [], first = true;
  const user = (content: unknown, at: unknown) => out.push({ type: "user", message: { role: "user", content }, timestamp: at });
  for (const s of steps) {
    const at = s.created_at, n = Number(s.step_index);
    if (s.type === "PLANNER_RESPONSE") {
      const content: Row[] = [];
      if (str(s.thinking)) content.push({ type: "thinking", thinking: str(s.thinking) });
      if (str(s.content)) content.push({ type: "text", text: str(s.content) });
      pending = plannerCalls(s).map((c, i) => {
        const id = `step_${n}_${i}`;
        content.push({ type: "tool_use", id, ...mapTool(str(c.name), obj(c.args)) });
        return id;
      });
      // no usage: the main transcript counts the subagents' tokens (record.ts)
      if (content.length) out.push({ type: "assistant", message: { id: `msg_${n}`, role: "assistant", model: modelId(str(s.model) || "gemini"), content }, timestamp: at });
    } else if (s.type === "SYSTEM_MESSAGE" || s.type === "USER_INPUT") {
      const text = messageText(s) || (first ? prompt : "");
      if (text) user(text, at);
      first = false;
    } else if (pending.length) { // results come in the order of the calls
      const content = str(s.content).replace(/^(Created|Completed) At: .*\n/gm, "").trim();
      user([{ type: "tool_result", tool_use_id: pending.shift(), content, is_error: s.status === "ERROR" }], at);
    }
  }
  return out;
}

// What the subagent handed back: its last message to the conversation that started it, else its last words.
export function agentReport(steps: Json[]): string {
  for (const s of [...steps].reverse()) {
    const sent = plannerCalls(s).find((c) => c.name === "send_message");
    if (sent) return whole(str(obj(sent.args).Message));
  }
  return str(steps.at(-1)?.content);
}
// #endregion

export type AgentHost = {
  dir: string; // <project>/<session>
  cwd: string;
  mapTool: MapTool;
  modelId: (id: string) => string;
  push: (m: Row) => void;
  line: (row: Row) => void;
  log: (...a: unknown[]) => void;
  pollMs?: number;
};
type Agent = { toolId: string; role: string; type: string; prompt: string; started: number; id: string; stamp: string; running: boolean; doneAt: number };

// One chat's subagents. agy sends their tool calls on the chat's own session with the id
// "<subagent>:<call>"; the rest (words, results, tokens, the end) is only in their logs, so those are read.
export class Subagents {
  private agents: Agent[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private until = 0;
  private geminiDir = "";
  private session = "";
  constructor(private host: AgentHost) {}

  // agy's id of a subagent's tool call holds a colon; the main model's does not
  static owns = (toolCallId: string): boolean => toolCallId.includes(":");

  open(geminiDir: string, session: string): void { this.geminiDir = geminiDir; this.session = session; }

  // What the app calls a subagent; its type once its card is linked to it.
  known(id: string): { id: string; type: string; transcript: string } {
    this.poll();
    return { id: agentIdOf(id), type: this.agents.find((a) => a.id === id)?.type ?? "subagent", transcript: this.file(id, "jsonl") };
  }

  // The call that starts one was accepted. The answer is the launch ack the card knows.
  launched(toolId: string, args: Json): string {
    const a: Agent = { toolId, role: str(args.Role) || "Subagent", type: str(args.TypeName) || "subagent", prompt: str(args.Prompt), started: Date.now(), id: "", stamp: "", running: true, doneAt: -1 };
    this.agents.push(a);
    this.poll();
    this.watch();
    return `Async agent launched successfully.${a.id ? `\nagentId: ${agentIdOf(a.id)}` : ""}`;
  }

  // Also after a message to a subagent: it can wake one that had ended.
  watch(ms = 60_000): void {
    this.until = Date.now() + ms;
    this.timer ??= setInterval(() => {
      this.poll();
      if (Date.now() < this.until || this.agents.some((a) => a.running)) return;
      clearInterval(this.timer);
      this.timer = undefined;
    }, this.host.pollMs ?? 2000);
    this.timer.unref?.();
  }

  // Which conversation each call started: same role and type, and the brief is the first thing in its log.
  private link(): void {
    const dir = join(brainOf(this.geminiDir, this.session), "subagents");
    let files: string[] = [];
    try { files = readdirSync(dir); } catch { return; }
    const taken = new Set(this.agents.map((a) => a.id));
    for (const f of files.sort()) {
      const id = f.replace(/\.json$/, "");
      if (!f.endsWith(".json") || !ID.test(id) || taken.has(id) || existsSync(this.file(id, "meta.json"))) continue; // the last: started before a restart
      let d: Json;
      try { d = obj(obj(JSON.parse(readFileSync(join(dir, f), "utf8"))).subagentDescriptor); } catch { continue; }
      const same = this.agents.filter((a) => !a.id && a.role === (str(d.role) || "Subagent") && a.type === (str(d.typeName) || "subagent"));
      const brief = same.length > 1 ? str(readSteps(logOf(this.geminiDir, id))[0]?.content) : "";
      if (same.length > 1 && !brief) continue; // twins: wait for the brief
      const a = same.length > 1 ? same.find((x) => brief.includes(x.prompt)) : same[0];
      if (!a) continue;
      a.id = id;
      taken.add(id);
      mkdirSync(join(this.host.dir, "subagents"), { recursive: true });
      writeFileSync(this.file(id, "meta.json"), JSON.stringify({ agentType: a.type, description: a.role, toolUseId: a.toolId }));
    }
  }
  private file(id: string, ext: string): string { return join(this.host.dir, "subagents", `agent-${agentIdOf(id)}.${ext}`); }

  poll(): void {
    try {
      if (this.agents.some((a) => !a.id)) this.link();
      for (const a of this.agents) if (a.id) this.read(a);
    } catch (e) { this.host.log("subagents:", e instanceof Error ? e.message : e); }
  }

  private read(a: Agent): void {
    const log = logOf(this.geminiDir, a.id);
    let stamp = "";
    try { const s = statSync(log); stamp = `${s.size}:${s.mtimeMs}`; } catch { return; }
    if (stamp === a.stamp) return;
    a.stamp = stamp;
    const steps = readSteps(log), last = steps.at(-1);
    if (!last) return;
    const id = agentIdOf(a.id);
    const rows = agentRows(steps, a.prompt, this.host.mapTool, this.host.modelId)
      .map((r, i) => JSON.stringify({ ...r, sessionId: id, agentId: id, isSidechain: true, cwd: this.host.cwd, uuid: `${id}-${i}` }));
    const file = this.file(a.id, "jsonl");
    writeFileSync(`${file}.tmp`, rows.join("\n") + "\n"); // a reader never sees half a file
    renameSync(`${file}.tmp`, file);
    const calls = steps.flatMap(plannerCalls), tail = calls.at(-1);
    const n = (k: string) => steps.reduce((t, s) => t + (Number(s[k]) || 0), 0);
    this.host.push({
      type: "system", subtype: "task_progress", tool_use_id: a.toolId, subagent_type: a.type, description: a.role,
      usage: { total_tokens: n("input_tokens") + n("output_tokens"), tool_uses: calls.length, duration_ms: Math.max(0, Date.parse(str(last.created_at)) - a.started) || 0 },
      ...(tail ? { last_tool_name: this.host.mapTool(str(tail.name), obj(tail.args)).name } : {}),
    });
    // A reply with no tool call ends it. A later message can wake it: it then ends once more.
    const step = Number(last.step_index);
    if (isReply(last) && step > a.doneAt) { a.doneAt = step; this.end(a, last.status === "CANCELED" ? "stopped" : "completed", agentReport(steps)); }
    else if (!isReply(last)) a.running = true;
  }

  private end(a: Agent, status: "completed" | "stopped", report: string): void {
    a.running = false;
    const safe = report.replace(/<\/?(?:task-notification|task-id|tool-use-id|status|summary|result)>/g, "");
    const row = { type: "system", subtype: "task_notification", tool_use_id: a.toolId, status, summary: safe.slice(0, 400) };
    // spawned.ts takes a subagent's end from this block, as Claude Code writes it
    const content = `<task-notification>\n<task-id>${a.id ? agentIdOf(a.id) : a.toolId}</task-id>\n<tool-use-id>${a.toolId}</tool-use-id>\n<status>${status}</status>\n<summary>${a.role}</summary>\n<result>${safe}</result>\n</task-notification>`;
    this.host.line({ ...row, content });
    this.host.push(row);
  }

  // The engine or the turn stopped: nothing that still runs will report.
  stop(): void {
    if (!this.agents.length) return;
    this.poll();
    for (const a of this.agents) if (a.running) this.end(a, "stopped", "");
  }
  close(): void {
    this.stop();
    clearInterval(this.timer);
    this.timer = undefined;
    this.agents = [];
  }
}
