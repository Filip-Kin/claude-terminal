// Fixture provider for plugins.test.ts: answers "echo: <prompt>" and writes a Claude-format transcript.
import type { PluginCtx, ProviderQueryArgs } from "../../plugins";
import { appendFileSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";

export default function (ctx: PluginCtx) {
  ctx.provider({
    id: "fake-llm",
    label: "Fake",
    ...(ctx.config.icons ? { icon: "<svg id='provider'/>" } : {}),
    models: () => [{ id: "fake-1", label: "Fake 1" }, ...(ctx.config.icons ? [{ id: "fake-2", label: "Fake 2", icon: "<svg id='model'/>" }] : [])],
    owns: (m) => m.startsWith("fake-"),
    query: (args: ProviderQueryArgs) => {
      const o = args.options;
      const sid = o.resume || o.sessionId || crypto.randomUUID();
      const dir = join(o.transcriptDir, o.cwd.replace(/[^A-Za-z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${sid}.jsonl`);
      const line = (o2: Record<string, unknown>) => appendFileSync(file, JSON.stringify({ ...o2, sessionId: sid, cwd: o.cwd, timestamp: new Date().toISOString(), uuid: crypto.randomUUID(), entrypoint: "sdk-ts" }) + "\n");
      let closed = false, stopped = false;
      async function* run() {
        yield { type: "system", subtype: "init", session_id: sid, cwd: o.cwd, model: o.model || "fake-1", tools: [], mcp_servers: [] };
        for await (const u of args.prompt) {
          if (closed) return;
          const c = u.message.content;
          const text = typeof c === "string" ? c : c.map((b) => ("text" in b ? b.text : "")).join("");
          line({ type: "user", message: { role: "user", content: text } });
          await new Promise((r) => setTimeout(r, Number(ctx.config.delayMs ?? 1500))); // a real model takes a while
          stopped = false;
          // A setup message names one file: read it. With config.loopTools, keep calling that many times.
          const named = /Everything you need is in one file: (\S+\.md)\. /.exec(text)?.[1];
          let read = "";
          for (let n = 0; named && !stopped && !closed && n < Number(ctx.config.loopTools ?? 1); n++) {
            const call = { id: `toolu_${crypto.randomUUID()}`, name: "Read", kind: "read", input: { file_path: named } };
            const use = { id: `msg_${crypto.randomUUID()}`, role: "assistant", model: o.model || "fake-1", content: [{ type: "tool_use", id: call.id, name: call.name, input: call.input }] };
            line({ type: "assistant", message: use });
            yield { type: "assistant", message: use, parent_tool_use_id: null, session_id: sid };
            const { allow } = await o.approve(call);
            const content = allow ? readFileSync(named, "utf8") : "Refused";
            const result = { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content, is_error: !allow }] };
            line({ type: "user", message: result });
            yield { type: "user", message: result, parent_tool_use_id: null, session_id: sid };
            if (allow) read = `read ${Buffer.byteLength(content)} bytes`;
          }
          const reply = named ? (stopped ? "stopped" : read || "not read") : `echo: ${text}`;
          const id = `msg_${crypto.randomUUID()}`;
          yield { type: "stream_event", event: { type: "message_start", message: { id } }, parent_tool_use_id: null };
          yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, parent_tool_use_id: null };
          yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } }, parent_tool_use_id: null };
          yield { type: "stream_event", event: { type: "content_block_stop", index: 0 }, parent_tool_use_id: null };
          const msg = { id, role: "assistant", model: o.model || "fake-1", content: [{ type: "text", text: reply }], usage: { input_tokens: 1, output_tokens: 2 } };
          line({ type: "assistant", message: msg });
          yield { type: "assistant", message: msg, parent_tool_use_id: null, session_id: sid };
          yield { type: "result", subtype: "success", session_id: sid, duration_ms: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 2 }, modelUsage: {} };
        }
      }
      const it = run();
      return { [Symbol.asyncIterator]: () => it, close: () => { closed = true; void it.return(undefined); }, interrupt: async () => { stopped = true; } };
    },
  });
}
