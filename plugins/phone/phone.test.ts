import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { alive, myCopy } from "./copy.ts";
import { acquire, advance, drivesPhone, empty, mutate, parseTrack, presence, release, type Waiter } from "./core.ts";

const w = (owner: string, wake = true): Waiter => ({ owner, wake, minutes: 15, note: "" });
const copyOf = (owner: string, copy?: string): Waiter => ({ ...w(owner), copy });
const on = () => ({ ...empty(), connected: true });
const set = { laptop: "me@10.0.0.2", serial: "ABC123" };

test("chats take turns in order", () => {
  const s = on();
  expect(acquire(s, null, w("a"), 0)).toStartWith("Lock is yours");
  expect(acquire(s, null, w("b"), 0)).toStartWith("Queued, number 1");
  expect(acquire(s, null, w("c"), 0)).toStartWith("Queued, number 2");
  release(s, null, "a", 1);
  expect(s.lock?.owner).toBe("b");
  expect(s.outbox.map((m) => m.chat)).toEqual(["b"]);
  expect(s.queue.map((q) => q.owner)).toEqual(["c"]);
});

test("a lock expires, and renewing keeps it", () => {
  const s = on();
  acquire(s, null, w("a"), 0);
  acquire(s, null, w("b"), 0);
  expect(acquire(s, null, w("a"), 10 * 60_000)).toStartWith("Lock renewed");
  advance(s, null, 20 * 60_000);
  expect(s.lock?.owner).toBe("a");
  advance(s, null, 25 * 60_000);
  expect(s.lock?.owner).toBe("b");
});

test("connecting wakes subscribers once and hands the lock to the line", () => {
  const s = empty();
  s.subs = [{ chat: "sub", once: true, note: "install" }, { chat: "every", once: false, note: "" }];
  expect(acquire(s, null, w("a"), 0)).toContain("not connected");
  presence(s, null, true, 1);
  expect(s.lock?.owner).toBe("a");
  expect(s.outbox.map((m) => m.chat)).toEqual(["a", "sub", "every"]);
  expect(s.subs.map((x) => x.chat)).toEqual(["every"]);
  presence(s, null, true, 2);
  expect(s.outbox.length).toBe(3);
});

test("a disconnect tells the holder and keeps the lock", () => {
  const s = on();
  acquire(s, null, w("a"), 0);
  presence(s, null, false, 1);
  expect(s.lock?.owner).toBe("a");
  expect(s.outbox[0].text).toContain("disconnected");
});

test("the old lock file blocks, and ours is mirrored there", () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-")), legacy = join(dir, "legacy.lock");
  writeFileSync(legacy, "rightnow until 21:00");
  mutate(dir, (s) => { s.connected = true; }, legacy);
  expect(mutate(dir, (s, f) => acquire(s, f, w("a")), legacy)).toContain("outside");
  expect(readFileSync(legacy, "utf8")).toBe("rightnow until 21:00");
  writeFileSync(legacy, "phone-plugin stale");
  expect(mutate(dir, (s, f) => acquire(s, f, w("a")), legacy)).toStartWith("Lock is yours");
  expect(readFileSync(legacy, "utf8")).toStartWith("phone-plugin a");
  mutate(dir, (s, f) => release(s, f, "a"), legacy);
  expect(existsSync(legacy)).toBe(false);
});

test("only commands that drive this phone count", () => {
  expect(drivesPhone("ssh me@10.0.0.2 'adb -s ABC123 shell input tap 1 2'", set)).toBe(true);
  expect(drivesPhone("ssh me@10.0.0.2 adb install x.apk", set)).toBe(true);
  expect(drivesPhone("ssh me@10.0.0.2 adb devices -l", set)).toBe(false);
  expect(drivesPhone("adb -s emulator-5554 shell ls", set)).toBe(false);
  expect(drivesPhone("grep adb notes.md", set)).toBe(false);
});

test("track-devices frames, split anywhere", () => {
  const frame = (t: string) => t.length.toString(16).padStart(4, "0") + t;
  const all = frame("") + frame("ABC123\tunauthorized\n") + frame("ABC123\tdevice\n");
  expect(parseTrack(all, "ABC123").seen).toEqual([false, false, true]);
  const cut = parseTrack(all.slice(0, 10), "ABC123");
  expect(parseTrack(cut.rest + all.slice(10), "ABC123").seen).toEqual([false, true]);
});

