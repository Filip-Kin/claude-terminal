// File rollback for an edit-and-rerun in a provider chat, as Claude Code's file checkpointing does it
// for Claude: a file is saved as it was before a turn's first write to it. Core only: every provider's
// file writes pass the permission gate (ProviderQueryArgs.approve), so a plug-in has nothing to
// implement. Only Write and Edit calls are covered, not what a shell command changes (the same in Claude).
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { dirname, join } from "path";

const MAX = 50 * 1024 * 1024; // a larger file is not saved, and the rollback says so
const KEEP_MS = 30 * 86_400_000;
type Row = { turn: string; path: string; blob: string | null; skipped?: true }; // blob null: the file did not exist

let dir = "";
export function setCheckpointDir(path: string): void {
  dir = path;
  for (const sub of ["", "files"]) {
    let names: string[] = [];
    try { names = readdirSync(join(dir, sub)); } catch { continue; }
    for (const n of names) {
      const f = join(dir, sub, n);
      try { const s = statSync(f); if (s.isFile() && Date.now() - s.mtimeMs > KEEP_MS) rmSync(f); } catch { /* gone */ }
    }
  }
}
const ok = (chat: string) => !!dir && /^[A-Za-z0-9-]{6,}$/.test(chat);
const journal = (chat: string) => join(dir, `${chat}.jsonl`);
const blobFile = (blob: string) => join(dir, "files", blob);
function rows(chat: string): Row[] {
  if (!ok(chat) || !existsSync(journal(chat))) return [];
  return readFileSync(journal(chat), "utf8").split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as Row] : []; } catch { return []; } });
}

// Before a write runs. turn: the id of the user message it belongs to.
export function saveBefore(chat: string, turn: string, path: string): void {
  if (!ok(chat) || !turn || rows(chat).some((r) => r.turn === turn && r.path === path)) return;
  let row: Row = { turn, path, blob: null };
  mkdirSync(join(dir, "files"), { recursive: true, mode: 0o700 });
  if (existsSync(path)) {
    const s = statSync(path);
    if (!s.isFile()) return;
    if (s.size > MAX) row = { ...row, skipped: true };
    else {
      const data = readFileSync(path), blob = createHash("sha256").update(data).digest("hex"), now = new Date();
      if (existsSync(blobFile(blob))) utimesSync(blobFile(blob), now, now);
      else writeFileSync(blobFile(blob), data, { mode: 0o600 });
      row = { ...row, blob };
    }
  }
  appendFileSync(journal(chat), JSON.stringify(row) + "\n", { mode: 0o600 });
}

// Puts every file back to how it was before the first of these turns.
export function restoreFiles(chat: string, turns: string[]): { canRewind: boolean; error?: string; filesChanged: string[] } {
  const dropped = new Set(turns), first = new Map<string, Row>();
  for (const r of rows(chat)) if (dropped.has(r.turn) && !first.has(r.path)) first.set(r.path, r);
  const filesChanged: string[] = [], failed: string[] = [];
  for (const [path, r] of first) {
    try {
      if (r.skipped) throw new Error("over 50 MB");
      if (r.blob === null) { if (!existsSync(path)) continue; rmSync(path); }
      else { mkdirSync(dirname(path), { recursive: true }); copyContent(blobFile(r.blob), path); }
      filesChanged.push(path);
    } catch (e) { failed.push(`${path}: ${(e as Error).message}`); }
  }
  return { canRewind: !failed.length, ...(failed.length ? { error: `Not restored: ${failed.join("; ")}` } : {}), filesChanged };
}
// into the existing file, so its mode and owner stay
function copyContent(from: string, to: string): void { if (existsSync(to)) writeFileSync(to, readFileSync(from)); else copyFileSync(from, to); }

export function copyCheckpoints(from: string, to: string): void {
  if (ok(from) && ok(to) && existsSync(journal(from)) && !existsSync(journal(to))) copyFileSync(journal(from), journal(to));
}
export function dropCheckpoints(chat: string): void { if (ok(chat)) rmSync(journal(chat), { force: true }); }
