// The hooks of a person's Claude settings, run for a chat of another provider with Claude Code's own
// contract (https://code.claude.com/docs/en/hooks): which files they are read from, matchers, the JSON on
// stdin, exit codes and the JSON on stdout. Claude Code runs them itself in a Claude chat. Core only: where
// a provider has to help (its tools, the end of a turn) see ProviderQueryArgs in plugins.ts.
import { join, resolve } from "path";
import { claudePlugins, readJson, settingsFiles } from "./provider-claude-config";
import { configDir } from "./provider-instructions";

type Json = Record<string, unknown>;
export type HookEventName = "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "PostToolUseFailure" | "Notification" | "Stop" | "StopFailure" | "SubagentStart" | "SubagentStop" | "PreCompact" | "PostCompact" | "SessionEnd";
type Handler = { command: string; args?: string[]; timeout?: number; async?: boolean; asyncRewake?: boolean; onFailure?: string; if?: string; root?: string; data?: string };
// Every hook of an event, as one answer. deny > ask > allow; block: why a prompt, a tool or a stop is
// refused; halt: `continue: false`, with its reason ("" for none); notes: lines for the person.
export type HookAnswer = { decision?: "deny" | "ask" | "allow"; reason?: string; input?: Json; block?: string; halt?: string; context: string[]; notes: string[] };

const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const cap = (s: string): string => (s.length > 10_000 ? s.slice(0, 10_000) : s); // Claude Code's cap for one text
const TIMEOUT_S: Partial<Record<HookEventName, number>> = { UserPromptSubmit: 30, SessionEnd: 1.5 };
const PLAIN_CONTEXT = new Set<HookEventName>(["SessionStart", "UserPromptSubmit", "SubagentStart"]); // plain stdout is context

// Plain names, split by "|" or ",", match exactly; anything else is a regular expression.
export const matches = (matcher: string | undefined, name: string): boolean => {
  if (!matcher || matcher === "*") return true;
  if (/^[\w\- ,|]+$/.test(matcher)) return matcher.split(/[|,]/).some((m) => m.trim() === name);
  try { return new RegExp(matcher).test(name); } catch { return false; }
};

// `if`: one permission rule, "Bash(git *)" or "Edit(*.ts)". A rule that is not understood lets the hook run.
export function ruleMatches(rule: string, tool: string, input: Json, cwd: string): boolean {
  const m = /^([\w-]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!m) return true;
  if (m[1] !== tool) return false;
  const want = m[2];
  if (!want || want === "*") return true;
  if (tool === "Bash") {
    const glob = want.replace(/:\*$/, " *").split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*").replace(/ \[\\s\\S\]\*$/, "(?: [\\s\\S]*)?");
    return str(input.command).split(/&&|\|\||[;|&\n]/).some((c) => new RegExp(`^${glob}$`).test(c.trim().replace(/^(?:\w+=\S*\s+)+/, "")));
  }
  const file = str(input.file_path);
  if (!file) return true;
  const path = want.startsWith("//") ? want.slice(1) : want.startsWith("~/") ? join(process.env.HOME ?? "", want.slice(2)) : want.startsWith("/") ? join(cwd, want) : want.includes("/") ? join(cwd, want) : `**/${want}`;
  return new Bun.Glob(path).match(resolve(cwd, file));
}

