// The page's side of notices (chat-notices.ts): the tray kept on this device, which toasts show, and the
// finish bells. No React here: intake() and its friends are pure, the store below is what reads the server.
// For the map: useWatched(), toggleWatch(id).
import { useSyncExternalStore } from "react";
import type { Notice, PushPrefs } from "../chat-notices.ts";

export type { Notice, PushPrefs };
export type Held = Notice & { gone?: boolean }; // gone: its toast was closed or timed out on this device
export interface Tray { since: number; list: Held[] } // newest first
export interface Answer { user: string; seq: number; notices: Notice[]; seen: string[]; watched: string[]; push: PushPrefs }

export const KEEP = 50;
const STALE_MS = 24 * 3600_000; // older ones are in the tray only: a new device is not greeted with a pile
export const LABEL: Record<Notice["kind"], string> = { notice: "Notice", question: "Question", finished: "Finished", stopped: "Stopped" };
export const FINISH_MS = 12_000;

// `open`: the chat on screen in a focused window, else null. `ack`: what the server is to mark seen.
export function intake(tray: Tray, a: Pick<Answer, "seq" | "notices" | "seen">, open: string | null, now: number): { tray: Tray; ack: string[] } {
  const seen = new Set(a.seen), have = new Set(tray.list.map((n) => n.id)), ack: string[] = [];
  const fresh: Held[] = a.notices.filter((n) => !have.has(n.id)).map((n) => (now - n.at > STALE_MS ? { ...n, gone: true } : n));
  const list = [...fresh.reverse(), ...tray.list].sort((x, y) => y.at - x.at).slice(0, KEEP).map((n) => {
    if (n.seen) return n;
    if (seen.has(n.id)) return { ...n, seen: true };
    if (open === n.chat) { ack.push(n.id); return { ...n, seen: true }; }
    return n;
  });
  // a server that started its list over counts from nothing again
  return { tray: { since: a.seq < tray.since ? 0 : a.seq, list }, ack };
}
export const toasts = (t: Tray): Held[] => t.list.filter((n) => !n.seen && !n.gone);
export const unseen = (t: Tray): number => t.list.filter((n) => !n.seen).length;
// The chats with a notice nobody has seen, as one string ("chat:q chat:n"): the same while they are the
// same. q: a question of the chat is among them, which wins over its notices.
export const noticedIn = (t: Tray): string => {
  const by = new Map<string, "q" | "n">();
  for (const n of t.list) if (!n.seen && by.get(n.chat) !== "q") by.set(n.chat, n.kind === "question" ? "q" : "n");
  return [...by].map(([chat, k]) => `${chat}:${k}`).sort().join(" ");
};
export const mark = (t: Tray, ids: string[], patch: { seen?: true; gone?: true }): Tray => ({ ...t, list: t.list.map((n) => (ids.includes(n.id) ? { ...n, ...patch } : n)) });

// #region store
interface Store { tray: Tray; watched: ReadonlySet<string>; push: PushPrefs | null; user: string; error: string }
let store: Store = { tray: { since: 0, list: [] }, watched: new Set(), push: null, user: "", error: "" };
const subs = new Set<() => void>();
const set = (patch: Partial<Store>) => { store = { ...store, ...patch }; for (const s of subs) s(); };
const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };
const key = (user: string) => "ct-app-notices:" + user;
const save = () => { if (store.user) try { localStorage.setItem(key(store.user), JSON.stringify(store.tray)); } catch (e) { console.error("[notices] tray not saved:", e); } };
function load(user: string): Tray {
  try { const t = JSON.parse(localStorage.getItem(key(user)) || "null") as Tray | null; if (t && typeof t.since === "number" && Array.isArray(t.list)) return t; }
  catch (e) { console.error("[notices] tray not read:", e); }
  return { since: 0, list: [] };
}
const setTray = (tray: Tray) => { set({ tray }); save(); };

let openChat: string | null = null;
const onScreen = (): string | null => (typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus() ? openChat : null);

async function call(path: string, body?: object): Promise<Answer> {
  const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as Answer;
}
let writes = 0; // an answer read before a write of ours says nothing about it
function write(body: object): void {
  writes++;
  call("/app/api/notices", body)
    .then((a) => set({ watched: new Set(a.watched), push: a.push, error: "" }))
    .catch((e) => { console.error("[notices] not saved:", e); set({ error: "Not saved: " + (e as Error).message }); });
}
const ack = (ids: string[]) => { if (ids.length) write({ seen: ids }); };

let pulling = false;
export async function pullNotices(): Promise<void> {
  if (pulling) return;
  pulling = true;
  try {
    const before = writes;
    let a = await call(`/app/api/notices?since=${store.tray.since}`);
    if (a.user !== store.user) { // the tray is per person: read theirs, then ask from where it ended
      set({ user: a.user, tray: load(a.user) });
      a = await call(`/app/api/notices?since=${store.tray.since}`);
    }
    const r = intake(store.tray, a, onScreen(), Date.now());
    set({ tray: r.tray, push: a.push, ...(before === writes ? { watched: new Set(a.watched) } : {}) });
    save();
    ack(r.ack);
  } catch (e) { console.error("[notices] not read:", e); }
  finally { pulling = false; }
}

// The chat on screen (null: none, or the map is over it). What is said about it there needs no notice.
export function setOpenChat(id: string | null): void { openChat = id; seeOpen(); }
export function seeOpen(): void {
  const id = onScreen();
  const ids = store.tray.list.filter((n) => !n.seen && n.chat === id).map((n) => n.id);
  if (ids.length) { setTray(mark(store.tray, ids, { seen: true })); ack(ids); }
}
export function seeNotices(ids: string[]): void { setTray(mark(store.tray, ids, { seen: true })); ack(ids); }
export function hideToast(id: string): void { setTray(mark(store.tray, [id], { gone: true })); }
export function clearTray(): void { ack(store.tray.list.filter((n) => !n.seen).map((n) => n.id)); setTray({ ...store.tray, list: [] }); }
export const isWatched = (id: string): boolean => store.watched.has(id);
export function toggleWatch(id: string): void {
  const on = !store.watched.has(id), watched = new Set(store.watched);
  if (on) watched.add(id); else watched.delete(id);
  set({ watched });
  write({ watch: { id, on } });
}
export function setPush(patch: Partial<PushPrefs>): void {
  if (store.push) set({ push: { ...store.push, ...patch } });
  write({ push: patch });
}
export const useNoticeStore = (): Store => useSyncExternalStore(subscribe, () => store);
export const useWatched = (): ReadonlySet<string> => useSyncExternalStore(subscribe, () => store.watched);
export const useNoticed = (): string => useSyncExternalStore(subscribe, () => noticedIn(store.tray));
// Notices nobody has seen while this page is hidden: added to the app icon's badge.
export function useHiddenUnseen(): number {
  return useSyncExternalStore(
    (cb) => { const off = subscribe(cb); document.addEventListener("visibilitychange", cb); return () => { off(); document.removeEventListener("visibilitychange", cb); }; },
    () => (document.visibilityState === "hidden" ? unseen(store.tray) : 0),
  );
}
// #endregion
