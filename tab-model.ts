// The model a terminal tab's conversation uses now. Port of the model lookup in bin/ct-ration-hook
// (bash, so not shareable): the app's pick first (a concrete one decides, "default" does not), then
// the newest of the last real assistant record and the last /model "Set model to X" record in the
// last 200 lines of the transcript. Cached by file mtime and size: /sessions is polled.
import { statSync, readFileSync, openSync, readSync, closeSync } from "node:fs";

const TAIL_BYTES = 1024 * 1024;
const TAIL_LINES = 200;
const SET_MODEL = "<local-command-stdout>Set model to";

type Cached = { mtimeMs: number; size: number; value: string | null };
const cache = new Map<string, Cached>();

function readTail(path: string, size: number, bytes = TAIL_BYTES): string {
  const fd = openSync(path, "r");
  try {
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally { closeSync(fd); }
}

/** The model named by one transcript line, or null when the line says none. */
function lineModel(line: string): string | null {
  if (!line.includes('"assistant"') && !line.includes(SET_MODEL)) return null;
  try {
    const o = JSON.parse(line) as { type?: string; message?: { model?: unknown; content?: unknown } };
    if (o.type === "assistant") {
      const m = o.message?.model;
      return typeof m === "string" && m && m !== "<synthetic>" ? m : null;
    }
    if (o.type === "user") {
      const c = o.message?.content;
      if (typeof c === "string" && c.startsWith(SET_MODEL)) return c.slice(SET_MODEL.length).replace(/<\/local-command-stdout>\s*$/, "").replace(/[`\s]+/g, " ").trim() || null;
    }
  } catch { /* partial or foreign line */ }
  return null;
}

function transcriptModel(path: string): string | null {
  const st = statSync(path);
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
  const lines = readTail(path, st.size).split("\n").filter((l) => l.trim()).slice(-TAIL_LINES);
  let value: string | null = null;
  for (let i = lines.length - 1; i >= 0 && !value; i--) value = lineModel(lines[i]);
  cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

/** The model id the last reply in a transcript came from, or null. Looks further back than a tab's poll does. */
export function lastRanModel(path: string): string | null {
  const { size } = statSync(path);
  for (const bytes of [TAIL_BYTES, 32 * TAIL_BYTES]) {
    const lines = readTail(path, size, bytes).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) { const m = lines[i].includes('"assistant"') ? lineModel(lines[i]) : null; if (m?.startsWith("claude-")) return m; }
    if (bytes >= size) break;
  }
  return null;
}

/** A concrete pick for the session in the app's models file, else null ("default" or absent). */
function appPick(sessionId: string, modelsFile: string): string | null {
  const pick = (JSON.parse(readFileSync(modelsFile, "utf8")) as Record<string, unknown>)[sessionId];
  return typeof pick === "string" && pick && pick !== "default" ? pick : null;
}

/** Never throws: any error yields null (or falls through from an unreadable models file). */
export function currentModel(sessionId: string | null | undefined, transcriptPath: string | null | undefined, modelsFile: string): string | null {
  if (sessionId) { try { const p = appPick(sessionId, modelsFile); if (p) return p; } catch { /* no file or bad JSON */ } }
  if (!transcriptPath) return null;
  try { return transcriptModel(transcriptPath); } catch { return null; }
}