let warned = new Set<string>();
// The handlers of one event, read anew each time: a changed settings file counts at once, as in Claude Code.
export function handlersOf(event: HookEventName, target: string, cwd: string, config = configDir(), call?: { tool: string; input: Json }): Handler[] {
  const files = settingsFiles(cwd, config).map(readJson);
  if (files.reduce<unknown>((v, f) => f.disableAllHooks ?? v, false) === true) return [];
  const sources: { hooks: Json; root?: string; data?: string }[] = files.map((f) => ({ hooks: obj(f.hooks) }));
  for (const p of claudePlugins(cwd, config)) sources.push({ hooks: obj(readJson(join(p.dir, "hooks", "hooks.json")).hooks), root: p.dir, data: join(config, "plugins", "data", p.id.replace(/[^\w-]/g, "-")) });
  const out = new Map<string, Handler>(); // the same handler in two files runs once
  for (const s of sources) for (const g of (Array.isArray(s.hooks[event]) ? (s.hooks[event] as unknown[]) : []).map(obj)) {
    if (!matches(str(g.matcher), target)) continue;
    for (const h of (Array.isArray(g.hooks) ? g.hooks : []).map(obj)) {
      if (h.type !== "command" || !str(h.command)) {
        const what = `${event} ${str(h.type)}`;
        if (!warned.has(what)) { warned.add(what); console.warn(`[hooks] ${what}: only command hooks run in this chat`); }
        continue;
      }
      if (str(h.if) && call && !ruleMatches(str(h.if), call.tool, call.input, cwd)) continue;
      const args = Array.isArray(h.args) ? h.args.map(String) : undefined;
      out.set(JSON.stringify([h.command, args, s.root]), { ...(h as unknown as Handler), args, root: s.root, data: s.data });
    }
  }
  return [...out.values()];
}

type Ran = { code: number | null; out: string; err: string; late: boolean };
// `session`: read at each call, since an edit gives the chat a new id.
export type HookChat = { cwd: string; env: Record<string, string | undefined>; session: () => { id: string; transcript: string; model?: string }; wake: (text: string) => void; config?: string };

export class ChatHooks {
  private live = new Set<{ kill: () => void }>(); // hooks that outlast their event
  private late: string[] = []; // context of an `async` hook, for the next prompt
  private closed = false;
  constructor(private chat: HookChat) {}

