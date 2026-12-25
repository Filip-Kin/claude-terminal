import { test, expect, afterAll } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync, existsSync } from "fs";
import { dirname, join } from "path";
import { INSTRUCTIONS_MAX, memoryDir, providerInstructions } from "./provider-instructions";
import { needsApproval, type GateCall } from "./plugins";
import { tmpTracker } from "./tmpdirs";

const tmp = tmpTracker();
afterAll(tmp.clean);
const put = (file: string, body: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); };

test("the memory folder is Claude Code's for the working folder", () => {
  const root = tmp.dir("ct-ins-"), config = join(root, "config"), plain = join(root, "My_dir.v2", "x y");
  mkdirSync(plain, { recursive: true });
  expect(memoryDir(plain, config)).toBe(join(config, "projects", plain.replace(/[^a-zA-Z0-9]/g, "-"), "memory"));
  expect(memoryDir(plain, config)).toContain("-My-dir-v2-x-y/memory");
  // a repository: one folder for its subfolders and worktrees
  const repo = join(root, "repo"), key = repo.replace(/[^a-zA-Z0-9]/g, "-");
  mkdirSync(join(repo, ".git", "worktrees", "wt"), { recursive: true });
  mkdirSync(join(repo, "sub"));
  put(join(repo, ".git", "worktrees", "wt", "commondir"), "../..\n");
  put(join(root, "wt", ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`);
  for (const cwd of [repo, join(repo, "sub"), join(root, "wt")]) expect(memoryDir(cwd, config)).toBe(join(config, "projects", key, "memory"));
  put(join(config, "settings.json"), JSON.stringify({ autoMemoryDirectory: join(root, "elsewhere") }));
  expect(memoryDir(repo, config)).toBe(join(root, "elsewhere"));
});

test("shared file, provider file, memory, in that order; includes to depth 3, once each, missing and cycles skipped", () => {
  const root = tmp.dir("ct-ins-"), config = join(root, "config"), cwd = join(root, "work");
  mkdirSync(cwd, { recursive: true });
  put(join(config, "AGENTS.md"), "shared top\n@rules/one.md\n@rules/gone.md\nmail @someone about x.md\n");
  put(join(config, "rules", "one.md"), "depth one\n@two.md\n@../AGENTS.md");
  put(join(config, "rules", "two.md"), `depth two\n@${join(root, "three.md")}`);
  put(join(root, "three.md"), "depth three\n@four.md");
  put(join(root, "four.md"), "depth four");
  put(join(config, "GEMINI.md"), "gemini only\n@rules/two.md");
  put(join(config, "CODEX.md"), "codex only");
  put(join(memoryDir(cwd, config), "MEMORY.md"), "- [Fact](fact.md): a fact\n");
  const logs: string[] = [];
  const { text } = providerInstructions("gemini", cwd, (l) => logs.push(l), config);
  const order = ["shared top", "depth one", "depth two", "depth three", "mail @someone about x.md", "gemini only", "## Memory", "- [Fact](fact.md): a fact"].map((s) => text.indexOf(s));
  expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]))).toBe(true);
  expect(text).not.toContain("depth four");
  expect(text).not.toContain("codex only");
  expect(text.split("depth two").length).toBe(2);
  expect(logs.join("\n")).toContain(join(config, "rules", "gone.md"));
  expect(logs.join("\n")).toContain(`${join(root, "four.md")} skipped`);
  expect(providerInstructions("codex", cwd, () => {}, config).text).toContain("codex only");
  // no files at all: only the memory block, and the folder is made
  const bare = providerInstructions("gemini", cwd, () => {}, join(root, "empty"));
  expect(bare.text).not.toContain("## Instructions");
  expect(bare.text).toContain("(empty)");
  expect(existsSync(bare.access.dir)).toBe(true);
});

test("the instructions are capped", () => {
  const root = tmp.dir("ct-ins-"), config = join(root, "config"), logs: string[] = [];
  put(join(config, "AGENTS.md"), "a".repeat(INSTRUCTIONS_MAX - 10));
  put(join(config, "GEMINI.md"), "b".repeat(100));
  const { text } = providerInstructions("gemini", root, (l) => logs.push(l), config);
  expect(text.length).toBeLessThan(INSTRUCTIONS_MAX + 2000);
  expect(text).toContain("b".repeat(10));
  expect(text).not.toContain("b".repeat(11));
  expect(logs.join("\n")).toContain("cut at");
});

test("memory notes and the instruction files need no card; everything else in the config folder does", () => {
  const home = tmp.dir("ct-ins-"), config = join(home, ".claude");
  const { access } = providerInstructions("gemini", home, () => {}, config);
  put(join(config, ".credentials.json"), "{}");
  symlinkSync(join(config, ".credentials.json"), join(access.dir, "link.md"));
  const call = (name: string, kind: string, file_path: string): GateCall => ({ id: "c", name, kind, input: { file_path } });
  const asks = (name: string, kind: string, path: string) => needsApproval(call(name, kind, path), home, access);
  for (const path of [join(access.dir, "MEMORY.md"), join(access.dir, "reference_token.md")]) {
    expect([asks("Read", "read", path), asks("Write", "edit", path), asks("Edit", "edit", path)]).toEqual([false, false, false]);
  }
  for (const file of ["AGENTS.md", "GEMINI.md"]) expect([asks("Read", "read", join(config, file)), asks("Write", "edit", join(config, file))]).toEqual([false, true]);
  for (const path of [join(config, ".credentials.json"), join(config, "settings.json"), join(config, "CLAUDE.md"), join(access.dir, "link.md"), join(access.dir, "..", "x.md"), `${access.dir}-other/x.md`]) expect([path, asks("Read", "read", path)]).toEqual([path, true]);
  expect(asks("Write", "edit", join(access.dir, "link.md"))).toBe(true);
  expect(asks("Bash", "execute", join(access.dir, "x.md"))).toBe(true);
  expect(needsApproval(call("Read", "read", join(access.dir, "MEMORY.md")), home)).toBe(true); // without the exception it is a hidden path
});
