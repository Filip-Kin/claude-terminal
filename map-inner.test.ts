// The subagents of a chat on the map (map-inner.ts).
import { test, expect, afterAll } from "bun:test";
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { LINGER_MS, innerStore } from "./map-inner";

const tmp = tmpTracker();
afterAll(tmp.clean);
const say = (text: string, stop: string | null = null) => JSON.stringify({ type: "assistant", cwd: "/p", message: { model: "claude-sonnet-5-6", stop_reason: stop, content: [{ type: "text", text }] } }) + "\n";

test("two running subagents have their own lines; an ended one stays ten minutes, then goes", async () => {
  const dir = tmp.dir("ct-inner-"), parent = join(dir, "chat.jsonl"), sub = join(dir, "chat", "subagents");
  mkdirSync(sub, { recursive: true });
  writeFileSync(parent, "{}\n");
  for (const [agent, name] of [["aaaa1", "Map client"], ["bbbb2", "Map server"]]) {
    writeFileSync(join(sub, `agent-${agent}.meta.json`), JSON.stringify({ description: name }));
    writeFileSync(join(sub, `agent-${agent}.jsonl`), say(`working on ${name}`, "tool_use"));
  }
  let t = Date.now();
  const store = innerStore(() => t);
  await store.read("chat", parent);
  expect(store.list("chat").map((a) => [a.key, a.label, a.model, a.lines, a.endedAt]).sort()).toEqual([
    ["sub:aaaa1", "Map client", "claude-sonnet-5-6", ["working on Map client"], undefined],
    ["sub:bbbb2", "Map server", "claude-sonnet-5-6", ["working on Map server"], undefined]]);
  appendFileSync(join(sub, "agent-aaaa1.jsonl"), say("done", "end_turn"));
  const ended = new Date(t);
  utimesSync(join(sub, "agent-aaaa1.jsonl"), ended, ended);
  t += 3000;
  store.read("chat", parent);
  await Bun.sleep(100);
  const one = store.list("chat").find((a) => a.agent === "aaaa1")!;
  expect(one.lines).toEqual(["working on Map client", "done"]);
  expect(one.endedAt).toBeDefined();
  // still there at nine minutes, gone after ten
  expect(store.list("chat", t + 9 * 60_000).map((a) => a.agent).sort()).toEqual(["aaaa1", "bbbb2"]);
  expect(store.list("chat", t + LINGER_MS + 1).map((a) => a.agent)).toEqual(["bbbb2"]);
});

test("an agent the parent was told had stopped is ended", async () => {
  const dir = tmp.dir("ct-inner2-"), parent = join(dir, "chat.jsonl"), sub = join(dir, "chat", "subagents");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "agent-cccc3.jsonl"), say("half way", "tool_use"));
  writeFileSync(parent, JSON.stringify({ type: "queue-operation", timestamp: new Date(Date.now() + 1000).toISOString(), content: "<task-notification><task-id>cccc3</task-id><status>killed</status></task-notification>" }) + "\n");
  const store = innerStore();
  await store.read("chat", parent);
  expect(store.list("chat")[0].endedAt).toBeDefined();
});
