// app/pluginhost.tsx
// Loads the front-end half of each plug-in the server reports as loaded (GET /app/api/plugins),
// and renders its slots: widget cards (show_widget / ctx.showWidget) and tool cards.
// PLUGIN_APPS comes from app/plugins.gen.ts, which app/build.ts writes on every build.
import React, { useState, useSyncExternalStore } from "react";
import { PLUGIN_APPS } from "./plugins.gen";
import { downloadUrl } from "./artifacts";
import type { AppPlugin, Host, WidgetResult } from "./plugin-api";

// #region registry
type Info = { id: string; status: string; app: boolean };
let apps: Record<string, AppPlugin> = {};
let ready = false;
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };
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
      for (const p of d.plugins || []) {
        if (p.status !== "loaded" || !p.app) continue;
        const load = PLUGIN_APPS[p.id];
        if (!load) { console.error(`[plugin] ${p.id}: not in this build (rebuild the app)`); continue; }
        try { next[p.id] = (await load()).default; }
        catch (e) { console.error(`[plugin] ${p.id}: app failed to load`, e); }
      }
      apps = next;
    } catch (e) { console.error("[plugin] list failed", e); }
    ready = true;
    notify();
  })();
}

function usePluginApps(): { apps: Record<string, AppPlugin>; ready: boolean } {
  const snap = useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => apps);
  return { apps: snap, ready };
}

function hostFor(convId: string | null): Host {
  return { conversationId: convId, api: (path, init) => fetch(path, init), fileUrl: (p) => downloadUrl(convId, p) };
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
  const { apps: a, ready: r } = usePluginApps();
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
  const { apps: a } = usePluginApps();
  const m = PLUGIN_TOOL.exec(name);
  const Comp = m ? a[m[1]]?.cards?.[m[2]] : undefined;
  if (!m || !Comp) return <>{fallback}</>;
  return <Guard label={`${m[1]}/${m[2]}`}><Comp tool={m[2]} input={input} result={result} resultText={resultText} isError={isError} running={result === undefined} host={hostFor(convId)} /></Guard>;
}
export function isPluginTool(name: string): boolean { return PLUGIN_TOOL.test(name); }
// #endregion
