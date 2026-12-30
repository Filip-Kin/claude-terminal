#!/usr/bin/env bun
// The lock from a shell or a script: phone status | lock [--as NAME] [--minutes N] [--note TEXT] [--wait] | unlock [--as NAME]
import { homedir } from "os";
import { join } from "path";
import { acquire, clampMin, foreignLock, mutate, read, release, summary } from "./core.ts";

const dir = process.env.PHONE_STATE || join(homedir(), ".claude/claude-terminal-plugins/phone");
const [cmd = "status", ...rest] = process.argv.slice(2);
const flag = (n: string): string | undefined => { const i = rest.indexOf(`--${n}`); return i < 0 ? undefined : rest[i + 1]; };
const me = flag("as") || process.env.CLAUDE_CODE_SESSION_ID || `shell-${process.env.USER || "unknown"}`;

if (cmd === "status") console.log(summary(read(dir), foreignLock(), me));
else if (cmd === "unlock") console.log(mutate(dir, (s, f) => release(s, f, me)));
else if (cmd === "lock") {
  const w = { owner: me, wake: false, minutes: clampMin(flag("minutes")), note: flag("note") ?? "" };
  const take = () => mutate(dir, (s, f) => acquire(s, f, w));
  let line = take(), last = "";
  while (rest.includes("--wait") && line.startsWith("Queued")) {
    if (line !== last) console.error(line);
    last = line;
    await Bun.sleep(3000);
    line = read(dir).lock?.owner === me ? "Lock is yours." : take();
  }
  // without --wait nobody is left to take a turn, so no place in line is kept
  if (line.startsWith("Queued")) mutate(dir, (s, f) => release(s, f, me));
  console.log(line);
  process.exit(line.startsWith("Queued") ? 1 : 0);
} else {
  console.error("phone status | lock [--as NAME] [--minutes N] [--note TEXT] [--wait] | unlock [--as NAME]");
  process.exit(2);
}
