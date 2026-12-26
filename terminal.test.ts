// The terminal tools against a real tmux, on a tmux server of its own.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ct-term-"));
process.env.CT_TERM_SOCKET = `ct-test-${process.pid}`;
process.env.HOME = home;
writeFileSync(join(home, ".profile"), "PS1='$ '\n");
const T = await import("./terminal");

const chat = { id: "11111111-test", cwd: home };
const text = (r: { content: { text: string }[] }) => r.content[0].text;
const run = async (command: string, timeout?: number) => text(await T.runTool(chat, { command, timeout }));

beforeAll(async () => { await T.setupTerminal({ stateDir: join(home, "state"), cwd: home }); });
afterAll(async () => { await T.endTerminals(); rmSync(home, { recursive: true, force: true }); });

test("output, exit code, and the shell keeps its state", async () => {
  expect(await run("echo hello")).toBe("hello\n[exit code 0]");
  expect(await run("ls /nonexistent-x")).toContain("[exit code 2]");
  expect(await run("false")).toBe("[exit code 1]");
  expect(await run("cd /tmp && X=5")).toBe("[exit code 0]");
  expect(await run('echo "$PWD $X"')).toBe("/tmp 5\n[exit code 0]");
});

test("quotes, Unicode, exclamation marks, several lines", async () => {
  expect(await run(`printf '%s\\n' "a 'b' \\"c\\" \\\\ $((1+1)) héllo ✓ 漢字 !!"`)).toBe(`a 'b' "c" \\ 2 héllo ✓ 漢字 !!\n[exit code 0]`);
  expect(await run("for i in 1 2 3; do\n\techo n$i\ndone\necho after\n\ncat <<'EOF'\nraw $X\nEOF\n(exit 7)")).toBe("n1\nn2\nn3\nafter\nraw $X\n[exit code 7]");
});

test("over 1 MB of output is cut to its start and end", async () => {
  const out = await run("echo FIRST; seq 1 200000; echo LAST", 60);
  expect(out.length).toBeLessThan(31_000);
  expect(out.startsWith("FIRST\n1\n2\n")).toBe(true);
  expect(out).toContain("left out");
  expect(out.endsWith("199999\n200000\nLAST\n[exit code 0]")).toBe(true);
}, 60_000);

test("a command that asks: still running, send answers, read waits", async () => {
  const first = await run('read -p "Name: " n && echo "hi $n"', 1);
  expect(first).toContain("Name:");
  expect(first).toContain("still running");
  expect(await run("echo no")).toContain("busy");
  await T.sendTool(chat, { text: "Ada", enter: true });
  expect(text(await T.readTool(chat, { wait: 5 }))).toContain("hi Ada");
  expect(await run("echo next")).toBe("next\n[exit code 0]");
});

test("the Bash checks: a refused command is not typed, send cannot enter one at the prompt", async () => {
  const seen: string[] = [];
  const c = { id: "77777777-test", cwd: home,
    beforeCommand: async (command: string) => { seen.push(command); return command.includes("push") ? { refused: "No push", command, context: "" } : { command, context: "noted" }; },
    afterCommand: async (command: string, output: string) => `after ${command}: ${output}` };
  const no = await T.runTool(c, { command: "git push" });
  expect([no.isError, text(no)]).toEqual([true, "No push"]);
  expect((await T.runTool(c, { command: "echo ok" })).content.map((x) => x.text)).toEqual(["ok\n[exit code 0]", "noted", "after echo ok: ok"]);
  for (const a of [{ text: "git push", enter: true }, { text: "git push\n" }, { text: "git push", keys: ["Enter"] }, { keys: ["C-m"] }]) expect((await T.sendTool(c, a)).isError).toBe(true);
  expect(text(await T.readTool(c, {}))).not.toContain("push");
  await T.runTool(c, { command: "bash --norc", timeout: 1 });
  expect(text(await T.sendTool(c, { text: "git push", enter: true }))).toBe("No push"); // a shell in the shell
  expect(seen.at(-1)).toBe("git push");
  await T.closeShell("ct-77777777");
});

test("C-c interrupts", async () => {
  expect(await run("sleep 30", 1)).toContain("still running");
  expect(await run("echo no")).toContain("busy");
  await T.sendTool(chat, { keys: ["C-c"] });
  expect(text(await T.readTool(chat, { wait: 5 }))).toContain("exit code 130");
  expect((await T.sendTool(chat, { keys: ["C-c; kill-server"] })).isError).toBe(true);
});

test("a half typed line of the person is kept", async () => {
  const s = await T.shellOf(chat.id, chat.cwd);
  s.input("echo mine");
  await Bun.sleep(200);
  expect(await run("echo theirs")).toBe("theirs\n[exit code 0]");
  await Bun.sleep(300);
  expect((await s.screen()).split("\n").at(-1)).toBe("$ echo mine");
  s.input("\r");
  await Bun.sleep(300);
  expect(await s.screen()).toContain("\nmine\n");
});

test("a person typing while a command runs", async () => {
  const s = await T.shellOf(chat.id, chat.cwd);
  const p = run("sleep 1; echo end");
  await Bun.sleep(500);
  s.input("echo typed-meanwhile\r");
  expect(await p).toContain("end\n[exit code 0]");
  await Bun.sleep(500);
  expect(await s.screen()).toContain("\ntyped-meanwhile\n");
});

test("an unfinished command says so", async () => {
  expect(await run('echo "open', 2)).toContain("did not start");
  await T.sendTool(chat, { keys: ["C-c"] });
  expect(await run("echo ok")).toBe("ok\n[exit code 0]");
});

test("the shell knows its chat, and exit ends it", async () => {
  expect(await run('echo "$CT_MEM_CHAT"')).toBe(`${chat.id}\n[exit code 0]`);
  expect(await run("exit 3")).toContain("the shell ended");
  expect(await run("echo again")).toBe("again\n[exit code 0]");
});

test("an edited chat keeps its shell, a day without use ends it", async () => {
  await run("Y=kept");
  await T.terminalRenamed(chat.id, "22222222-test");
  expect(text(await T.runTool({ id: "22222222-test", cwd: home }, { command: "echo $Y" }))).toBe("kept\n[exit code 0]");
  const get = async () => ((await T.terminalRoute(new Request("http://x/"), async () => undefined)).body as { sessions: { id: string }[] }).sessions.map((s) => s.id);
  expect(await get()).toEqual(["ct-22222222"]);
  await T.sweep(Date.now() + 25 * 3600_000);
  expect(await get()).toEqual([]);
});

test("a viewer gets what is there and then what comes", async () => {
  await run("echo before-viewer");
  const s = await T.shellOf(chat.id, chat.cwd);
  let got = "";
  const v = { send: (b: Uint8Array) => { got += new TextDecoder().decode(b); }, end: () => {} };
  await s.join(v);
  expect(got).toContain("before-viewer");
  await run("echo after-viewer");
  expect(got).toContain("after-viewer");
  s.leave(v);
});

test("a viewer of a full screen program gets the history under it", async () => {
  await run("seq 1 100; echo under-it");
  const s = await T.shellOf(chat.id, chat.cwd);
  await run("tput smcup; echo ON-TOP; sleep 20", 1);
  let got = "";
  const v = { send: (b: Uint8Array) => { got += new TextDecoder().decode(b); }, end: () => {} };
  await s.join(v);
  const [below, top] = got.split("\x1b[?1049h");
  expect(below).toContain("\r\n2\r\n");
  expect(below).toContain("under-it");
  expect(top).toContain("ON-TOP");
  s.leave(v);
  await T.sendTool(chat, { keys: ["C-c"] });
});
