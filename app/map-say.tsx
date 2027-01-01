// The input row of a chat window on the map. It sends nothing itself: the page gives it the chat view's own
// send and stop (main.tsx).
import React, { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { MapObject } from "./map-model";
import { attachedCount, loadDraft, onAttached, onDraft, draftKey, pastedImages, saveDraft } from "./composer-store";

export type SendResult = { ok: true; queued: boolean } | { error: string };
export type SayApi = {
  send: (chat: string, text: string) => Promise<SendResult>;
  stop: (chat: string) => Promise<void>;
  ask: (chat: string) => Promise<string | null>; // the question it waits on
  compose: (chat: string, files?: File[]) => void; // the full composer for it, beside the map
};
export type SayHere = SayApi & { focus: (id: string | null) => void }; // focus: the object being written in
export const SayContext = React.createContext<SayHere | null>(null);

export const Expand = () => <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7" /></svg>;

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

// With the panel open, that is the one place to type: no window has a box of its own then. The draft is the
// chat's, so it is in the panel, and back in the window when the panel shuts.
export const PanelOpen = createContext(false);
type SayProps = { chat: string; id: string; status: string; onSent: (text: string, ok: boolean) => void }; // ok false: not taken after all
export function Say(props: SayProps) {
  const panel = useContext(PanelOpen);
  return <QuickBox key={panel ? "panel" : "own"} {...props} panel={panel} />; // anew: a box that goes gives the focus back
}
function QuickBox({ chat, id, status, onSent, panel }: SayProps & { panel: boolean }) {
  const api = useContext(SayContext);
  const [text, setText] = useState(() => loadDraft(chat)); // the chat view's own draft
  useEffect(() => onDraft((key, v, by) => { if (by === "app" && key === draftKey(chat)) setText(v); }), [chat]);
  const files = useSyncExternalStore(onAttached, () => attachedCount(chat), () => attachedCount(chat));
  const [note, setNote] = useState<string | null>(null);
  const [question, setQuestion] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const sending = useRef(false), waiting = status === "waiting";
  useEffect(() => {
    if (!waiting || !api) { setQuestion(null); return; }
    let dead = false;
    api.ask(chat).then((q) => { if (!dead) setQuestion(q); }, (e) => console.error("[chatmap] question not loaded:", e));
    return () => { dead = true; };
  }, [waiting, chat]);
  // a row that goes while it has the focus gives it back (no blur is told of an element taken away)
  const had = useRef(false);
  had.current = focused;
  useEffect(() => () => { if (had.current) api?.focus(null); }, []);
  const write = (v: string) => { setText(v); saveDraft(chat, v, "map"); };
  const expand = (add?: File[]) => api?.compose(chat, add);
  const send = async () => {
    const out = text.trim();
    if (files) { expand(); return; } // what is attached goes with it: sent from the composer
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
  // a question is answered in the composer: the window, tapped as any window, opens it. While this box is
  // written in it stays as it is, and the question is a bar over it.
  if (waiting && !focused) return question ? <div className="cm-ask" data-chat={chat}>{question}</div> : null;
  if (panel) return null;
  return (
    <>
      {waiting && <button type="button" className="cm-askbar" onPointerDown={(e) => e.preventDefault()} onClick={() => expand()}>Question</button>}
      <form className={"cm-say" + (status === "busy" ? " busy" : "")} data-el="say" data-chat={chat} onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <input value={text.replace(/\n+/g, " ")} placeholder="Message" aria-label="Message" enterKeyHint="send" onChange={(e) => write(e.target.value)}
          onPaste={(e) => { const add = pastedImages(e.clipboardData); if (add.length) { e.preventDefault(); expand(add); } }}
          // a one-line box would lose the lines of a draft: that one is written in the composer
          onFocus={() => { if (text.includes("\n")) { expand(); return; } setFocused(true); api?.focus(id); }} onBlur={() => { setFocused(false); api?.focus(null); }}
          // the keys are the text's: not the window's (Enter would open the chat) nor the page's
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") e.currentTarget.blur(); else if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
        {status === "busy" && <button type="button" onClick={() => { api?.stop(chat).catch((e) => { console.error("[chatmap] not stopped:", e); setNote(`Stop failed: ${(e as Error).message}`); }); }}>Stop</button>}
        <button type="button" className={"cm-expand" + (files ? " has-dot" : "")} aria-label="Composer" title="Composer" onClick={() => expand()} onKeyDown={(e) => e.stopPropagation()}><Expand /></button>
      </form>
      {note && <div className="cm-say-err">{note}</div>}
    </>
  );
}
