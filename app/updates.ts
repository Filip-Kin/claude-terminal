// The update dialog: one dialog for every announcement, compared by version. To announce something: add an entry
// with the next version number to public/updates.json, look at it with /app?update=<version> while it is a
// `draft`, then take `draft` out and build. The server keeps the last version each person has seen
// (/app/api/updates), so an entry shows once per person, on whichever device comes first.
export type Item = { name: string; text: string };
export type Update = { version: number; until?: string; draft?: boolean; items: Item[] }; // until: too old to announce after this

/** What to show now: everything published since the version this person saw, newest first, in one dialog. A person
 *  who has seen none yet gets the newest only. `preview`: that version alone, draft or not. */
export function unseenUpdate(all: Update[], seen: number | null, nowMs: number, preview?: number): { version: number; items: Item[] } | null {
  const out = all
    .filter((u) => (preview ? u.version === preview : !u.draft && u.version > (seen ?? 0) && !(u.until && Date.parse(u.until) <= nowMs)))
    .sort((a, b) => b.version - a.version).slice(0, seen === null ? 1 : undefined);
  return out.length ? { version: out[0].version, items: out.flatMap((u) => u.items) } : null;
}