test("an unknown flag prints the usage and takes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-"));
  const run = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "phone.ts"), ...args], { env: { ...process.env, PHONE_STATE: dir } }).exitCode;
  expect(run("lock", "--help")).toBe(0);
  expect(run("--help")).toBe(0);
  expect(run("lock", "--minute", "3")).toBe(2);
  expect(run("lock", "--minutes")).toBe(2);
  expect(run("lock", "now")).toBe(2);
  expect(existsSync(join(dir, "state.json"))).toBe(false);
});

test("a second copy of a chat is refused, the holder renews and unlocks", () => {
  const s = on(), living = () => true;
  expect(acquire(s, null, copyOf("a", "1"), 0, living)).toStartWith("Lock is yours");
  expect(acquire(s, null, copyOf("a", "2"), 1, living)).toStartWith("Refused: held by another copy of this chat until");
  expect(release(s, null, "a", 1, "2", living)).toStartWith("Refused");
  expect(s.lock?.copy).toBe("1");
  expect(s.queue).toEqual([]);
  expect(acquire(s, null, copyOf("a", "1"), 2, living)).toStartWith("Lock renewed");
  // the bot and a timer have no copy: they renew for their chat, and the holder stays known
  expect(acquire(s, null, copyOf("a"), 3, living)).toStartWith("Lock renewed");
  expect(s.lock?.copy).toBe("1");
  expect(release(s, null, "a", 4, "1", living)).toBe("Lock released.");
});

test("a second copy does not take the first one's place in line", () => {
  const s = on(), living = () => true;
  acquire(s, null, copyOf("b", "9"), 0, living);
  acquire(s, null, copyOf("a", "1"), 0, living);
  expect(acquire(s, null, copyOf("a", "2"), 1, living)).toBe("Refused: another copy of this chat is in line.");
  expect(release(s, null, "a", 1, "2", living)).toStartWith("Refused");
  release(s, null, "b", 2, "9", living);
  expect([s.lock?.owner, s.lock?.copy]).toEqual(["a", "1"]);
});

test("after a restart the chat goes on with the lock of its dead copy, another chat waits", () => {
  const s = on(), living = (c: string) => c !== "1";
  acquire(s, null, copyOf("a", "1"), 0, living);
  expect(acquire(s, null, copyOf("b", "9"), 1, living)).toStartWith("Queued");
  expect(acquire(s, null, copyOf("a", "2"), 2, living)).toStartWith("Lock renewed");
  expect(s.lock?.copy).toBe("2");
  // the keeper that the dead copy started goes on renewing for the chat
  expect(acquire(s, null, copyOf("a", "1"), 3, living)).toStartWith("Lock renewed");
  expect(s.lock?.copy).toBe("2");
  expect(release(s, null, "a", 3, "2", living)).toBe("Lock released.");
  expect(s.lock?.owner).toBe("b");
});

test("two real processes named claude, one chat, the command itself", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-")), bin = join(dir, "claude"), cmd = `bun ${join(import.meta.dir, "phone.ts")}`;
  copyFileSync("/bin/bash", bin);
  writeFileSync(join(dir, "state.json"), JSON.stringify(on()));
  for (const run of [undefined, "r"]) { // found by the process above, and by the app's CT_RUN
    const start = (n: string) => Bun.spawn([bin, "-c", `while read -r l; do $PHONE $l; echo "rc $?"; done; true`], { env: { PATH: process.env.PATH, HOME: dir, PHONE: cmd, PHONE_STATE: dir, PHONE_LEGACY: join(dir, "legacy"), CLAUDE_CODE_SESSION_ID: "chat", ...(run ? { CT_RUN: run + n } : {}) }, stdin: "pipe", stdout: "pipe" });
    const talk = (p: ReturnType<typeof start>) => {
      const r = p.stdout.getReader(), dec = new TextDecoder();
      return async (line: string) => { p.stdin.write(line + "\n"); p.stdin.flush(); let out = ""; while (!/rc \d+\n$/.test(out)) out += dec.decode((await r.read()).value); return out; };
    };
    const one = start("1"), two = start("2"), a = talk(one), b = talk(two);
    expect(await a("lock")).toContain("Lock is yours");
    const no = await b("lock");
    expect(no).toContain("Refused: held by another copy of this chat");
    expect(no).toContain("rc 1");
    expect(await b("unlock")).toContain("Refused");
    expect(await a("lock")).toContain("Lock renewed");
    one.kill(9); await one.exited;
    expect(await b("lock")).toContain("Lock renewed");
    expect(await b("unlock")).toContain("Lock released");
    two.kill(9); await two.exited;
  }
}, 20_000);

test("a dead copy is not alive, and a shell without Claude above it has none", () => {
  expect(alive("pid:1:0")).toBe(false);
  expect(alive("no-such-run")).toBe(false);
  expect(myCopy({}, "1")).toBeUndefined();
});
