// How agy's own lifecycle hooks (hooks.json, commands only) reach this process: each runs hook-send.ts,
// which hands its JSON to a server on loopback and prints the answer. One path per chat, with a secret in it.
import { join } from "path";
import { obj, type Json } from "./acp";

export type HookHandler = (event: Json) => Promise<Json>;
export const FALLBACK = '{"decision":"force_ask"}'; // no answer: agy asks over ACP, where the same gate decides
const EVENTS = ["PreToolUse", "PostToolUse", "SessionStart", "PreInvocation", "Stop"];
const TIMEOUT_S = 86_400; // an approval card waits for the person

const chats = new Map<string, HookHandler>();
let server: ReturnType<typeof Bun.serve> | undefined;
const listen = () => (server ??= Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 0,
  async fetch(req, srv) {
    srv.timeout(req, 0);
    const chat = chats.get(new URL(req.url).pathname.slice(1));
    if (!chat || req.method !== "POST") return new Response("", { status: 404 });
    try { return Response.json(await chat(obj(await req.json()))); }
    catch (e) { console.error("[gemini] hook:", e); return new Response("", { status: 500 }); }
  },
}));

export function openBridge(handler: HookHandler): { url: string; close: () => void } {
  const key = crypto.randomUUID();
  chats.set(key, handler);
  return { url: `http://127.0.0.1:${listen().port}/${key}`, close: () => void chats.delete(key) };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
// The chat's hooks.json entry. Without a bridge every tool just asks.
export function hooksJson(url: string | null): Json {
  const hook = (command: string) => ({ type: "command", command, timeout: TIMEOUT_S });
  if (!url) return { "app-permissions": { PreToolUse: [{ matcher: "*", hooks: [hook(`cat >/dev/null; echo '${FALLBACK}'`)] }] } };
  const send = `${quote(process.execPath)} ${quote(join(import.meta.dir, "hook-send.ts"))} ${quote(url)}`;
  return { "app-permissions": Object.fromEntries(EVENTS.map((e) => {
    const h = hook(`${send} || echo '${e === "PreToolUse" ? FALLBACK : "{}"}'`);
    return [e, e.endsWith("ToolUse") ? [{ matcher: "*", hooks: [h] }] : [h]];
  })) };
}
