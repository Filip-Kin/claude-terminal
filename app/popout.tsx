// The side panel in a window of its own. One way for every panel kind: the window is this app at
// /app?popout=<kind>, and it gets its content through sessionStorage, which a window opened by a page starts
// with a copy of (so a reload of the window keeps it). Closing the window, or its "Back to panel" button,
// puts the content back in the panel.
import { useCallback, useEffect, useRef, useState } from "react";

const KEY = "ct-popout";
type Back = { ctPopoutBack: string; data: unknown };

/** The page that has the panel. `back` gets the content of a window that was closed or sent back. */
export function usePopout<T>(kind: string, back: (data: T, asked: boolean) => void): (data: T, width: number) => boolean {
  const open = useRef(new Map<Window, T>()), cb = useRef(back);
  cb.current = back;
  useEffect(() => {
    const onMessage = (e: MessageEvent<Back>) => {
      if (e.origin !== location.origin || e.data?.ctPopoutBack !== kind) return;
      open.current.delete(e.source as Window);
      cb.current(e.data.data as T, true);
    };
    const t = setInterval(() => { for (const [w, data] of open.current) if (w.closed) { open.current.delete(w); cb.current(data, false); } }, 500);
    window.addEventListener("message", onMessage);
    return () => { clearInterval(t); window.removeEventListener("message", onMessage); };
  }, [kind]);
  return useCallback((data, width) => {
    try { sessionStorage.setItem(KEY, JSON.stringify(data)); } catch (e) { console.error("[popout] content not handed over:", e); return false; }
    const w = window.open(`/app?popout=${encodeURIComponent(kind)}`, "_blank", `popup,width=${Math.round(width)},height=${Math.round(window.innerHeight)}`);
    sessionStorage.removeItem(KEY);
    if (!w) { console.error("[popout] window blocked by the browser"); return false; }
    open.current.set(w, data);
    return true;
  }, [kind]);
}

/** Which panel this page is the window of; null: it is the app itself. */
export const popoutKind = (): string | null => new URLSearchParams(location.search).get("popout");

/** The window's side: its content, and the way back while the page that opened it is there. */
export function usePopoutContent<T>(kind: string): { data: T | null; set: (d: T) => void; back: (() => void) | null } {
  const [data, setData] = useState<T | null>(() => { try { return JSON.parse(sessionStorage.getItem(KEY) || "null") as T | null; } catch { return null; } });
  const [opener, setOpener] = useState(() => !!window.opener && !window.opener.closed);
  useEffect(() => { const t = setInterval(() => setOpener(!!window.opener && !window.opener.closed), 1000); return () => clearInterval(t); }, []);
  useEffect(() => { // as the app: always the current build
    const own = document.querySelector<HTMLScriptElement>('script[src*="/app/assets/main-"]')?.src.match(/main-([A-Za-z0-9]+)\.js/)?.[1];
    const t = setInterval(() => void fetch("/app/api/version", { cache: "no-store" }).then((r) => r.text()).then((v) => { if (own && v.trim() && v.trim() !== "dev" && v.trim() !== own) location.reload(); }).catch(() => { /* offline */ }), 60_000);
    return () => clearInterval(t);
  }, []);
  const set = useCallback((d: T) => { setData(d); try { sessionStorage.setItem(KEY, JSON.stringify(d)); } catch { /* a reload shows the one before */ } }, []);
  const back = () => { (window.opener as Window).postMessage({ ctPopoutBack: kind, data } satisfies Back, location.origin); window.close(); };
  return { data, set, back: opener ? back : null };
}
