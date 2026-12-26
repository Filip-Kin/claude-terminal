import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

// #region fixtures
const HOOK = join(import.meta.dir, "bin", "ct-ration-hook");
const dir = tmp.dir("ration-hook-");
const rationFile = join(dir, "ration.json");
writeFileSync(rationFile, JSON.stringify({
  computedAt: new Date().toISOString(),
  tracks: {
    weekly: { spent: false, active: false },
    fable: { spent: true, active: true, nextAtLabel: "Sun 03:00" },
  },
}));
const reply = (model: string) => JSON.stringify({ type: "assistant", message: { model, content: [] } });
const slash = (model: string) => JSON.stringify({ type: "user", message: { role: "user", content: `<local-command-stdout>Set model to \`${model}\`</local-command-stdout>` } });
const blocked = JSON.stringify({ type: "system", subtype: "informational", content: "UserPromptSubmit operation blocked by hook:\nFable ration spent" });
let n = 0;
function run(lines: string[], choices?: Record<string, string>, env: Record<string, string> = {}): { decision?: string; reason?: string } {
  const id = `s${n++}`;
  const tp = join(dir, `${id}.jsonl`);
  writeFileSync(tp, lines.join("\n") + "\n");
  const mf = join(dir, `${id}-models.json`);
  writeFileSync(mf, JSON.stringify(choices ? { [id]: choices.pick } : {}));
  const r = Bun.spawnSync(["bash", HOOK], {
    stdin: new TextEncoder().encode(JSON.stringify({ transcript_path: tp, session_id: id })),
    env: { ...process.env, CT_PLAN: "", RATION_FILE: rationFile, CT_PLAN_FILE: join(dir, "no-plan"), CT_MODELS_FILE: mf, ...env },
  });
  const out = r.stdout.toString().trim();
  return out ? JSON.parse(out) : {};
}
// #endregion

test("Fable reply, no switch: blocked with the switch hint", () => {
  const o = run([reply("claude-fable-5-2")]);
  expect(o.decision).toBe("block");
  expect(o.reason).toContain("next at Sun 03:00");
});

test("Fable reply then /model to Opus: not blocked (the deadlock)", () => {
  expect(run([reply("claude-fable-5-2"), slash("claude-opus-5-5"), blocked])).toEqual({});
  expect(run([reply("claude-fable-5-2"), slash("opus (claude-opus-5-5)")])).toEqual({});
});

test("Opus reply then /model to Fable: blocked", () => {
  expect(run([reply("claude-opus-5-5"), slash("fable (claude-fable-5-2)")]).decision).toBe("block");
});

test("Opus reply after an older /model to Fable: not blocked", () => {
  expect(run([slash("claude-fable-5-2"), reply("claude-opus-5-5")])).toEqual({});
});

test("the app's concrete pick beats the transcript; default defers to it", () => {
  expect(run([reply("claude-fable-5-2")], { pick: "opus[1m]" })).toEqual({});
  expect(run([reply("claude-opus-5-5")], { pick: "claude-fable-5-1[1m]" }).decision).toBe("block");
  expect(run([reply("claude-fable-5-2")], { pick: "default" }).decision).toBe("block");
});

test("no model signal: fails open", () => {
  expect(run([blocked])).toEqual({});
});

test("a chat on a connected plan is never blocked; a Shared chat is, whatever the selection says", () => {
  const home = tmp.dir("ration-hook-home-");
  mkdirSync(join(home, "plans", "abcd1234"), { recursive: true });
  writeFileSync(join(home, "plans", "abcd1234", ".credentials.json"), "{}");
  const sel = join(home, "plan");
  writeFileSync(sel, "abcd1234\n");
  const fable = [reply("claude-fable-5-2")];
  expect(run(fable, undefined, { CT_PLAN: "abcd1234" })).toEqual({});
  expect(run(fable, undefined, { CT_PLAN: "shared", CT_PLAN_FILE: sel, HOME: home }).decision).toBe("block");
  // A terminal tab (no CT_PLAN) follows the selection: a full-login plan counts (2026-11-30: only the old token file did).
  expect(run(fable, undefined, { CT_PLAN_FILE: sel, HOME: home })).toEqual({});
  writeFileSync(sel, "zzzz9999\n"); // a selection with no login behind it
  expect(run(fable, undefined, { CT_PLAN_FILE: sel, HOME: home }).decision).toBe("block");
});
