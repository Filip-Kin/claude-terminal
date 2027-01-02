// The launcher's logic (launcher.tsx): what can be found, in which order, and what its keys do. No DOM at import.
import { kindOf } from "./map-kinds";
import type { LinkedChat } from "./chat-links";
import type { Agents } from "./map-archive";
import type { MapData, MapItem, MapObject } from "./map-model";

export type What = "chat" | "subagent" | "past" | "branch" | "project" | "machine" | "container" | "card" | "note" | "artifact";
export type Found = {
  key: string; what: What; icon: string; label: string;
  project: string;       // its project's name; "" where none is known
  at?: number; live: boolean;
  id: string;            // the map object's
  chat?: string;         // the chat it is, or runs in
  agent?: string;        // a subagent's transcript in it
  row?: string;          // "stack\titem": folded in a stack
  object?: MapObject;    // what is drawn if the map has archived it
  note?: string;         // the words a message match was found in
};

// #region what there is
const STACKED: Record<string, What> = { "past-stack": "past", "branch-stack": "branch", "container-stack": "container" };
const ON_MAP: Record<string, What> = { branch: "branch", project: "project", machine: "machine", container: "container", card: "card", note: "note", artifact: "artifact" };
const iconOf = (kind: string, sub?: string): string => kindOf(kind).bySub?.[sub ?? ""] ?? kindOf(kind).icon;

// the subagents this page has seen, also those the server has let go (map-archive.ts withAgents)
export const agents: Agents = new Map();

export function found(data: MapData | null, lists: ReadonlyMap<string, readonly MapItem[]>, chats: readonly LinkedChat[], ended: Agents = agents): Found[] {
  const out = new Map<string, Found>(), here = new Set(data?.objects.map((o) => o.id));
  const objects = [...(data?.objects ?? []), ...[...ended.values()].filter((o) => !here.has(o.id))];
  const names = new Map(objects.filter((o) => !o.group).map((o) => [o.id, o.label]));
  const title = new Map(chats.map((c) => [c.id, c]));
  const add = (f: Omit<Found, "key">) => { const key = f.chat && !f.agent && (f.what === "chat" || f.what === "past") ? "chat:" + f.chat : f.what + ":" + f.id; if (!out.has(key)) out.set(key, { ...f, key }); };
  for (const o of objects) {
    const project = names.get(o.group ?? "") ?? "", base = { id: o.id, label: o.label, project, at: o.at };
    if (o.kind === "chat" || o.kind === "past-chat") {
      if (!o.open) continue;
      if (o.inner) add({ ...base, what: "subagent", icon: iconOf("chat"), live: o.status !== "off", chat: o.open.chat, agent: o.open.spawned, object: o });
      else {
        const live = o.kind === "chat" && o.status !== "off";
        add({ ...base, what: live ? "chat" : "past", icon: iconOf(live ? "chat" : "past-chat"), live, chat: o.open.chat });
      }
    } else if (ON_MAP[o.kind]) {
      const what = ON_MAP[o.kind], there = what === "project" || what === "machine";
      add({ ...base, what, icon: o.kind === "project" ? iconOf("project") : iconOf(o.kind, o.sub), live: there, ...(what === "branch" ? { object: o } : {}), ...(there ? { project: "" } : {}) });
    }
  }
  for (const stack of objects) {
    const what = stack.id.startsWith("notes:") ? "note" : STACKED[stack.kind];
    if (!what) continue;
    const project = names.get(stack.group ?? "") ?? "";
    for (const m of lists.get(stack.id) ?? stack.items ?? []) {
      const base = { id: m.id, label: m.label, project, at: m.at, live: false };
      if (what === "past") { if (m.open) add({ ...base, what, icon: iconOf("past-chat"), chat: m.open.chat }); continue; }
      const kind = what === "branch" ? "branch" : what === "note" ? "note" : "container";
      add({ ...base, what, icon: iconOf(kind, m.sub), row: `${stack.id}\t${m.id}`, ...(what === "branch" ? { object: { id: m.id, kind: "branch", label: m.label, sub: m.sub, group: stack.group, at: m.at, weight: 0.1 } } : {}) });
    }
  }
  // every other chat of the sidebar
  for (const c of title.values()) add({ id: c.id, what: "past", icon: iconOf("past-chat"), label: c.title, project: "", at: c.mtime, live: false, chat: c.id });
  return [...out.values()];
}
// #endregion

