// Real turns through the provider, on the signed-in Google account (it uses quota):
//   bun plugins/gemini/live-check.ts ["prompt"] [model]
// A first turn, a second on a new process to check resume, a third that asks a question card through
// the chat-tools bridge, then a shell call that is refused and one that is allowed. Prints every
// message query() yields and every call the permission gate is asked about; CT_ACP_TRACE=<file> keeps the
// raw ACP lines too.
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { bridgeMcp } from "../../mcp-bridge";
import { needsApproval, type PluginCtx, type ProviderSpec } from "../../plugins";
import plugin from "./server";

const dir = mkdtempSync(join(tmpdir(), "gemini-live-"));
let spec: ProviderSpec | undefined;
const ctx: PluginCtx = {
  id: "gemini", dir: import.meta.dir, config: { guestShareDir: join(dir, "no-share") }, stateDir: dir, z, log: (...a) => console.log("[log]", ...a),
  tool: () => {}, route: () => {}, prompt: () => {}, hooks: { preToolUse: () => {}, postToolUse: () => {} },
  provider: (s) => { spec = s; },
};
await plugin(ctx);
if (!spec) throw new Error("no provider registered");
console.log("models:", JSON.stringify((await spec.models(null)).map((m) => m.id)));
console.log("limits:", JSON.stringify(await spec.plans!.limits!(null, process.argv[3])));

const ui = createSdkMcpServer({ name: "app-ui", tools: [tool("ask_user", "Ask the user a question and let them answer in the UI.", { question: z.string(), options: z.array(z.object({ label: z.string() })).optional() }, async (a) => {
  console.log("[ask_user called]", JSON.stringify(a));
  return { content: [{ type: "text" as const, text: "Blue" }] };
})] });

const sessionId = crypto.randomUUID();
let failed = false;
async function turn(text: string, resume: boolean, tools = false, refuse = false) {
  async function* prompt() {
    yield { type: "user" as const, message: { role: "user" as const, content: text }, parent_tool_use_id: null };
  }
  const bridge = await bridgeMcp(tools ? { "app-ui": ui } : {});
  const q = spec!.query({
    prompt: prompt(),
    options: {
      cwd: dir, ...(process.argv[3] ? { model: process.argv[3] } : {}), ...(resume ? { resume: sessionId } : { sessionId }),
      systemPrompt: "You are replying inside a chat UI. Keep answers short.", mcpServers: bridge.servers as never, env: { ...process.env },
      transcriptDir: join(dir, "transcripts"),
      approve: async (call) => {
        const card = needsApproval(call, dir), allow = !card || !refuse;
        console.log("[gate]", JSON.stringify({ name: call.name, kind: call.kind, input: call.input, card, allow }));
        return { allow };
      },
      done: async (call) => { console.log("[done]", call.name); },
      startup: async () => "",
    },
  });
  console.log(`--- turn (${resume ? "resume" : "new"}): ${text}`);
  for await (const m of q) {
    console.log(JSON.stringify(m));
    const r = m as { type?: string; subtype?: string };
    if (r.type === "result") { failed ||= r.subtype !== "success"; break; }
  }
  q.close();
  bridge.close();
}
await turn(process.argv[2] || "search the web: what is the newest Bun release version, cite the URL", false);
const one = process.argv[4] === "one"; // only the first prompt
if (!failed && !one) await turn("Which URL did you cite in your last answer? Answer from memory, no tools.", true);
if (!failed && !one) await turn("Ask me with the ask_user tool which colour I like (Blue or Red), then tell me my answer.", true, true);
const shell = "Run the shell command `echo gate-ok` with your command tool and tell me its output.";
if (!failed && !one) await turn(shell, true, false, true);
if (!failed && !one) await turn(shell, true);
console.log("state:", dir);
process.exit(failed ? 1 : 0);
