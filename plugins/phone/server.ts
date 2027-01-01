import type { PluginCtx } from "../../plugins";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { acquire, clampMin, DEFAULT_MIN, drivesPhone, foreignLock, MAX_MIN, mutate, read, release, summary, type Msg, type Settings } from "./core.ts";
import { otherCopy } from "./copy.ts";
import { startWatch } from "./watch.ts";

const g = globalThis as { __phoneWatch?: () => void };

// The same request a restart wake sends: it reaches an open chat and reopens a closed one.
async function send(m: Msg): Promise<void> {
  const cfg = JSON.parse(readFileSync(join(import.meta.dir, "../../config.json"), "utf8")) as { port?: number; owner: string };
  const res = await fetch(`http://127.0.0.1:${process.env.PORT || cfg.port || 7682}/app/api/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Remote-User": cfg.owner },
    body: JSON.stringify({ resume: m.chat, text: `[Phone plug-in] ${m.text}`, cid: `phone-${m.id}` }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

export default function (ctx: PluginCtx) {
  g.__phoneWatch?.(); // a reload: the watcher of the last load ends first
  g.__phoneWatch = undefined;
  // settings.json in the state folder: read at every load, so a change needs no server restart.
  const file = join(ctx.stateDir, "settings.json");
  const set = { ...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}), ...ctx.config } as Partial<Settings>;
  if (!set.laptop || !set.serial) return ctx.log(`not set up: ${file} needs laptop and serial`);
  const settings = set as Settings;
  g.__phoneWatch = startWatch(ctx.stateDir, settings, send, ctx.log);

  const z = ctx.z, dir = ctx.stateDir;
  const note = z.string().max(200).optional();
  ctx.tool("phone_status", "Is the phone connected to the laptop, who holds its lock, who waits, who subscribed.", {}, (_a, call) => summary(read(dir), foreignLock(), call.conversationId));
  ctx.tool("phone_subscribe", "Get a message in this chat each time the phone connects to the laptop over adb (a closed chat is reopened). once: only the next time.", { note: note.describe("Given back with the message: what to do then"), once: z.boolean().optional() }, (a, call) => mutate(dir, (s) => {
    s.subs = [...s.subs.filter((x) => x.chat !== call.conversationId), { chat: call.conversationId, once: a.once === true, note: String(a.note ?? "") }];
    return `Subscribed${a.once ? " for the next connection" : ""}.${s.connected ? " The phone is connected now." : ""}`;
  }));
  ctx.tool("phone_unsubscribe", "Stop the connect messages in this chat.", {}, (_a, call) => mutate(dir, (s) => {
    s.subs = s.subs.filter((x) => x.chat !== call.conversationId);
    return "Unsubscribed.";
  }));
  ctx.tool("phone_lock", `Take the phone, or a place in line for it. Queued: end your turn, a message arrives when it is yours. Call it again while you hold it to renew. Default ${DEFAULT_MIN} minutes, at most ${MAX_MIN}.`, { minutes: z.number().optional(), note: note.describe("What you will do on the phone") }, (a, call) =>
    mutate(dir, (s, f) => acquire(s, f, { owner: call.conversationId, wake: true, minutes: clampMin(a.minutes), note: String(a.note ?? ""), copy: call.run })));
  ctx.tool("phone_unlock", "Give the phone up (or leave the line). The next chat gets it.", {}, (_a, call) => mutate(dir, (s, f) => release(s, f, call.conversationId, Date.now(), call.run)));

  ctx.hooks.preToolUse("^Bash$", (ev, call) => {
    const lock = read(dir).lock;
    if (!lock || lock.until <= Date.now() || !drivesPhone(String(ev.input.command ?? ""), settings)) return;
    if (otherCopy(lock, ev.conversationId, call.run)) return { decision: "deny", reason: "Phone locked by another copy of this chat." };
    if (lock.owner === ev.conversationId) return;
    return { decision: "deny", reason: `Phone locked by ${lock.owner}. Call phone_lock to get in line.` };
  });

  ctx.prompt(
    `- Filip's phone (adb serial ${settings.serial} on the laptop, ssh ${settings.laptop}) is shared by all chats. Before you tap, type, install or screenshot on it: phone_lock, and phone_unlock when done (mcp__plugin-phone__*). phone_subscribe wakes a chat when the phone connects. A shell or script uses the \`phone\` command (status, lock --wait, unlock).`,
  );
}
