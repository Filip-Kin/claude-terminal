// app/pluginhost.tsx
// Loads the front-end half of each plug-in the server reports as loaded (GET /app/api/plugins),
// and renders its slots: widget cards (show_widget / ctx.showWidget) and tool cards.
// PLUGIN_APPS comes from app/plugins.gen.ts, which app/build.ts writes on every build.
import React, { useState, useSyncExternalStore } from "react";
import { PLUGIN_APPS } from "./plugins.gen";
import { downloadUrl } from "./artifacts";
import type { AppPlugin, Host, ShellPanel, WidgetResult } from "./plugin-api";

// #region registry
type Info = { id: string; name: string; status: string; app: boolean; themes?: PluginTheme[] };
const names: Record<string, string> = {};
export type PluginTheme = { id: string; label: string; base: "dark" | "light"; plugin: string };
let apps: Record<string, AppPlugin> = {};
let themes: PluginTheme[] = [];
let ready = false;
let version = 0; // bumps on every change, so one snapshot covers apps, themes and the open panel
const listeners = new Set<() => void>();
const notify = () => { version++; for (const l of listeners) l(); };
let started = false;

export function initPlugins() {
  if (started) return;
  started = true;
  void (async () => {
    try {
      const r = await fetch("/app/api/plugins", { cache: "no-store" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = (await r.json()) as { plugins?: Info[] };
      const next: Record<string, AppPlugin> = {};
      const th: PluginTheme[] = [];
      for (const p of d.plugins || []) {
        if (p.status !== "loaded") continue;
        names[p.id] = p.name;
        for (const t of p.themes || []) th.push({ ...t, plugin: p.id });
        if (!p.app) continue;
        const load = PLUGIN_APPS[p.id];
        if (!load) { console.error(`[plugin] ${p.id}: not in this build (rebuild the app)`); continue; }
        try { next[p.id] = (await load()).default; }
        catch (e) { console.error(`[plugin] ${p.id}: app failed to load`, e); }
      }
      apps = next; themes = th;
      try { localStorage.setItem("ct-plugin-themes", JSON.stringify(th)); } catch { /* storage off */ }
    } catch (e) { console.error("[plugin] list failed", e); }
    ready = true;
    notify();
  })();
}

function usePluginState(): { apps: Record<string, AppPlugin>; ready: boolean } {
  useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => version);
  return { apps, ready };
}

// Themes from the last plug-in list, cached so the right theme class goes on before the first paint.
export function cachedPluginThemes(): PluginTheme[] {
  if (themes.length) return themes;
  try { const a = JSON.parse(localStorage.getItem("ct-plugin-themes") || "[]"); return Array.isArray(a) ? a : []; } catch { return []; }
}
export function usePluginThemes(): PluginTheme[] { usePluginState(); return ready ? themes : cachedPluginThemes(); }

// The App registers what plug-ins may drive: attach, composer text, send, the open chat's todos.
export type HostBridge = {
  conversationId: () => string | null;
  attach: (file: File) => Promise<void>;
  setComposer: (text: string) => void;
  send: (text: string) => Promise<void>;
  todos: () => unknown;
};
let bridge: HostBridge | null = null;
export function setHostBridge(b: HostBridge) { bridge = b; }

function hostFor(convId: string | null): Host {
  const need = () => { if (!bridge) throw new Error("app not ready"); return bridge; };
  return {
    conversationId: convId ?? bridge?.conversationId() ?? null,
    attach: (f) => need().attach(f),
    setComposer: (t) => need().setComposer(t),
    send: (t) => need().send(t),
    todos: () => bridge?.todos() ?? null,
    openPanel: (plugin, panel) => openPanel(plugin, panel),
    api: (path, init) => fetch(path, init),
    fileUrl: (p) => downloadUrl(convId ?? bridge?.conversationId() ?? null, p),
  };
}
// #endregion

// #region error boundary: a plug-in that throws while rendering shows one line, never a blank chat
class Guard extends React.Component<{ label: string; children: React.ReactNode }, { err: string | null }> {
  state = { err: null as string | null };
  static getDerivedStateFromError(e: unknown) { return { err: e instanceof Error ? e.message : String(e) }; }
  componentDidCatch(e: unknown) { console.error(`[plugin] ${this.props.label} crashed`, e); }
  render() { return this.state.err ? <div className="plugin-err" role="alert">{this.props.label} failed: {this.state.err}</div> : this.props.children; }
}
// #endregion

// #region widget card
export type WidgetItem = { kind: "widget"; widgetId: string; plugin: string; widget: string; props: Record<string, unknown>; title?: string; result?: WidgetResult };

async function postAnswer(convId: string | null, widgetId: string, body: { data?: unknown; cancel?: boolean }) {
  const r = await fetch("/app/api/widget-answer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: convId, widgetId, ...body }) });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try { const d = await r.json(); if (d?.error) msg = String(d.error); else if (d?.ok === false) msg = "Widget already closed"; } catch { /* no body */ }
    throw new Error(msg);
  }
}

export function WidgetCard({ it, convId }: { it: WidgetItem; convId: string | null }) {
  const { apps: a, ready: r } = usePluginState();
  const [err, setErr] = useState("");
  const Comp = a[it.plugin]?.widgets?.[it.widget];
  const label = `${it.plugin}/${it.widget}`;
  const cancel = async () => { setErr(""); try { await postAnswer(convId, it.widgetId, { cancel: true }); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } };
  const submit = async (data: unknown) => { setErr(""); await postAnswer(convId, it.widgetId, { data }); };
  let body: React.ReactNode;
  if (Comp) body = <Guard label={label}><Comp props={it.props} title={it.title} done={it.result} submit={submit} cancel={cancel} host={hostFor(convId)} /></Guard>;
  else if (!r) body = <div className="plugin-note">Loading</div>;
  else if (it.result) body = <div className="plugin-note">{"cancelled" in it.result ? "Cancelled" : "Submitted"}</div>;
  else body = <div className="plugin-note">Widget unavailable: {label} <button className="plugin-btn" onClick={cancel}>Cancel</button></div>;
  return (
    <div className="widget-card" data-plugin={it.plugin}>
      {it.title && <div className="widget-title">{it.title}</div>}
      {body}
      {err && <div className="plugin-err" role="alert">{err}</div>}
    </div>
  );
}
// #endregion

// #region tool cards
const PLUGIN_TOOL = /^mcp__plugin-([a-z0-9-]+)__(.+)$/;

// A plug-in's own card for one of its tools, or null to fall back to the plain tool card.
export function PluginToolCard({ name, input, result, resultText, isError, convId, fallback }: { name: string; input: unknown; result?: unknown; resultText?: string; isError?: boolean; convId: string | null; fallback: React.ReactNode }) {
  const { apps: a } = usePluginState();
  const m = PLUGIN_TOOL.exec(name);
  const Comp = m ? a[m[1]]?.cards?.[m[2]] : undefined;
  if (!m || !Comp) return <>{fallback}</>;
  return <Guard label={`${m[1]}/${m[2]}`}><Comp tool={m[2]} input={input} result={result} resultText={resultText} isError={isError} running={result === undefined} host={hostFor(convId)} /></Guard>;
}
export function isPluginTool(name: string): boolean { return PLUGIN_TOOL.test(name); }
// #endregion

// #region panels and viewers
type Open = { kind: "panel"; plugin: string; id: string } | { kind: "viewer"; plugin: string; id: string; path: string };
let open: Open | null = null;
export function openPanel(plugin: string, id: string) { open = { kind: "panel", plugin, id }; notify(); }
export function closePanel() { if (open) { open = null; notify(); } }

// Every panel of every loaded plug-in, for the sidebar buttons and a shell's own menu.
export function usePluginPanels(): ShellPanel[] {
  const { apps: a } = usePluginState();
  return Object.entries(a).flatMap(([plugin, ap]) => (ap.panels || []).map((p) => ({ plugin, id: p.id, title: p.title, icon: p.icon })));
}

export function PluginPanelButtons({ onOpen }: { onOpen?: () => void }) {
  const panels = usePluginPanels();
  return <>{panels.map((p) => (
    <button key={`${p.plugin}/${p.id}`} className="term-link" onClick={() => { openPanel(p.plugin, p.id); onOpen?.(); }}>
      {p.icon ?? <span className="plugin-ic" aria-hidden="true">▢</span>}{p.title}
    </button>
  ))}</>;
}

// A plug-in viewer for this local path, or null. Checked before a local file link downloads.
export function pluginViewerFor(path: string): { plugin: string; id: string } | null {
  for (const [plugin, ap] of Object.entries(apps)) for (const v of ap.viewers || []) {
    try { if (v.test(path)) return { plugin, id: v.id }; } catch (e) { console.error(`[plugin] ${plugin}/${v.id} viewer test failed`, e); }
  }
  return null;
}
export function openViewer(plugin: string, id: string, path: string) { open = { kind: "viewer", plugin, id, path }; notify(); }

// The open panel or viewer as a node (a shell places it itself; the default layout uses PanelDock).
export function useOpenPanel(convId: string | null): { node: React.ReactNode; title: string } | null {
  const { apps: a } = usePluginState();
  if (!open) return null;
  const ap = a[open.plugin];
  const host = hostFor(convId);
  if (open.kind === "panel") {
    const p = ap?.panels?.find((x) => x.id === open!.id);
    if (!p) return null;
    const C = p.component;
    return { title: p.title, node: <Guard label={`${open.plugin}/${p.id}`}><C host={host} close={closePanel} /></Guard> };
  }
  const v = ap?.viewers?.find((x) => x.id === open!.id);
  if (!v) return null;
  const C = v.component;
  const path = open.path;
  return { title: v.title || path.split("/").pop() || path, node: <Guard label={`${open.plugin}/${v.id}`}><C path={path} url={downloadUrl(convId, path)} host={host} close={closePanel} /></Guard> };
}

// Default layout: the open panel docks on the right (full screen on a phone).
export function PanelDock({ convId }: { convId: string | null }) {
  const o = useOpenPanel(convId);
  if (!o) return null;
  return (
    <aside className="plugin-dock" aria-label={o.title}>
      <div className="plugin-dock-head"><span>{o.title}</span><button className="modal-x" onClick={closePanel} aria-label="Close">×</button></div>
      <div className="plugin-dock-body">{o.node}</div>
    </aside>
  );
}

// The whole app: a plug-in shell when the active theme has one, else the default layout plus the dock.
export function PluginFrame({ themeId, convId, chat }: { themeId: string; convId: string | null; chat: React.ReactNode }) {
  const { apps: a } = usePluginState();
  const t = usePluginThemes().find((x) => x.id === themeId);
  if (t && a[t.plugin]?.shells?.[themeId]) return <PluginShell themeId={themeId} convId={convId} chat={chat} />;
  return <>{chat}<PanelDock convId={convId} /></>;
}

// A plug-in shell for the active theme, or null for the default layout.
export function PluginShell({ themeId, convId, chat }: { themeId: string; convId: string | null; chat: React.ReactNode }) {
  const { apps: a } = usePluginState();
  const panels = usePluginPanels();
  const o = useOpenPanel(convId);
  const t = usePluginThemes().find((x) => x.id === themeId);
  const S = t ? a[t.plugin]?.shells?.[themeId] : undefined;
  if (!S) return <>{chat}</>;
  return <Guard label={`${t!.plugin}/${themeId} shell`}><S chat={chat} host={hostFor(convId)} panels={panels} panel={o ? o.node : null} /></Guard>;
}
// #endregion

// #region composer and settings
export function PluginComposerButtons({ convId }: { convId: string | null }) {
  const { apps: a } = usePluginState();
  const btns = Object.entries(a).flatMap(([plugin, ap]) => (ap.composer?.buttons || []).map((b) => ({ plugin, b })));
  return <>{btns.map(({ plugin, b }) => (
    <button key={`${plugin}/${b.id}`} className="act-btn" title={b.label} aria-label={b.label}
      onClick={() => { try { b.onClick(hostFor(convId)); } catch (e) { console.error(`[plugin] ${plugin}/${b.id} failed`, e); } }}>
      {b.icon ?? <span className="plugin-ic">{b.label.slice(0, 1)}</span>}
    </button>
  ))}</>;
}

// Each plug-in's prompt rewrite, in plug-in order. A rewrite that throws is skipped and logged.
export function transformPrompt(text: string): string {
  let t = text;
  for (const [plugin, ap] of Object.entries(apps)) {
    const f = ap.composer?.transformPrompt;
    if (!f) continue;
    try { const r = f(t); if (typeof r === "string") t = r; } catch (e) { console.error(`[plugin] ${plugin} transformPrompt failed`, e); }
  }
  return t;
}

export function PluginSettings({ convId }: { convId: string | null }) {
  const { apps: a } = usePluginState();
  const list = Object.entries(a).filter(([, ap]) => ap.settings);
  if (!list.length) return null;
  return <>{list.map(([plugin, ap]) => { const C = ap.settings!; return (
    <div key={plugin} className="plugin-settings">
      <div className="settings-section">{names[plugin] || plugin}</div>
      <Guard label={`${plugin} settings`}><C host={hostFor(convId)} /></Guard>
    </div>
  ); })}</>;
}
// #endregion
