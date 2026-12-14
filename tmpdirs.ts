// Self-cleaning temp dirs for tests. A test file makes one tracker, creates every dir through it, and
// removes them in afterAll (`afterAll(tmp.clean)`), so a failed test still leaves nothing behind.
// clean() also removes the dirs of every earlier tracker in this process again: the app server writes
// its state files in the background and can re-create a finished file's dir after that file's afterAll.
// (bun test runs files one after another and does not fire process 'exit' handlers, so there is no
// exit hook.)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const everyDir = new Set<string>();

export function tmpTracker(): { dir: (prefix: string, base?: string) => string; clean: () => void } {
  return {
    dir: (prefix, base = tmpdir()) => {
      const d = mkdtempSync(join(base, prefix));
      everyDir.add(d);
      return d;
    },
    clean: () => {
      for (const d of everyDir) rmSync(d, { recursive: true, force: true });
    },
  };
}
