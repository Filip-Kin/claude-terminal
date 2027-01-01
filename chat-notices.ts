// Notices: what a chat decided the person needs to know (the notify_user tool), the questions chats put to
// them, and the one-shot finish bell on a chat. One list for the open page (toasts and tray) and one push
// per notice. Also which kinds of Web Push this user takes. State: claude-app-notices.json.
import { readFileSync, writeFileSync } from "fs";
import type { StatusPayload } from "./status-push.ts";

export type NoticeKind = "notice" | "question" | "finished" | "stopped";
export interface Notice {
  id: string; seq: number; chat: string; chatTitle: string; kind: NoticeKind;
  head: string; text: string; user: string; at: number; urgent?: boolean; seen?: boolean;
}
export type PushKind = "question" | "notice" | "finished" | "working";
export type PushPrefs = Record<PushKind, boolean>;
export const PUSH_DEFAULTS: PushPrefs = { question: true, notice: true, finished: false, working: false };
export interface NotifPayload {
  title: string; body?: string; url?: string; tag?: string; icon?: string; requireInteraction?: boolean; sessionId?: string;
  renotify?: boolean; silent?: boolean; status?: StatusPayload;
  notice?: string; // the notice this push carries: a focused app window shows it itself (sw.js)
  vibrate?: number[]; urgency?: "normal" | "high";
}
export interface NoticeHost {
  file: string;
  user: string;
  title: (chat: string) => Promise<string>;
  worker: (chat: string) => Promise<boolean>; // a chat another chat started, which the person never typed in
  push: (payload: NotifPayload) => void;
  now?: () => number;
}