// #region order
const fold = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const subsequence = (text: string, q: string): boolean => {
  let at = 0;
  for (const c of q) { at = text.indexOf(c, at) + 1; if (!at) return false; }
  return true;
};
const wordStart = (text: string, q: string): boolean => {
  for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + 1)) if (i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1])) return true;
  return false;
};
// How well a name takes the text: less is better, null not at all.
export function tier(label: string, project: string, query: string): number | null {
  const q = fold(query.trim()), tight = q.replace(/\s+/g, ""), l = fold(label), p = fold(project);
  if (!tight) return null;
  if (l === q) return -1;
  if (l.startsWith(q)) return 0;
  if (wordStart(l, q)) return 1;
  if (l.includes(q)) return 2;
  if (wordStart(p, q)) return 3;
  if (subsequence(l, tight)) return 4;
  return subsequence(`${p} ${l}`, tight) ? 5 : null;
}
const newest = (a: Found, b: Found): number => (b.at ?? 0) - (a.at ?? 0) || a.label.localeCompare(b.label) || (a.key < b.key ? -1 : 1);
export const MOST = 50, RECENT = 8;
// A live chat that starts with the text goes ahead of what is gone and bears exactly that name.
const lead = (f: Found, t: number): number => (t === -1 ? (f.live ? -1 : -0.5) : t === 0 && f.live && f.what === "chat" ? -0.75 : t);
export function rank(all: readonly Found[], query: string): Found[] {
  return all.flatMap((f) => { const t = tier(f.label, f.project, query); return t === null ? [] : [{ f, t: lead(f, t) }]; })
    .sort((a, b) => a.t - b.t || Number(b.f.live) - Number(a.f.live) || newest(a.f, b.f))
    .slice(0, MOST).map((x) => x.f);
}
// The archive, with nothing typed.
export const recentPast = (all: readonly Found[]): Found[] => all.filter((f) => f.what === "past").sort(newest).slice(0, RECENT);
// Chats a message of which holds the text, under what was found by name.
export type Hit = { sessionId: string; title: string; snippet?: string; mtime: number };
export function withHits(ranked: readonly Found[], all: readonly Found[], hits: readonly Hit[]): Found[] {
  const listed = new Set(ranked.map((f) => f.key)), known = new Map(all.map((f) => [f.key, f]));
  const more = hits.flatMap((h): Found[] => {
    const key = "chat:" + h.sessionId;
    if (listed.has(key)) return [];
    listed.add(key);
    const had = known.get(key) ?? { key, what: "past" as const, icon: iconOf("past-chat"), label: h.title, project: "", at: h.mtime, live: false, id: h.sessionId, chat: h.sessionId };
    return [h.snippet ? { ...had, note: h.snippet.replace(/\s+/g, " ").trim() } : had];
  });
  return [...ranked, ...more].slice(0, MOST);
}
// #endregion

// #region the server's search by name
// Every branch and past chat, also those the map and its stacks do not carry (GET /app/api/map-search).
export type Named = { id: string; kind: "branch" | "past-chat"; label: string; group: string; at: number };
let unsearched = false; // a server without the route (404): not asked again
export async function searchNames(q: string, get: Get = (url) => fetch(url)): Promise<Named[]> {
  if (unsearched) return [];
  const r = await get("/app/api/map-search?q=" + encodeURIComponent(q));
  if (r.status === 404) { unsearched = true; return []; }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return ((await r.json()) as { results?: Named[] }).results ?? [];
}
// Under what the page found itself; room is made for them among the weakest of those.
export function withNamed(ranked: readonly Found[], all: readonly Found[], named: readonly Named[], data: MapData | null): Found[] {
  const listed = new Set(ranked.map((f) => f.key)), known = new Map(all.map((f) => [f.key, f]));
  const projects = new Map(data?.objects.filter((o) => !o.group).map((o) => [o.id, o.label]));
  const where = new Map(named.map((n) => [n.kind === "past-chat" ? "chat:" + n.id : "branch:" + n.id, projects.get(n.group) ?? ""]));
  const more = named.flatMap((n): Found[] => {
    const key = n.kind === "past-chat" ? "chat:" + n.id : "branch:" + n.id;
    if (listed.has(key)) return [];
    listed.add(key);
    const had = known.get(key);
    if (had) return [had];
    const base = { key, id: n.id, label: n.label, project: projects.get(n.group) ?? "", at: n.at || undefined, live: false };
    if (n.kind === "past-chat") return [{ ...base, what: "past", icon: iconOf("past-chat"), chat: n.id }];
    return [{ ...base, what: "branch", icon: iconOf("branch", "Branch"), object: { id: n.id, kind: "branch", label: n.label, sub: "Branch", group: n.group, at: n.at, weight: 0.1 } }];
  });
  // a chat of the sidebar has no project of its own here: the server knows it
  const mine = ranked.map((f) => (f.project || !where.get(f.key) ? f : { ...f, project: where.get(f.key)! }));
  return [...mine.slice(0, Math.max(0, MOST - more.length)), ...more];
}
// #endregion

