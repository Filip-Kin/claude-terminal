// Fixture front end: the pad widget and a card for ask_pad.
import React, { useState } from "react";
import { defineAppPlugin, type WidgetProps, type ToolCardProps } from "@ct/plugin-api";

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

export default defineAppPlugin({ widgets: { pad: Pad }, cards: { ask_pad: PadCard } });
