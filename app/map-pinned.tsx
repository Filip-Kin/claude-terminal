// A pinned card as it stands on the chat map: the card itself and, for when it is too small to read, its mark
// on the project's circle. The painter (map-paint.ts) places both. Nothing here takes the focus.
import React, { useState, useSyncExternalStore } from "react";
import { CARD_FACE, etaText, lastValue, percentText, progressText, share, spanText, sparkline, valueText, type Card } from "./map-card";

export type CardEnv = { now: () => number; removed: () => void };
export const CardContext = React.createContext<CardEnv>({ now: () => Date.now(), removed: () => {} });

// the countdown is read again now and then: the card is drawn again only when its minute has changed
const tick = (changed: () => void) => { const t = setInterval(changed, 10_000); return () => clearInterval(t); };

function Body({ card }: { card: Card }) {
  const { now } = React.useContext(CardContext);
  const minute = useSyncExternalStore(tick, () => Math.floor(now() / 60_000));
  const title = <div className="cc-title">{card.title}</div>;
  if (card.kind === "progress") {
    const eta = card.eta === undefined ? null : etaText(card.eta, Math.max(now(), minute * 60_000));
    return (
      <>
        {title}
        <div className="cc-bar" role="progressbar" aria-label={card.title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(share(card) * 100)}><span style={{ transform: `scaleX(${share(card)})` }} /></div>
        <div className="cc-row"><b>{progressText(card)}</b>{eta && <span className="cc-eta">{eta.at} · {eta.left}</span>}</div>
      </>
    );
  }
  if (card.kind === "number") return (
    <>
      {title}
      <div className="cc-number">{valueText(card.value)}{card.unit && <small>{card.unit}</small>}</div>
    </>
  );
  if (card.kind === "status") return (
    <>
      <div className="cc-status"><i className="cc-dot" aria-label={card.tone ?? "info"} />{title}</div>
      {card.text && <div className="cc-line">{card.text}</div>}
    </>
  );
  const last = lastValue(card);
  return (
    <>
      {title}
      <div className="cc-row"><b className="cc-last">{valueText(last)}{card.unit && <small>{card.unit}</small>}</b></div>
      <svg className="cc-spark" viewBox="0 0 150 30" preserveAspectRatio="none" role="img" aria-label={card.title}><polyline points={sparkline(card.p, 150, 30)} /></svg>
    </>
  );
}

// On its project's circle: an arc round the disc for progress, a dot for a status, a short tick for a number or
// a series. Sized and turned by the painter (--mk-*).
function Mark({ card }: { card: Card }) {
  return (
    <svg width={1} height={1} aria-hidden>
      {card.kind === "progress" ? (
        <>
          <circle className="cc-arc-track" />
          <circle className="cc-arc" pathLength={100} strokeDasharray={`${share(card) * 100} 100`} />
        </>
      ) : card.kind === "status" ? <circle className="cc-mark-dot" /> : <line className="cc-mark-tick" x1={-4} x2={4} />}
    </svg>
  );
}

export function CardFace({ card, object }: { card: Card; object: string }) {
  const { removed } = React.useContext(CardContext);
  const [failed, setFailed] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const dismiss = async () => {
    setBusy(true); setFailed(null);
    try {
      const r = await fetch("/app/api/cards/dismiss", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: card.id }) });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
      removed();
    } catch (e) {
      console.error("[cards] not removed:", card.id, e);
      setFailed(`Not removed: ${(e as Error).message}`);
      setBusy(false);
    }
  };
  const tone = card.tone ? ` t-${card.tone}` : "";
  const hint = card.kind === "progress" ? percentText(card) : card.text;
  return (
    <div className="cm-item cm-pinned" data-kind="card">
      <div className={`cm-card k-${card.kind}${tone}`} data-el="face" data-tap={"card:" + object} role="button" tabIndex={0} aria-label={`${card.title}: ${card.chatTitle}`} title={[card.title, hint, card.chatTitle].filter(Boolean).join("\n")}
        style={{ width: CARD_FACE.w, height: CARD_FACE.h, left: -CARD_FACE.w / 2, top: -CARD_FACE.h / 2 }}>
        <Body card={card} />
        <div className="cc-chat">{failed ? <span className="cc-failed" role="alert">{failed}</span> : <><span>{card.chatTitle}</span>{card.kind === "series" && <em>{spanText(card.p)}</em>}</>}</div>
        <button type="button" className="cc-x" aria-label="Remove card" title="Remove card" disabled={busy} onMouseDown={(e) => e.preventDefault()} onClick={(e) => { e.stopPropagation(); void dismiss(); }}>×</button>
      </div>
      <span className={"cm-card-mark" + tone} data-el="badge"><Mark card={card} /></span>
    </div>
  );
}
