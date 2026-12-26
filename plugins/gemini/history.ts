// Where a chat's transcript and agy's own conversation meet. After each turn the transcript gets one
// row that names agy's session and the last step of that turn; agy can fork a session after the turn
// that holds a step (session/fork, `_meta.jetbrains.air.fork`, agy 1.6.x). So a transcript that was cut
// (Delete) or copied up to a message (Edit) always names the point its agy session has to continue from.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import { obj, str, type Json } from "./acp";

export type Point = { session: string; step: number };
export const pointRow = (p: Point): Json => ({ type: "system", subtype: "agy_step", agy: p });
export const stepOf = (messageId: unknown): number => Number(/^step-(\d+)$/.exec(str(messageId))?.[1] ?? -1);

function rowsOf(file: string): Json[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((l) => { try { return l ? [obj(JSON.parse(l))] : []; } catch { return []; } });
}

// The newest point of a transcript; null when it has none, or when turns that reached agy follow it
// without one (written before these rows existed).
export function lastPoint(file: string): Point | null {
  const rows = rowsOf(file);
  for (let i = rows.length - 1, replied = false; i >= 0; i--) {
    const r = rows[i], p = obj(r.agy);
    if (r.subtype === "agy_step" && str(p.session) && Number.isInteger(p.step)) return replied ? null : { session: str(p.session), step: Number(p.step) };
    if (r.type === "assistant" && obj(r.message).model !== "<synthetic>") replied = true;
  }
  return null;
}

// The new transcript of an edited chat: the rows up to and with `uuid`, under the new session id.
export function copyUpTo(from: string, to: string, uuid: string, sessionId: string): void {
  const rows = rowsOf(from), end = rows.findIndex((r) => r.uuid === uuid);
  if (end < 0) throw new Error("Message not found in this chat");
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, rows.slice(0, end + 1).map((r) => {
    const { usage, ...message } = obj(r.message);
    return JSON.stringify({ ...r, sessionId, ...(usage ? { message, copiedUsage: usage } : {}) }) + "\n";
  }).join(""));
}
