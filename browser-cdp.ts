// One browser, many chats: a filter between a chat's browser tools and the browser's DevTools socket.
//
// The tools (Playwright MCP) take over every tab they are told about. Behind this filter a chat is told only
// about its own: the tabs it opened, and what those tabs opened. Cookies and logins are the browser's, so
// they are shared. A chat cannot close the browser, move another chat's tab, or pull its own tab in front of
// the person who is looking at a different one.
type Json = Record<string, unknown>;
type Msg = { id?: number; method?: string; sessionId?: string; params?: Json; result?: Json; error?: Json };
type Info = { targetId: string; type: string; openerId?: string; url?: string; title?: string };

/** Which chat has which tab. Kept by the browser's manager, for all chats together. */
export class Tabs {
  private owner = new Map<string, string>(); // target id -> chat
  claim(target: string, chat: string): void { this.owner.set(target, chat); }
  of(target: string): string | undefined { return this.owner.get(target); }
  gone(target: string): void { this.owner.delete(target); }
  chat(id: string): string[] { return [...this.owner].filter(([, c]) => c === id).map(([t]) => t); }
  clear(): void { this.owner.clear(); }
  rename(from: string, to: string): void { for (const [t, c] of this.owner) if (c === from) this.owner.set(t, to); }
}

const OWN_IDS = 1_900_000_000; // this filter's own requests; the tools count up from 1
const err = (m: Msg, message: string): Msg => ({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), error: { code: -32000, message } });

export function cdpFilter(o: { chat: () => string; tabs: Tabs; toBrowser: (m: string) => void; toTools: (m: string) => void; front: () => boolean; opened?: () => void }) {
  let next = OWN_IDS;
  const dropped = new Set<string>();             // sessions of other chats' tabs
  const creating = new Set<number>();            // createTarget calls under way
  const listing = new Set<number>();
  let held: Msg[] = [];                          // a tab the browser named before its createTarget was answered
  const up = (m: Msg) => o.toBrowser(JSON.stringify(m)), down = (m: Msg) => o.toTools(JSON.stringify(m));
  const mine = (t: Info): boolean => {
    if (o.tabs.of(t.targetId)) return o.tabs.of(t.targetId) === o.chat();
    if (t.openerId && o.tabs.of(t.openerId) === o.chat()) { o.tabs.claim(t.targetId, o.chat()); return true; }
    return false;
  };
  // A tab of another chat waits for every connection that watches it: let it go on, and leave it.
  const leave = (session: string) => {
    dropped.add(session);
    up({ id: next++, method: "Runtime.runIfWaitingForDebugger", params: {}, sessionId: session });
    up({ id: next++, method: "Target.detachFromTarget", params: { sessionId: session } });
  };
  const targetEvent = (m: Msg): void => {
    const p = m.params as { targetInfo?: Info; targetId?: string; sessionId?: string };
    if (m.method === "Target.attachedToTarget") { if (mine(p.targetInfo!)) down(m); else leave(p.sessionId!); return; }
    if (m.method === "Target.detachedFromTarget") { if (!dropped.delete(p.sessionId!)) down(m); return; }
    const id = p.targetInfo?.targetId ?? p.targetId;
    if (id && o.tabs.of(id) === o.chat()) down(m);
  };
  return {
    fromTools(raw: string): void {
      const m = JSON.parse(raw) as Msg, p = m.params ?? {};
      const ok = () => down({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result: {} });
      switch (m.method) {
        case "Browser.close": return ok();
        case "Browser.setDownloadBehavior": return ok(); // it holds for the whole browser: downloads go to its own folder
        case "Page.bringToFront": if (!o.front()) return ok(); break;
        case "Target.closeTarget": case "Target.activateTarget": case "Target.attachToTarget":
          if (o.tabs.of(String(p.targetId)) !== o.chat()) return down(err(m, "No such tab"));
          break;
        case "Target.createTarget":
          creating.add(m.id!);
          // The first tab gets a window of its own: a tab behind another one in a window is not drawn.
          if (!o.tabs.chat(o.chat()).length) { up({ ...m, params: { ...p, newWindow: true } }); return; }
          break;
        case "Target.getTargets": listing.add(m.id!); break;
      }
      o.toBrowser(raw);
    },
    fromBrowser(raw: string): void {
      const m = JSON.parse(raw) as Msg;
      if (m.id !== undefined && m.id >= OWN_IDS) return;
      if (m.sessionId && dropped.has(m.sessionId)) return;
      if (m.id !== undefined && creating.delete(m.id)) {
        const id = (m.result as { targetId?: string } | undefined)?.targetId;
        if (id) o.tabs.claim(id, o.chat());
        const wait = held; held = [];
        if (!creating.size) for (const h of wait) targetEvent(h); else held = wait;
        down(m);
        if (id) o.opened?.();
        return;
      }
      if (m.id !== undefined && listing.delete(m.id)) {
        const all = (m.result as { targetInfos?: Info[] } | undefined)?.targetInfos ?? [];
        return down({ ...m, result: { targetInfos: all.filter((t) => o.tabs.of(t.targetId) === o.chat()) } });
      }
      if (!m.sessionId && m.method?.startsWith("Target.")) {
        // While this chat opens a tab, one that nobody has could be it: wait for the answer.
        const t = (m.params as { targetInfo?: Info }).targetInfo;
        if (m.method === "Target.attachedToTarget" && creating.size && t && !o.tabs.of(t.targetId) && !t.openerId) { held.push(m); return; }
        return targetEvent(m);
      }
      o.toTools(raw);
    },
  };
}
