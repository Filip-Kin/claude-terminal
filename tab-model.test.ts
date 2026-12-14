import { test, expect, afterAll } from "bun:test";
import { writeFileSync } from "node:fs";

import { join } from "node:path";
import { currentModel } from "./tab-model.ts";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

const dir = tmp.dir("tab-model-");
const none = join(dir, "no-models.json");
const asst = (model: string) => JSON.stringify({ type: "assistant", message: { model, content: [] } });
const setModel = (m: string) => JSON.stringify({ type: "user", message: { content: `<local-command-stdout>Set model to \`${m}\`</local-command-stdout>` } });
const user = JSON.stringify({ type: "user", message: { content: "hi" } });
function tr(name: string, lines: string[]): string { const p = join(dir, name); writeFileSync(p, lines.join("\n") + "\n"); return p; }

test("Fable transcript", () => {
  expect(currentModel("s", tr("f.jsonl", [user, asst("claude-fable-5-2"), user]), none)).toMatch(/fable/i);
});
test("Opus transcript", () => {
  const m = currentModel("s", tr("o.jsonl", [user, asst("claude-opus-5-5")]), none);
  expect(m).toBe("claude-opus-5-5");
  expect(m).not.toMatch(/fable/i);
});
test("synthetic replies are skipped", () => {
  expect(currentModel("s", tr("syn.jsonl", [asst("claude-opus-5-5"), asst("<synthetic>")]), none)).toBe("claude-opus-5-5");
});
test("/model switch after the last reply wins; reply after the switch wins back", () => {
  expect(currentModel("s", tr("sw1.jsonl", [asst("claude-opus-5-5"), setModel("fable (claude-fable-5-2)")]), none)).toMatch(/fable/i);
  expect(currentModel("s", tr("sw2.jsonl", [setModel("fable (claude-fable-5-2)"), asst("claude-opus-5-5")]), none)).toBe("claude-opus-5-5");
});
test("app pick decides; default falls through", () => {
  const mf = join(dir, "models.json");
  writeFileSync(mf, JSON.stringify({ a: "claude-fable-5-2", b: "default" }));
  const p = tr("p.jsonl", [asst("claude-opus-5-5")]);
  expect(currentModel("a", p, mf)).toBe("claude-fable-5-2");
  expect(currentModel("b", p, mf)).toBe("claude-opus-5-5");
});
test("cache follows file changes", () => {
  const p = tr("c.jsonl", [asst("claude-opus-5-5")]);
  expect(currentModel("s", p, none)).toBe("claude-opus-5-5");
  writeFileSync(p, asst("claude-opus-5-5") + "\n" + setModel("fable (claude-fable-5-2)") + "\n");
  expect(currentModel("s", p, none)).toMatch(/fable/i);
});
test("missing, empty, no path, no model -> null", () => {
  expect(currentModel("s", join(dir, "nope.jsonl"), none)).toBeNull();
  expect(currentModel("s", tr("e.jsonl", []), none)).toBeNull();
  expect(currentModel("s", null, none)).toBeNull();
  expect(currentModel(null, tr("u.jsonl", [user]), none)).toBeNull();
});