const KEEP = 50, BURST = 3, REFILL_MS = 60_000, TITLE_MAX = 80, BODY_MAX = 300;
export const firstLine = (t: string): string => (t.replace(/<title>[\s\S]*?<\/title>/i, "").split("\n").map((l) => l.replace(/^[#>*\-\s]+/, "").replace(/\*\*|`/g, "").trim()).find(Boolean) ?? "").slice(0, 200);
const appUrl = (chat: string) => "/app?c=" + encodeURIComponent(chat);

// The 15-second status push. Never makes a sound; goes out only to a person who asked for it.
export function statusNotification(p: StatusPayload, convs: string[], prefs: PushPrefs): NotifPayload | null {
  // The closing update also replaces a "working" entry, so it goes to whoever has either kind on.
  if (!(p.idle ? prefs.finished || prefs.working : prefs.working)) return null;
  return { title: p.title, body: p.body, url: "/app", tag: "ct-status", renotify: false, silent: true, status: { ...p, convs } };
}

interface State { seq: number; list: Notice[]; watch: string[]; push: Partial<PushPrefs> }

export function createNotices(host: NoticeHost) {
  const now = host.now ?? Date.now;
  const state: State = { seq: 0, list: [], watch: [], push: {} };
  try {
    const o = JSON.parse(readFileSync(host.file, "utf8")) as Partial<State>;
    if (typeof o.seq === "number") state.seq = o.seq;
    if (Array.isArray(o.list)) state.list = o.list;
    if (Array.isArray(o.watch)) state.watch = o.watch.map(String);
    if (o.push && typeof o.push === "object") state.push = o.push;
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[notices] read failed:", e); }
  const save = () => { try { writeFileSync(host.file, JSON.stringify(state)); } catch (e) { console.error("[notices] write failed:", e); } };
  const prefs = (): PushPrefs => ({ ...PUSH_DEFAULTS, ...state.push });
  const buckets = new Map<string, { left: number; at: number }>();

  async function add(chat: string, kind: NoticeKind, head: string, text: string, urgent = false): Promise<Notice> {
    const title = await host.title(chat);
    const n: Notice = { id: crypto.randomUUID(), seq: ++state.seq, chat, chatTitle: title, kind, head: head.slice(0, TITLE_MAX), text: text.slice(0, BODY_MAX), user: host.user, at: now(), ...(urgent ? { urgent } : {}) };
    state.list = [...state.list, n].slice(-KEEP);
    save();
    if (prefs()[kind === "question" ? "question" : "notice"]) {
      host.push({
        title: kind === "question" ? "Question: " + title : n.head,
        body: kind === "question" ? n.text : [title, n.text].filter(Boolean).join("\n"),
        url: appUrl(chat), sessionId: chat, notice: n.id,
        tag: kind === "question" ? "ask-" + chat : "notice-" + n.id,
        renotify: true, silent: false, vibrate: [200, 100, 200], requireInteraction: kind === "question" || urgent,
        // delivery: "normal" is held while a phone dozes, so a question keeps the wake-up it always had
        urgency: kind === "question" || urgent ? "high" : "normal",
      });
    }
    return n;
  }

  return {
    // The notify_user tool. A bucket per chat, so a looping agent cannot flood a phone.
    async raise(chat: string, a: { title: string; body: string; urgent?: boolean }): Promise<{ notice: Notice } | { error: string }> {
      const t = now(), b = buckets.get(chat) ?? { left: BURST, at: t };
      b.left = Math.min(BURST, b.left + (t - b.at) / REFILL_MS);
      b.at = t;
      buckets.set(chat, b);
      if (!a.title.trim()) return { error: "Not sent: no title" };
      if (b.left < 1) return { error: `Not sent: rate limit, next in ${Math.ceil(((1 - b.left) * REFILL_MS) / 1000)} s` };
      b.left--;
      return { notice: await add(chat, "notice", a.title.trim(), a.body.trim(), !!a.urgent) };
    },
    // A question card, a permission or plan ask, a widget. A worker chat's only with its bell on.
    async question(chat: string, question: string): Promise<Notice | null> {
      if (!state.watch.includes(chat) && (await host.worker(chat))) return null;
      return add(chat, "question", "Question", firstLine(question));
    },
    // Its questions are answered: no toast or count is left for them on any device.
    answered(chat: string): void {
      let changed = false;
      for (const n of state.list) if (n.chat === chat && n.kind === "question" && !n.seen) { n.seen = true; changed = true; }
      if (changed) save();
    },
    // A turn ended. The bell fires once; a chat still holding background work has not finished.
    async turnEnded(chat: string, end: { ok: boolean; line: string; holds: boolean }): Promise<Notice | null> {
      if (!state.watch.includes(chat) || (end.ok && end.holds)) return null;
      state.watch = state.watch.filter((id) => id !== chat);
      save();
      const kind = end.ok ? "finished" : "stopped";
      return add(chat, kind, end.ok ? "Finished" : "Stopped", firstLine(end.line));
    },
    watch(chat: string, on: boolean): void {
      if (on === state.watch.includes(chat)) return;
      state.watch = on ? [...state.watch, chat] : state.watch.filter((id) => id !== chat);
      save();
    },
    seen(ids: string[]): void {
      const s = new Set(ids);
      let changed = false;
      for (const n of state.list) if (s.has(n.id) && !n.seen) { n.seen = true; changed = true; }
      if (changed) save();
    },
    since(seq: number) {
      return { user: host.user, seq: state.seq, notices: state.list.filter((n) => n.seq > seq), seen: state.list.filter((n) => n.seen).map((n) => n.id), watched: [...state.watch], push: prefs() };
    },
    prefs,
    setPrefs(p: Partial<Record<string, unknown>>): void {
      for (const k of Object.keys(PUSH_DEFAULTS) as PushKind[]) { const v = p[k]; if (typeof v === "boolean") state.push[k] = v; }
      save();
    },
  };
}

export type Notices = ReturnType<typeof createNotices>;
// One per server process. Unset (a test, a tool run): chats run as they did, nothing is raised.
let current: Notices | null = null;
export const initNotices = (host: NoticeHost): Notices => (current = createNotices(host));
export const appNotices = (): Notices | null => current;
export const dropNotices = (): void => { current = null; };
