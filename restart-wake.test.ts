// A chat that is idle but holds background work must be in the wake list, however many turns ran
// since it armed that work. 2026-12-25 04:56: four chats with armed check-ins, "0 chat(s) to wake".
import { test, expect } from "bun:test";
import { getOrCreate, discard, wakeSnapshot, wakeText, cronNext, HOLD_PROMPT, RESUME_PROMPT, type Conversation } from "./app-runner";
import { pickWakes } from "./restart-wake";

type Inner = { handle(m: unknown): void; freshProcess: boolean };
const feed = (c: Conversation) => (m: unknown) => (c as unknown as Inner).handle(m);
const init = (id: string) => ({ type: "system", subtype: "init", session_id: id, cwd: "/tmp" });
const tasks = (...ids: string[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((t) => ({ task_id: t, task_type: "local_bash", description: "check-in " + t })) });
const result = { type: "result", subtype: "success", usage: {}, modelUsage: {} };
const tool = (name: string, input: unknown) => ({ type: "assistant", parent_tool_use_id: null, message: { id: "m", content: [{ type: "tool_use", id: "tu", name, input }] } });
const entry = (id: string) => wakeSnapshot().find((e) => e.convId === id);
// A chat whose process has just started, as run() leaves it before the first init.
function chat(id: string, spawnName?: string): Conversation {
  const c = getOrCreate(id, { cwd: "/tmp", ...(spawnName ? { spawnName } : {}) });
  (c as unknown as Inner).freshProcess = true;
  return c;
}

// The record of 04:54 to 04:56: coc-lead re-armed its check-in, then a peer message ran one more turn.
for (const [who, name] of [["page chat", undefined], ["spawned chat", "simcore"]] as const)
  test(`${who}: a check-in armed in an earlier turn is still in the wake list`, () => {
    const id = "wake-" + who.replace(" ", "-");
    const h = feed(chat(id, name));
    h(init(id)); h(tasks("b1tyuh5yb")); h(result);
    h(init(id)); h(result);
    h(init(id)); h(result);
    const e = entry(id);
    expect(e).toMatchObject({ interrupted: false, holds: true, work: ["bash: check-in b1tyuh5yb"] });
    expect(wakeText(e!)).toBe(HOLD_PROMPT + "\nIt was running:\n- bash: check-in b1tyuh5yb");
    h(tasks()); // the task ended: nothing to wake for
    expect(entry(id)).toBeUndefined();
    discard(id);
  });

test("a scheduled wakeup and a cron job outlive the next turn", () => {
  for (const [name, input] of [["ScheduleWakeup", { delaySeconds: 1800 }], ["CronCreate", { cron: "17 * * * *", recurring: true }]] as const) {
    const id = "wake-" + name, h = feed(chat(id));
    h(init(id)); h(tool(name, input)); h(result);
    h(init(id)); h(result);
    expect(entry(id)).toMatchObject({ interrupted: false, holds: true });
    discard(id);
  }
});

test("a new process starts with none of the old one's work", () => {
  const id = "wake-fresh", c = chat(id), h = feed(c);
  h(init(id)); h(tasks("a")); h(result);
  (c as unknown as Inner).freshProcess = true;
  h(init(id)); h(result);
  expect(entry(id)).toBeUndefined();
  discard(id);
});

test("a chat cut off mid-turn is woken to continue the turn", () => {
  const id = "wake-turn", c = chat(id), h = feed(c);
  h(init(id)); c.setPhase("tool");
  expect(entry(id)?.interrupted).toBe(true);
  expect(wakeText(entry(id)!)).toBe(RESUME_PROMPT);
  c.setPhase("idle");
  discard(id);
});

test("a one-shot cron job holds until it has fired, not for 7 days", () => {
  const from = new Date(2026, 11, 25, 4, 50).getTime();
  expect(cronNext("55 4 25 12 *", from)).toBe(from + 5 * 60_000);
  expect(cronNext("*/30 * * * *", from)).toBe(from + 10 * 60_000);
  expect(cronNext("0 0 1 6 *", from)).toBeNull();
  expect(cronNext("nonsense", from)).toBeNull();
});

test("a deliberate restart soon after another still wakes; a crash loop and an old file do not", () => {
  const now = 1_800_000_000_000, min = 60_000;
  const e = (sig?: string, at = now) => [{ convId: "c", at, ...(sig ? { sig } : {}) }];
  expect(pickWakes(e("SIGTERM"), { c: now - 13 * min }, now).wake.length).toBe(1); // old file format, 2026-12-06 21:02
  expect(pickWakes(e("SIGTERM"), { c: [now - 3 * min, now - 2 * min, now - min] }, now).skipped.length).toBe(1);
  expect(pickWakes(e(), { c: [now - min] }, now).skipped.length).toBe(1);
  expect(pickWakes(e(), { c: [now - 16 * min] }, now)).toMatchObject({ skipped: [], woken: { c: [now] } });
  expect(pickWakes(e("SIGTERM", now - 7 * 60 * min), {}, now).stale.length).toBe(1);
});
