// bypass-check.ts — prove the agent SDK installed next to this file still runs tools under
// bypassPermissions with no prompt. Used by ct-auto-update before and after an SDK bump.
//
// Copy (or run) this file from a directory whose node_modules holds the SDK under test: bun
// resolves the import from the script's own location, so the scratch copy tests the NEW SDK
// while the service keeps running the old one.
//
// Usage: bun run bypass-check.ts <scratch-dir>
// Exit 0 + "BYPASS_OK <cli-version>" when Bash ran, the marker file exists and nothing was denied.
import { query } from "@anthropic-ai/claude-agent-sdk";
import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// persistSession: false writes no transcript, so the run's tokens go to usage-events (usageEventsDir in
// transcripts.ts). Inline, not imported: ct-auto-update runs a copy of this file from a scratch dir.
const USAGE_DIR = `${process.env.HOME ?? "/home/filip"}/.claude/usage-events/filip`;
function recordUsage(result: any): void {
  try {
    const u = result.usage ?? {};
    const model = Object.keys(result.modelUsage ?? {})[0] ?? "claude-haiku";
    const usage = Object.fromEntries(["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].map((k) => [k, u[k] ?? 0]));
    mkdirSync(USAGE_DIR, { recursive: true });
    appendFileSync(`${USAGE_DIR}/ct-bypass-check.jsonl`, JSON.stringify({ timestamp: new Date().toISOString(), type: "assistant", message: { model, usage } }) + "\n");
  } catch (e) { console.error("[usage-event]", e instanceof Error ? e.message : e); }
}

const dir = process.argv[2];
if (!dir) { console.error("usage: bypass-check.ts <scratch-dir>"); process.exit(2); }
const marker = join(dir, "bypass-ok");
rmSync(marker, { force: true });

let version = "?", mode = "?", denials = -1, subtype = "?";
const q = query({
  prompt: `Run exactly this bash command and reply only with its output: touch ${marker} && echo BYPASS_OK`,
  options: { cwd: dir, model: "haiku", permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, persistSession: false } as any,
});
const timer = setTimeout(() => { console.error("BYPASS_FAIL timeout"); process.exit(1); }, 120_000);
for await (const m of q as any) {
  if (m.type === "system" && m.subtype === "init") { version = m.claude_code_version; mode = m.permissionMode; }
  if (m.type === "result") { subtype = m.subtype; denials = m.permission_denials?.length ?? 0; recordUsage(m); }
}
clearTimeout(timer);
const ok = mode === "bypassPermissions" && subtype === "success" && denials === 0 && existsSync(marker);
console.log(`${ok ? "BYPASS_OK" : "BYPASS_FAIL"} ${version} mode=${mode} result=${subtype} denials=${denials} marker=${existsSync(marker)}`);
rmSync(marker, { force: true });
process.exit(ok ? 0 : 1);
