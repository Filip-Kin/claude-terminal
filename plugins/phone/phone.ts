#!/usr/bin/env bun
// The lock from a shell or a script: phone status | lock [--as NAME] [--minutes N] [--note TEXT] [--wait] | unlock [--as NAME]
import { homedir } from "os";
import { join } from "path";
import { myCopy } from "./copy.ts";
import { acquire, clampMin, foreignLock, mutate, read, release, summary } from "./core.ts";

const dir = process.env.PHONE_STATE || join(homedir(), ".claude/claude-terminal-plugins/phone");
const [cmd = "status", ...rest] = process.argv.slice(2);
const USAGE = "phone status | lock [--as NAME] [--minutes N] [--note TEXT] [--wait] | unlock [--as NAME]";
// Anything not listed prints the usage and takes nothing: `lock --help` once took the lock.
const VALUED: Record<string, string[]> = { status: ["--as"], lock: ["--as", "--minutes", "--note"], unlock: ["--as"] };
let bad = !VALUED[cmd];
for (let i = 0; !bad && i < rest.length; i++) {
  if (cmd === "lock" && rest[i] === "--wait") continue;
  if (VALUED[cmd].includes(rest[i]) && rest[i + 1] !== undefined && !rest[i + 1].startsWith("--")) i++;
  else bad = true;
}
if (bad) {
  const help = [cmd, ...rest].some((a) => a === "--help" || a === "-h" || a === "help");
  console[help ? "log" : "error"](USAGE);
  process.exit(help ? 0 : 2);
}
const flag = (n: string): string | undefined => { const i = rest.indexOf(`--${n}`); return i < 0 ? undefined : rest[i + 1]; };
const me = flag("as") || process.env.CLAUDE_CODE_SESSION_ID || `shell-${process.env.USER || "unknown"}`;
// A name given with --as is shared on purpose; only the chat's own id says which copy of it asks.
const copy = me === process.env.CLAUDE_CODE_SESSION_ID ? myCopy() : undefined;

if (cmd === "status") console.log(summary(read(dir), foreignLock(), me));
else if (cmd === "unlock") console.log(mutate(dir, (s, f) => release(s, f, me, Date.now(), copy)));
else if (cmd === "lock") {
  const w = { owner: me, wake: false, minutes: clampMin(flag("minutes")), note: flag("note") ?? "", copy };
  const take = () => mutate(dir, (s, f) => acquire(s, f, w));
  let line = take(), last = "";
  while (rest.includes("--wait") && line.startsWith("Queued")) {
    if (line !== last) console.error(line);
    last = line;
    await Bun.sleep(3000);
    const l = read(dir).lock;
    line = l?.owner === me && l.copy === copy ? "Lock is yours." : take();
  }
  // without --wait nobody is left to take a turn, so no place in line is kept
  if (line.startsWith("Queued")) mutate(dir, (s, f) => release(s, f, me, Date.now(), copy));
  console.log(line);
  process.exit(line.startsWith("Lock") ? 0 : 1);
}
