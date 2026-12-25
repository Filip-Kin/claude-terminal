// agy's own log of a conversation (<gemini dir>/antigravity-cli/brain/<session>/.system_generated/).
// ACP sends no output for a web search; the log holds what it found, with its source links.
import { readFileSync } from "fs";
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
