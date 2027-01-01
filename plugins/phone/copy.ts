// Which copy of a chat asks. Two processes can run one chat (2027-01-01 12:13), and both heard "Lock is yours".
import { readdirSync, readFileSync } from "fs";

export const RUN_ENV = "CT_RUN"; // the app gives each Claude process its own (app-runner.ts), so everything it starts has it
const get = (path: string): string | null => { try { return readFileSync(path, "utf8"); } catch { return null; } }; // null: the process ended
const claude = (pid: string | number): boolean => get(`/proc/${pid}/comm`)?.trim() === "claude";
// ppid and start time: the fields after the name, which may hold spaces
function stat(pid: string | number): { ppid: string; start: string } | null {
  const s = get(`/proc/${pid}/stat`), f = s?.slice(s.lastIndexOf(")") + 2).split(" ");
  return f ? { ppid: f[1], start: f[19] } : null;
}

// The copy this shell command belongs to. undefined: no Claude process above it (the bot, a timer, a terminal).
export function myCopy(env = process.env, pid = String(process.ppid)): string | undefined {
  if (env[RUN_ENV]) return env[RUN_ENV];
  for (let p = pid, n = 0; Number(p) > 1 && n < 40; n++) {
    const s = stat(p);
    if (!s) return;
    if (claude(p)) return `pid:${p}:${s.start}`;
    p = s.ppid;
  }
}

export function alive(copy: string): boolean {
  const [kind, pid, start] = copy.split(":");
  if (kind === "pid") return stat(pid)?.start === start;
  return readdirSync("/proc").some((p) => /^\d+$/.test(p) && claude(p) && !!get(`/proc/${p}/environ`)?.split("\0").includes(`${RUN_ENV}=${copy}`));
}

// Another process of the same chat has it. A dead one has nothing: its chat goes on with the lock. Others still wait for
// its end, for a closed chat can have a bot run on the phone. A job whose Claude process has ended asks for its chat.
export const otherCopy = (held: { owner: string; copy?: string } | null | undefined, owner: string, copy?: string, living = alive): boolean =>
  held?.owner === owner && !!held.copy && !!copy && held.copy !== copy && living(held.copy) && living(copy);
