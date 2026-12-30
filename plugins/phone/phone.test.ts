import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { acquire, advance, drivesPhone, empty, mutate, parseTrack, presence, release, type Waiter } from "./core.ts";

const w = (owner: string, wake = true): Waiter => ({ owner, wake, minutes: 15, note: "" });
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
