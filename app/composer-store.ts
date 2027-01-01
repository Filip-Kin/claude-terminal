// What the composer shares with the chat map: the unsent text and the number of attached files of each
// chat, and the pictures of a paste. One store, so a draft started on the map is the chat view's draft.

// #region drafts: an unsent message is kept under its conversation id (null = the new chat), so switching
// conversations swaps the draft in the box, and a reload keeps it
export type Writer = "app" | "map";
type Listener = (key: string, text: string, by: Writer) => void;
const listeners = new Set<Listener>();
export const draftKey = (id: string | null): string => "ct-draft:" + (id || "__new__");
export const loadDraft = (id: string | null): string => { try { return localStorage.getItem(draftKey(id)) || ""; } catch { return ""; } };
export function saveDraft(id: string | null, v: string, by: Writer = "app"): void {
  try { if (v.trim()) localStorage.setItem(draftKey(id), v); else localStorage.removeItem(draftKey(id)); }
  catch (e) { console.error("[draft] not saved:", e); }
  for (const f of listeners) f(draftKey(id), v, by); // the raw text: a box keeps a space just typed
}
export const onDraft = (f: Listener): (() => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
// #endregion

// #region attached files: how many each chat's box holds (the files themselves are in uploads.ts)
const counts = new Map<string, number>();
const watchers = new Set<() => void>();
export const attachedCount = (id: string): number => counts.get(draftKey(id)) ?? 0;
export function setAttached(id: string | null, n: number): void {
  if ((counts.get(draftKey(id)) ?? 0) === n) return;
  if (n) counts.set(draftKey(id), n); else counts.delete(draftKey(id));
  for (const f of watchers) f();
}
export const onAttached = (f: () => void): (() => void) => { watchers.add(f); return () => { watchers.delete(f); }; };
// #endregion

// Clipboard pictures arrive as nameless "image.png" blobs: each gets a readable, unique name. Empty: the
// paste is text.
export function pastedImages(data: DataTransfer | null): File[] {
  const imgs = Array.from(data?.items || []).filter((it) => it.kind === "file" && it.type.startsWith("image/"));
  const stamp = Date.now();
  return imgs.map((it, i) => {
    const f = it.getAsFile(); if (!f) return null;
    const named = f.name && f.name !== "image.png";
    const ext = (f.type.split("/")[1] || "png").replace("jpeg", "jpg");
    return named ? f : new File([f], `pasted-${stamp}${imgs.length > 1 ? "-" + (i + 1) : ""}.${ext}`, { type: f.type });
  }).filter((f): f is File => !!f);
}
