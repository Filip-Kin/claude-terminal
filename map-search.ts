// The map launcher's search by name over what the map builder already holds: every branch of the shown
// repositories and every past chat, also those the map folds away.
export type SearchHit = { id: string; kind: "branch" | "past-chat"; label: string; group: string; at: number }; // group: "" where the project is not known
export const SEARCH_MAX = 20, QUERY_MAX = 100;

// Every word of the query is somewhere in the name. The whole name first, then a start of it, then a start
// of one of its words, then anywhere; the newest first within each.
export function searchByName(items: Iterable<SearchHit>, query: string, max = SEARCH_MAX): SearchHit[] {
  const q = query.slice(0, QUERY_MAX).toLowerCase().trim(), words = q.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const found: { hit: SearchHit; rank: number }[] = [];
  for (const hit of items) {
    const label = hit.label.toLowerCase();
    if (!words.every((w) => label.includes(w))) continue;
    const at = label.indexOf(q);
    found.push({ hit, rank: label === q ? 0 : at === 0 ? 1 : at > 0 && !/[a-z0-9]/.test(label[at - 1]) ? 2 : 3 });
  }
  return found.sort((a, b) => a.rank - b.rank || b.hit.at - a.hit.at).slice(0, max).map((f) => f.hit);
}