// #region words
export const WHAT: Record<What, string> = { chat: "Chat", subagent: "Subagent", past: "Past chat", branch: "Branch", project: "Project", machine: "Machine", container: "Container", card: "Card", note: "Note", artifact: "Artifact" };
export const kindWord = (f: Pick<Found, "what" | "object">): string => (f.what === "branch" && f.object?.sub === "Worktree" ? "Worktree" : WHAT[f.what]);
export function dayOf(at: number | undefined, now: number): string {
  if (at === undefined) return "";
  const d = new Date(at);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
}
// #endregion

// #region keys
export type Press = { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; isComposing?: boolean };
// "open": the launcher takes the key. "pass": shut, and the key goes on to the browser's own find.
export type Act = "open" | "pass" | "close" | "up" | "down" | "go" | "hold" | null;
// `remote`: the keys go to a terminal or a remote screen, which keeps them.
export function keyAct(k: Press, open: boolean, mac: boolean, remote = false): Act {
  const find = k.key.toLowerCase() === "f" && !k.shiftKey && !k.altKey && (mac ? k.metaKey && !k.ctrlKey : k.ctrlKey && !k.metaKey);
  if (find) return open ? "pass" : remote ? null : "open";
  if (!open || k.isComposing) return null;
  if (k.key === "Escape") return "close";
  if (k.key === "ArrowUp") return "up";
  if (k.key === "ArrowDown") return "down";
  if (k.key === "Enter") return "go";
  return k.key === "Tab" ? "hold" : null; // Tab: the field keeps the keys
}
type Focusable = { focus: (o?: { preventScroll?: boolean }) => void; isConnected?: boolean; selectionStart?: number | null; selectionEnd?: number | null; setSelectionRange?: (a: number, b: number) => void };
// Where the keys were, to give them back: the element, and the caret of a text box.
export function holdFocus(el: Focusable | null): () => void {
  const start = el?.selectionStart, end = el?.selectionEnd;
  return () => {
    if (!el || el.isConnected === false) return;
    el.focus({ preventScroll: true });
    if (typeof start === "number" && typeof end === "number") el.setSelectionRange?.(start, end);
  };
}
// #endregion

// #region brought back
// What the launcher brought back onto the map, for this page's session.
let revealed: ReadonlyMap<string, MapObject> = new Map();
const watchers = new Set<() => void>();
const set = (next: ReadonlyMap<string, MapObject>) => { revealed = next; watchers.forEach((f) => f()); };
export const getRevealed = (): ReadonlyMap<string, MapObject> => revealed;
export const watchRevealed = (f: () => void): (() => void) => { watchers.add(f); return () => { watchers.delete(f); }; };
export const reveal = (o: MapObject): void => set(new Map(revealed).set(o.id, o));
export const clearRevealed = (): void => { if (revealed.size) set(new Map()); };
// #endregion

// #region sources
// The last map and stack lists this page read: the launcher opens with them and reads them again.
export const sources: { data: MapData | null; lists: Map<string, MapItem[]> } = { data: null, lists: new Map() };
type Get = (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
export async function readSources(get: Get = (url) => fetch(url)): Promise<void> {
  const json = async <T,>(url: string): Promise<T> => { const r = await get(url); if (!r.ok) throw new Error(`HTTP ${r.status}`); return (await r.json()) as T; };
  sources.data = await json<MapData>("/app/api/chat-map");
  await Promise.all(sources.data.objects.filter((o) => STACKED[o.kind]).map(async (o) => {
    try { sources.lists.set(o.id, (await json<{ items: MapItem[] }>("/app/api/chat-map/stack?id=" + encodeURIComponent(o.id))).items); }
    catch (e) { console.error("[launcher] stack not read:", o.id, e); } // the few the map carries stand in
  }));
}
// #endregion
