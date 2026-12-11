// Fixture front end: one of every slot.
import React, { useEffect, useState } from "react";
import { defineAppPlugin, type WidgetProps, type ToolCardProps, type PanelProps, type ShellProps, type ViewerProps } from "@ct/plugin-api";

function Pad({ props, done, submit, cancel }: WidgetProps) {
  const [text, setText] = useState("");
  if (done) return <div>{"cancelled" in done ? "Cancelled" : "Sent"}</div>;
  return (
    <div>
      <input value={text} placeholder={String(props.hint || "")} onChange={(e) => setText(e.target.value)} />
      <button className="plugin-btn" onClick={() => void submit({ text })}>Send</button>
      <button className="plugin-btn" onClick={() => void cancel()}>Cancel</button>
    </div>
  );
}
function PadCard({ resultText, running }: ToolCardProps) { return <div className="echo-card">{running ? "Pad open" : `Pad: ${resultText}`}</div>; }
function Notes({ host, close }: PanelProps) {
  return (
    <div className="echo-notes">
      <button className="plugin-btn" onClick={() => host.setComposer("from echo notes")}>Fill</button>
      <button className="plugin-btn" onClick={close}>Close</button>
    </div>
  );
}
function Shell({ chat, panels, panel, host }: ShellProps) {
  return (
    <div className="echo-shell">
      <div className="echo-shell-bar">Echo desktop{panels.map((p) => <button key={p.id} className="plugin-btn" onClick={() => host.openPanel(p.plugin, p.id)}>{p.title}</button>)}</div>
      <div className="echo-shell-main"><div className="echo-shell-chat">{chat}</div>{panel && <div className="echo-shell-panel">{panel}</div>}</div>
    </div>
  );
}
function TxtViewer({ url }: ViewerProps) {
  const [t, setT] = useState("Loading");
  useEffect(() => { fetch(url).then((r) => r.text()).then(setT).catch((e) => setT(`Load failed: ${e}`)); }, [url]);
  return <pre className="echo-viewer">{t}</pre>;
}

export default defineAppPlugin({
  widgets: { pad: Pad },
  cards: { ask_pad: PadCard },
  panels: [{ id: "notes", title: "Echo notes", component: Notes }],
  shells: { "echo-retro": Shell },
  composer: {
    buttons: [{ id: "stamp", label: "Echo stamp", onClick: (h) => h.setComposer("stamped") }],
    transformPrompt: (t) => (t.startsWith("!echo ") ? `${t.slice(6)} [echo]` : t),
  },
  settings: () => <div className="echo-settings">Echo settings</div>,
  viewers: [{ id: "txt", title: "Echo text", test: (p) => p.endsWith(".echo.txt"), component: TxtViewer }],
});
