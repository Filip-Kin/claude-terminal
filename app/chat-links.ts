// A link to another chat: [Title](/app?c=<id>) in a message, or a chat's own title written out. Both show
// as a chip with the chat's icon, current title and status, and one tap goes there. No DOM at import.

export type LinkedChat = { id: string; title: string; name: string; provider: string; mtime: number };
export type ChipStatus = "thinking" | "waiting" | "unread" | null;
type Matcher = { titles: Map<string, string | null>; names: Map<string, string | null> }; // null: two chats have it

const ID_RE = /^[A-Za-z0-9-]{6,80}$/;
const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"); // as marked writes text
const unesc = (s: string): string => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]!);

// #region link form
// The chat an href names: /app?c=<id>, or the same on this site's own origin. null: any other link.
export function parseChatHref(href: string, origin = typeof location === "undefined" ? "" : location.origin): string | null {
  const path = origin && href.startsWith(origin + "/") ? href.slice(origin.length) : href;
  const m = /^\/app\?(?:[^#]*&)?c=([^&#]+)(?:[&#].*)?$/.exec(path);
  return m && ID_RE.test(m[1]!) ? m[1]! : null;
}
export const chipHtml = (id: string, label: string): string =>
  `<a class="chat-chip" data-chat-link="${id}" href="/app?c=${id}"><i class="model-icon none" aria-hidden="true"></i><i class="conv-status" aria-hidden="true"></i><span class="chat-chip-t">${label}</span></a>`;
// #endregion

// #region finding a title written out
const LONGEST = 160;
// Long enough not to be an everyday word: 2 words or 12 characters.
const speaks = (s: string): boolean => s.length >= 12 || /\S\s+\S/.test(s);
function add(map: Map<string, string | null>, key: string, id: string): void {
  const had = map.get(key);
  map.set(key, had === undefined || had === id ? id : null);
}
export function buildMatcher(chats: Iterable<LinkedChat>): Matcher {
  const titles = new Map<string, string | null>(), names = new Map<string, string | null>(), all = new Map<string, string | null>();
  for (const c of chats) {
    add(names, c.name, c.id);
    for (const t of [c.title, c.name]) if (speaks(t) && t.length <= LONGEST) add(all, esc(t), c.id);
  }
  for (const [k, v] of all) titles.set(k, v);
  return { titles, names };
}

type Found = { from: number; to: number; id: string; label: string };
const OPENERS: Record<string, string> = { "&quot;": "&quot;", "“": "”", "&#39;": "&#39;", "‘": "’" };
const QUOTE_RE = /&quot;|&#39;|“|‘/g;
const CHAT_RE = /(?<![A-Za-z0-9_])[Cc]hat /g;
const WORDISH = /[A-Za-z0-9_-]/;
// The titles in one run of text (already escaped), inside quotes or after "chat ".
function findIn(text: string, m: Matcher, own: string | null): Found[] {
  const out: Found[] = [];
  const one = (key: string): string | null => { const id = m.titles.get(key); return id && id !== own ? id : null; };
  for (const q of text.matchAll(QUOTE_RE)) {
    const from = q.index, start = from + q[0].length, close = OPENERS[q[0]]!;
    for (let end = text.indexOf(close, start); end >= 0 && end - start <= LONGEST * 2; end = text.indexOf(close, end + close.length)) {
      const key = text.slice(start, end), id = one(key);
      if (id) { out.push({ from, to: end + close.length, id, label: key }); break; }
    }
  }
  for (const c of text.matchAll(CHAT_RE)) {
    const start = c.index + c[0].length;
    let best: Found | null = null;
    for (let end = start + 1; end <= text.length && end - start <= LONGEST * 2; end++) {
      if (end < text.length && WORDISH.test(text[end]!)) continue; // not the end of a word
      const key = text.slice(start, end), id = m.titles.get(key);
      if (id !== undefined) best = id && id !== own ? { from: start, to: end, id, label: key } : null; // the longest one counts
    }
    if (best) out.push(best);
  }
  return out.sort((a, b) => a.from - b.from);
}
function linkText(text: string, m: Matcher, own: string | null): string {
  let out = "", at = 0;
  for (const f of findIn(text, m, own)) {
    if (f.from < at) continue;
    out += text.slice(at, f.from) + chipHtml(f.id, f.label);
    at = f.to;
  }
  return out + text.slice(at);
}
// marked's HTML with chips for chat links and for titles written out. Nothing inside code or a link is
// matched, and never the title of `own`, the chat the message is in.
export function linkChats(html: string, m: Matcher, own: string | null, origin?: string): string {
  const withLinks = html.replace(/<a href="([^"]*)"(?: title="[^"]*")?>([\s\S]*?)<\/a>/g, (all, href: string, label: string) => {
    const id = parseChatHref(unesc(href), origin);
    return id ? chipHtml(id, label) : all;
  });
  const parts = withLinks.split(/(<[^>]*>)/);
  let closed = 0; // inside <a>, <pre> or <code>
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (i % 2) {
      const tag = /^<(\/?)(a|pre|code)[\s>]/.exec(p);
      if (tag) closed += tag[1] ? -1 : 1;
      if (p === "<strong>" && !closed && parts[i + 2] === "</strong>") {
        const id = m.titles.get(parts[i + 1]!);
        if (id && id !== own) { parts[i + 1] = chipHtml(id, parts[i + 1]!); i += 2; }
      }
    } else if (p && !closed) parts[i] = linkText(p, m, own);
  }
  return parts.join("");
}
// #endregion