  private async spawn(event: HookEventName, h: Handler, stdin: string): Promise<Ran> {
    const { cwd } = this.chat;
    const vars: Record<string, string> = { CLAUDE_PROJECT_DIR: cwd, ...(h.root ? { CLAUDE_PLUGIN_ROOT: h.root, CLAUDE_PLUGIN_DATA: h.data ?? "" } : {}) };
    const fill = (s: string) => s.replace(/\$\{(CLAUDE_PROJECT_DIR|CLAUDE_PLUGIN_ROOT|CLAUDE_PLUGIN_DATA)\}/g, (all, k: string) => vars[k] ?? all);
    const env = Object.fromEntries(Object.entries({ ...this.chat.env, ...vars }).filter((e): e is [string, string] => e[1] !== undefined && e[0] !== "CLAUDE_CODE_OAUTH_TOKEN"));
    const argv = h.args ? [fill(h.command), ...h.args.map(fill)] : ["sh", "-c", fill(h.command)];
    const p = Bun.spawn(argv, { cwd, env, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", detached: true });
    const kill = () => { try { process.kill(-p.pid, "SIGKILL"); } catch { /* ended */ } };
    const entry = { kill };
    this.live.add(entry);
    let late = false;
    const limit = h.async && !h.asyncRewake ? 0 : (h.timeout ?? TIMEOUT_S[event] ?? 600) * 1000;
    const timer = limit ? setTimeout(() => { late = true; kill(); }, limit) : undefined;
    try {
      // the command's end counts, not that of a process it left behind with the pipe open
      const out = new Response(p.stdout).text(), err = new Response(p.stderr).text(), code = await p.exited;
      const rest = (t: Promise<string>) => Promise.race([t, Bun.sleep(1000).then(() => "")]);
      return { code: late ? null : code, out: await rest(out), err: await rest(err), late };
    } finally { clearTimeout(timer); this.live.delete(entry); }
  }

  private read(event: HookEventName, h: Handler, r: Ran, into: HookAnswer): void {
    const text = r.out.trim();
    const refuse = (why: string) => {
      if (event === "PreToolUse") { into.decision = "deny"; into.reason = [into.reason, why].filter(Boolean).join("\n"); }
      else into.block = [into.block, why].filter(Boolean).join("\n");
    };
    if (r.code === 2) return refuse(cap(r.err.trim()) || `${event} hook exited with 2`);
    let json: Json | undefined;
    if (text.startsWith("{")) try { json = obj(JSON.parse(text)); } catch { /* plain text */ }
    if (!json && r.code !== 0) {
      console.error(`[hooks] ${event} ${h.command}: ${r.late ? "timed out" : `exit ${r.code}`} ${r.err.trim().slice(0, 300)}`);
      if (h.onFailure === "block") refuse(r.late ? "Hook timed out" : cap(r.err.trim()) || `Hook exited with ${r.code}`);
      return;
    }
    if (!json) { if (text && PLAIN_CONTEXT.has(event)) into.context.push(cap(text)); return; }
    const own = obj(json.hookSpecificOutput);
    if (json.continue === false) into.halt = into.halt || cap(str(json.stopReason));
    if (str(json.systemMessage)) into.notes.push(cap(str(json.systemMessage)));
    if (str(own.additionalContext)) into.context.push(cap(str(own.additionalContext)));
    if (json.decision === "block") refuse(cap(str(json.reason)) || `Blocked by a ${event} hook`);
    if (event !== "PreToolUse") return;
    const said = str(own.permissionDecision) || (json.decision === "approve" ? "allow" : ""), why = cap(str(own.permissionDecisionReason));
    if (said === "deny") refuse(why || "Refused by a hook");
    else if (said === "ask" && into.decision !== "deny") { into.decision = "ask"; into.reason = why; }
    else if (said === "allow") into.decision ??= "allow";
    if (Object.keys(obj(own.updatedInput)).length) into.input = obj(own.updatedInput);
  }

  // Runs an event's hooks side by side. target: what a matcher tests (the tool, the source, the trigger).
  async run(event: HookEventName, target: string, fields: Json, call?: { tool: string; input: Json }): Promise<HookAnswer> {
    const answer: HookAnswer = { context: [], notes: [] };
    let list: Handler[] = [];
    try { list = handlersOf(event, target, this.chat.cwd, this.chat.config, call); } catch (e) { console.error(`[hooks] ${event}:`, e); }
    if (!list.length || (this.closed && event !== "SessionEnd")) return answer;
    const s = this.chat.session();
    const stdin = JSON.stringify({ session_id: s.id, transcript_path: s.transcript, cwd: this.chat.cwd, permission_mode: "bypassPermissions", hook_event_name: event, ...fields });
    const results = await Promise.all(list.map(async (h) => {
      const ran = this.spawn(event, h, stdin).catch((e): Ran => ({ code: -1, out: "", err: String((e as Error).message ?? e), late: false }));
      if (!h.async && !h.asyncRewake) return { h, r: await ran };
      void ran.then((r) => { // it runs on while the chat does
        if (this.closed) return;
        if (h.asyncRewake && r.code === 2) return this.chat.wake(`<task-notification>\n<summary>${event} hook feedback</summary>\n</task-notification>\n<system-reminder>\n${event} hook blocking error from command "${event}": ${cap(r.err.trim() || r.out.trim())}\n</system-reminder>`);
        const later: HookAnswer = { context: [], notes: [] };
        if (r.out.trim().startsWith("{")) this.read(event, h, r, later);
        this.late.push(...later.context, ...later.notes);
      });
      return null;
    }));
    for (const x of results) if (x) this.read(event, x.h, x.r, answer);
    return answer;
  }

  takeLate(): string[] { return this.late.splice(0); }

  close(): void {
    if (this.closed) return;
    const running = [...this.live];
    void this.run("SessionEnd", "other", { reason: "other" });
    this.closed = true;
    for (const p of running) p.kill();
  }
}

// Text for the model, as Claude Code words it.
export const contextBlock = (event: string, texts: string[]): string => (texts.length ? `<system-reminder>\n${event} hook additional context: ${texts.join("\n\n")}\n</system-reminder>` : "");
