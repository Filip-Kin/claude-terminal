// The artifacts each chat wrote, for the chat map: read from its transcript, appended bytes only.
import { parseAssistant, type Artifact } from "./app/artifact-parse.ts";
import { newState, readAppended, type ReadState } from "./transcript-lines.ts";

export type Made = { key: string; at: number; artifact: Artifact };
export const PER_CHAT = 6;

// The finished artifacts of one transcript line; [] for every line that is not a chat's own reply with a fence.
export function madeIn(line: string): Made[] {
  if (!line.includes('"type":"assistant"') || !(line.includes("```") || line.includes("~~~"))) return [];
  let row: { type?: string; isSidechain?: boolean; timestamp?: string; message?: { content?: unknown } };
  try { row = JSON.parse(line); }
  catch (e) { console.error("[map-artifacts] line not read:", (e as Error).message); return []; }
  if (row.type !== "assistant" || row.isSidechain || !Array.isArray(row.message?.content)) return [];
  const at = Date.parse(row.timestamp ?? "") || 0;
  return (row.message.content as { type?: string; text?: unknown }[]).flatMap((b) => (b.type === "text" && typeof b.text === "string" ? parseAssistant(b.text) : []))
    .flatMap((s) => (s.type === "artifact" && !s.artifact.writing ? [{ key: s.artifact.id.slice(s.artifact.id.indexOf("-") + 1), at, artifact: s.artifact }] : []));
}

// The newest PER_CHAT, one per body: a block written again moves to its newer time.
export function keep(list: readonly Made[], more: readonly Made[]): Made[] {
  const byKey = new Map(list.map((m) => [m.key, m]));
  for (const m of more) byKey.set(m.key, m);
  return [...byKey.values()].sort((a, b) => b.at - a.at).slice(0, PER_CHAT);
}

export function artifactStore() {
  const chats = new Map<string, { st: ReadState; made: Made[]; busy: Promise<void> }>();
  const scan = (id: string, path: string): Promise<void> => {
    const k = chats.get(id) ?? { st: newState(), made: [] as Made[], busy: Promise.resolve() };
    chats.set(id, k);
    k.busy = k.busy.then(async () => { // one reader per chat
      await readAppended(path, k.st, (l) => { const found = madeIn(l); if (found.length) k.made = keep(k.made, found); }, () => { k.made = []; });
    }).catch((e) => console.error("[map-artifacts] scan failed:", id, e));
    return k.busy;
  };
  return { scan, list: (id: string): Made[] => chats.get(id)?.made ?? [] };
}
