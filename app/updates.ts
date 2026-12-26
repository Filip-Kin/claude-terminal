// The update dialog: one dialog for every announcement, compared by version. To announce something: add an entry
// with the next version number (2.1, 2.2, 3.0) to public/updates.json, look at it with /app?update=<version> while it is a
// `draft`, then take `draft` out and build. The server keeps the last version each person has seen
// (/app/api/updates), so an entry shows once per person, on whichever device comes first.
export type Item = { name: string; text: string };
export type Update = { version: string; until?: string; draft?: boolean; items: Item[] }; // until: too old to announce after this

/** Below 0 when `a` is older than `b`: number by number, so 2.10 comes after 2.9. */
export function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; }
  return 0;
}
/** What to show now: everything published since the version this person saw, newest first, in one dialog. A person
 *  who has seen none yet gets the newest only. `preview`: that version alone, draft or not. */
export function unseenUpdate(all: Update[], seen: string | null, nowMs: number, preview?: string): { version: string; items: Item[] } | null {
  const out = all
    .filter((u) => (preview ? u.version === preview : !u.draft && compareVersions(u.version, seen ?? "0") > 0 && !(u.until && Date.parse(u.until) <= nowMs)))
    .sort((a, b) => compareVersions(b.version, a.version)).slice(0, seen === null ? 1 : undefined);
  return out.length ? { version: out[0].version, items: out.flatMap((u) => u.items) } : null;
}
