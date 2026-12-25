// agy's own log of a conversation (<gemini dir>/antigravity-cli/brain/<session>/.system_generated/).
// ACP sends no output for a web search; the log holds what it found, with its source links.
import { readdirSync, readFileSync } from "fs";
import { isDeepStrictEqual } from "util";
import { join } from "path";
import { arr, obj, str, type Json } from "./acp";

// The output of the last call of `name` with these arguments: the step that follows the model's call.
export function toolRecord(geminiDir: string, sessionId: string, name: string, args: Json): string | undefined {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return undefined;
  let text = "";
  try { text = readFileSync(join(geminiDir, "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl"), "utf8"); }
  catch { return undefined; }
  let called = false, found: string | undefined;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let row: Json;
    try { row = obj(JSON.parse(line)); } catch { continue; } // a half-written last line
    const calls = arr(row.tool_calls).map(obj);
    if (calls.length) { called = calls.some((c) => c.name === name && isDeepStrictEqual(obj(c.args), args)); if (called) found = undefined; continue; }
    if (called && str(row.content)) {
      found = str(row.content).replace(/^(Created|Completed) At: .*\n/gm, "").trim();
      called = false;
    }
  }
  return found;
}

export type SubUsage = { model: string; input: number; output: number; cacheRead: number };
// The model calls of a conversation's subagents, their own included, that were not counted yet. agy's
// turn usage holds the main model's calls only; each subagent's log has its calls with their tokens.
// `seen` (the last step counted per subagent) is updated in place.
export function subagentUsage(geminiDir: string, sessionId: string, seen: Record<string, number>): SubUsage[] {
  const brain = join(geminiDir, "antigravity-cli", "brain");
  const list = (dir: string): string[] => { try { return readdirSync(dir).sort(); } catch { return []; } };
  const sum = new Map<string, SubUsage>(), walked = new Set<string>([sessionId]);
  const queue = [sessionId];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (!/^[A-Za-z0-9-]+$/.test(id)) continue;
    for (const f of list(join(brain, id, ".system_generated", "subagents"))) {
      const sub = f.replace(/\.json$/, "");
      if (f.endsWith(".json") && !walked.has(sub)) { walked.add(sub); queue.push(sub); }
    }
    if (id === sessionId) continue;
    // a long log is cut into chunks; the whole file holds the newest steps
    const logs = join(brain, id, ".system_generated", "logs"), chunks = join(logs, "chunks", "transcript_full");
    const from = seen[id] ?? -1, steps = new Map<number, Json>();
    for (const file of [...list(chunks).map((n) => join(chunks, n)), join(logs, "transcript_full.jsonl")]) {
      let text = "";
      try { text = readFileSync(file, "utf8"); } catch { continue; }
      for (const line of text.split("\n")) {
        if (!line.includes('"output_tokens"')) continue;
        try { const row = obj(JSON.parse(line)); if (Number(row.step_index) > from) steps.set(Number(row.step_index), row); } catch { /* half written: next turn */ }
      }
    }
    for (const [step, row] of steps) {
      const model = str(row.model) || "gemini", u = sum.get(model) ?? { model, input: 0, output: 0, cacheRead: 0 };
      u.input += Number(row.input_tokens) || 0; u.output += Number(row.output_tokens) || 0; u.cacheRead += Number(row.cache_read_tokens) || 0;
      sum.set(model, u);
      seen[id] = Math.max(seen[id] ?? -1, step);
    }
  }
  return [...sum.values()];
}
