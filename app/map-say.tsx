// The input row of a chat window on the map. It sends nothing itself: the page gives it the chat view's own
// send and stop (main.tsx).
import React, { useContext, useEffect, useRef, useState } from "react";
import type { MapObject } from "./map-model";

export type SendResult = { ok: true; queued: boolean } | { error: string };
export type SayApi = {
  send: (chat: string, text: string) => Promise<SendResult>;
  stop: (chat: string) => Promise<void>;
  ask: (chat: string) => Promise<string | null>; // the question it waits on
};
export type SayHere = SayApi & { focus: (id: string | null) => void }; // focus: the object being written in
export const SayContext = React.createContext<SayHere | null>(null);

// A chat a person can write to: not one that is over, and not a subagent inside another.
export const canSay = (o: Pick<MapObject, "kind" | "inner" | "open" | "dim">): boolean => o.kind === "chat" && !o.inner && !o.dim && !!o.open && !o.open.artifact;

// What came of a send, from what the chat view's send left behind: its id (null: not taken), the delivery
// state and the chat's last item (a refusal is written there).
export function sendOutcome(id: string | null, state: string | null, last: { kind: string; text?: string } | undefined): SendResult {
  if (state === "queued") return { ok: true, queued: true };
  if (id !== null) return { ok: true, queued: false };
  const why = last?.kind === "ration" ? last.text : last?.kind === "assistant" ? /^\s*_([\s\S]*)_\s*$/.exec(last.text ?? "")?.[1] : undefined;
  return { error: (why ?? "not sent").replace(/\s+/g, " ") };
}

const drafts = new Map<string, string>(); // a window that goes and comes back keeps what was typed
export function Say({ chat, id, status, onSent }: { chat: string; id: string; status: string; onSent: (text: string, ok: boolean) => void }) { // ok false: not taken after all
  const api = useContext(SayContext);
  const [text, setText] = useState(drafts.get(chat) ?? "");
  const [note, setNote] = useState<string | null>(null);
  const [question, setQuestion] = useState<string | null>(null);
  const focused = useRef(false), sending = useRef(false), waiting = status === "waiting";
  useEffect(() => {
    if (!waiting || !api) { setQuestion(null); return; }
    let dead = false;
    api.ask(chat).then((q) => { if (!dead) setQuestion(q); }, (e) => console.error("[chatmap] question not loaded:", e));
    return () => { dead = true; };
  }, [waiting, chat]);
  // a row that goes while it has the focus gives it back (no blur is told of an element taken away)
  useEffect(() => { if (waiting && focused.current) { focused.current = false; api?.focus(null); } }, [waiting]);
  useEffect(() => () => { if (focused.current) api?.focus(null); }, []);
  const write = (v: string) => { setText(v); if (v) drafts.set(chat, v); else drafts.delete(chat); };
  const send = async () => {
    const out = text.trim();
    if (!api || !out || sending.current) return;
    sending.current = true;
    write(""); setNote(null); onSent(out, true);
    try {
      const r = await api.send(chat, out);
      if ("error" in r) { onSent(out, false); write(out); setNote(`Send failed: ${r.error}`); } else if (r.queued) setNote("Queued");
    } catch (e) {
      console.error("[chatmap] not sent:", e);
      onSent(out, false); write(out); setNote(`Send failed: ${(e as Error).message}`);
    } finally { sending.current = false; }
  };
  // a question is answered in the chat view: a tap on the window goes there
  if (waiting) return question ? <div className="cm-ask">{question}</div> : null;
  return (
    <>
      <form className={"cm-say" + (status === "busy" ? " busy" : "")} data-el="say" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <input value={text} placeholder="Message" aria-label="Message" enterKeyHint="send" onChange={(e) => write(e.target.value)}
          onFocus={() => { focused.current = true; api?.focus(id); }} onBlur={() => { focused.current = false; api?.focus(null); }}
          // the keys are the text's: not the window's (Enter would open the chat) nor the page's
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") e.currentTarget.blur(); else if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
        {status === "busy" && <button type="button" onClick={() => { api?.stop(chat).catch((e) => { console.error("[chatmap] not stopped:", e); setNote(`Stop failed: ${(e as Error).message}`); }); }}>Stop</button>}
      </form>
      {note && <div className="cm-say-err">{note}</div>}
    </>
  );
}