// #region store: the chats by id, and what the page knows of each
let chats = new Map<string, LinkedChat>();
let matcher: Matcher = { titles: new Map(), names: new Map() };
let signature = "", version = 0;
let look: { status: (c: LinkedChat) => ChipStatus; icon: (provider: string) => string | undefined } = { status: () => null, icon: () => undefined };
const watchers = new Set<() => void>();
const changed = (): void => { version++; for (const f of watchers) f(); };
export const watchChats = (f: () => void): (() => void) => { watchers.add(f); return () => { watchers.delete(f); }; };
export const chatsVersion = (): number => version;
export const chatMatcher = (): Matcher => matcher; // a new object only when a title or a name changes
export const allChats = (): LinkedChat[] => [...chats.values()];
export const linkedChat = (id: string): LinkedChat | undefined => chats.get(id);
export const chatByName = (name: string): string | null => matcher.names.get(name) ?? null;
export function setChats(list: LinkedChat[]): void {
  const next = new Map(list.map((c) => [c.id, c]));
  const sig = list.map((c) => `${c.id}\t${c.title}\t${c.name}\t${c.provider}`).sort().join("\n"), same = sig === signature;
  const moved = next.size !== chats.size || list.some((c) => chats.get(c.id)?.mtime !== c.mtime); // what is drawn besides the names
  chats = next;
  if (!same) { signature = sig; matcher = buildMatcher(next.values()); }
  if (!same || moved) changed();
}
export function setChatLook(next: typeof look): void { look = next; changed(); }
export const chipLook = (id: string): { title?: string; status: ChipStatus; icon?: string } => {
  const c = chats.get(id);
  return c ? { title: c.title, status: look.status(c), icon: look.icon(c.provider) } : { status: null };
};

let loading: Promise<boolean> | null = null;
const asked = new Set<string>(); // ids a link named that the list did not hold
// The list from the server. false: not read (the old one stays).
export function loadChats(): Promise<boolean> {
  loading ??= (async () => {
    try {
      const r = await fetch("/app/api/chat-index" + (asked.size ? "?" + [...asked].map((id) => "id=" + encodeURIComponent(id)).join("&") : ""));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setChats(((await r.json()) as { chats: LinkedChat[] }).chats);
      return true;
    } catch (e) { console.error("[chat-links] chats not read:", e); return false; }
  })().finally(() => { loading = null; });
  return loading;
}
// A link names a chat the list does not hold: ask for it, once. With `again`, whatever was asked before.
export async function findChat(id: string, again = false): Promise<LinkedChat | undefined> {
  if (chats.has(id) || (asked.has(id) && !again)) return chats.get(id);
  asked.add(id);
  if (loading) await loading; // that read left before this id was asked
  await loadChats();
  return chats.get(id);
}
// #endregion

// #region the tap
export type LinkHandlers = { open: (id: string) => void; missing: (why: string) => void };
export async function followChat(id: string, h: LinkHandlers): Promise<void> {
  if (chats.has(id) || await findChat(id, true)) h.open(id);
  else h.missing("Chat not found");
}
// One listener for every chip, in a message's HTML or a React row: ahead of the row or bubble around it.
// A click with a modifier is left to the browser (new tab).
export function listenForChatLinks(h: LinkHandlers): () => void {
  const onClick = (e: MouseEvent) => {
    const a = (e.target as Element | null)?.closest?.("[data-chat-link]");
    if (!a || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    void followChat(a.getAttribute("data-chat-link")!, h);
  };
  document.addEventListener("click", onClick, true);
  return () => document.removeEventListener("click", onClick, true);
}
// #endregion
