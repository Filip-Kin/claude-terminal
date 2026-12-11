// Fixture plug-in for plugins.test.ts: one tool that shows a widget, one route, one prompt line.
import type { PluginCtx } from "../../plugins";

export default function (ctx: PluginCtx) {
  ctx.prompt("- echo: test plug-in");
  ctx.tool("ask_pad", "Show the pad and return its text", { hint: ctx.z.string().optional() }, async (args, call) => {
    const r = await call.showWidget("pad", { hint: String(args.hint ?? "") }, "Pad");
    return "cancelled" in r ? "cancelled" : JSON.stringify(r.data);
  });
  ctx.hooks.preToolUse("^Bash$", (ev) => (String(ev.input.command || "").includes("echo-forbidden") ? { decision: "deny", reason: "echo fixture refuses it" } : undefined));
  ctx.route("GET", "ping", () => Response.json({ pong: ctx.id, config: ctx.config }));
}
