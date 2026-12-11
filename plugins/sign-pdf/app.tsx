// Sign PDF, front half: the signature-pad widget and the sign_pdf tool card.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { defineAppPlugin, type WidgetProps, type ToolCardProps } from "@ct/plugin-api";

type Box = { x: number; y: number; w: number; h: number };
type DateSpec = { text: string; x: number; y: number; size: number }; // y is the baseline
type Pt = [number, number];
type Size = { w: number; h: number };
type Props = { path: string; page: number; pageCount: number; pages: Size[]; sig: Box; date: DateSpec | null };

const TAG = "[plugin sign-pdf]";
const PAD_W = 700; // pad canvas units; the stroke width below is 0.55 pt at a 140 pt box
const LINE_W = (0.55 * PAD_W) / 140;
const MIN_W = 24;
const MIN_BOX_PX = 160; // the signature box is shown at least this wide, so a finger can place it
const MAX_ZOOM = 3;
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
const r1 = (v: number) => Math.round(v * 10) / 10;
const PATH = (s: Pt[]) => s.map((p, i) => `${i ? "L" : "M"}${p[0]} ${p[1]}`).join(" ");
const DATE_OK = /^[\x20-\x7E -ÿ]*$/; // what Helvetica (WinAnsi) can draw

// #region drag helper
type DragFn = (dx: number, dy: number) => void; // dx, dy in page points since the press
function useDrag(scale: () => number) {
  return useCallback((apply: DragFn) => (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault(); e.stopPropagation();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const sx = e.clientX, sy = e.clientY, k = scale();
    const move = (m: PointerEvent) => apply((m.clientX - sx) * k, (m.clientY - sy) * k);
    const end = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", end); el.removeEventListener("pointercancel", end); };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
  }, [scale]);
}
// #endregion

function Pad({ props, done, submit, cancel, host }: WidgetProps) {
  const p = props as unknown as Props;
  const [page, setPage] = useState(p.page);
  const sizeOf = (n: number): Size => p.pages?.[n - 1] || { w: 612, h: 792 };
  const size = sizeOf(page);
  const [sig, setSig] = useState<Box>(p.sig);
  const [date, setDate] = useState<DateSpec | null>(p.date);
  const [strokes, setStrokes] = useState<Pt[][]>([]);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [img, setImg] = useState("");
  const sigId = React.useId();
  const wrap = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const [fitW, setFitW] = useState(0); // width of the scroll container: the fit-to-width page width
  const cvs = useRef<HTMLCanvasElement>(null);
  const live = useRef<Pt[][]>([]);
  const ratio = useRef(p.sig.h / p.sig.w);
  const padH = Math.round(PAD_W * ratio.current);
  const scale = useCallback(() => size.w / (wrap.current?.getBoundingClientRect().width || size.w), [size.w]);
  const drag = useDrag(scale);
  // zoom from the box as first placed, so resizing the box never rescales the page under the finger
  const zoom = fitW ? clamp(MIN_BOX_PX / ((p.sig.w / sizeOf(p.page).w) * fitW), 1, MAX_ZOOM) : 1;
  const dpi = Math.round(clamp(110 * zoom, 110, 220));
  useLayoutEffect(() => {
    const el = view.current; if (!el) return;
    const measure = () => setFitW(Math.max(0, el.offsetWidth - 2)); // minus the 1 px borders
    measure();
    const ro = new ResizeObserver(measure); ro.observe(el);
    return () => ro.disconnect();
  }, [done]);

  // page image, fetched through the host so a failure shows its real reason
  useEffect(() => {
    if (done) return;
    let url = "";
    let dead = false;
    void (async () => {
      try {
        const r = await host.api(`/app/api/p/sign-pdf/page?path=${encodeURIComponent(p.path)}&page=${page}&dpi=${dpi}`);
        if (!r.ok) { let m = `HTTP ${r.status}`; try { const d = await r.json(); if (d?.error) m = String(d.error); } catch { /* not json */ } throw new Error(m); }
        url = URL.createObjectURL(await r.blob());
        if (!dead) setImg(url);
      } catch (e) { console.error(`${TAG} page preview failed`, e); if (!dead) setStatus(`Page preview failed: ${reason(e)}`); }
    })();
    return () => { dead = true; if (url) URL.revokeObjectURL(url); };
  }, [p.path, page, dpi, done, host]);

  // keep the box and date inside the page when the page changes
  useEffect(() => {
    setSig((b) => { const w = Math.min(b.w, size.w), h = w * ratio.current; return { x: clamp(b.x, 0, size.w - w), y: clamp(b.y, 0, size.h - h), w, h }; });
    setDate((d) => (d ? { ...d, x: clamp(d.x, 0, size.w - 10), y: clamp(d.y, d.size, size.h) } : d));
  }, [size.w, size.h]);

  // centre the signature box in the scroll container on mount, on a page change and when the zoom is known
  const sigRef = useRef(sig); sigRef.current = sig;
  useLayoutEffect(() => {
    const v = view.current, w = wrap.current; if (!v || !w || !fitW) return;
    const k = w.offsetWidth / size.w, b = sigRef.current;
    v.scrollLeft = (b.x + b.w / 2) * k - v.clientWidth / 2;
    v.scrollTop = (b.y + b.h / 2) * k - v.clientHeight / 2;
  }, [page, fitW, zoom, size.w]);

  // redraw the pad canvas
  const draw = useCallback(() => {
    const c = cvs.current; const g = c?.getContext("2d");
    if (!c || !g) return;
    g.clearRect(0, 0, c.width, c.height);
    g.strokeStyle = "#000"; g.fillStyle = "#000"; g.lineWidth = LINE_W; g.lineCap = "round"; g.lineJoin = "round";
    for (const s of live.current) {
      if (s.length === 1) { g.beginPath(); g.arc(s[0][0], s[0][1], LINE_W * 0.75, 0, Math.PI * 2); g.fill(); continue; }
      g.beginPath(); g.moveTo(s[0][0], s[0][1]);
      for (const q of s.slice(1)) g.lineTo(q[0], q[1]);
      g.stroke();
    }
  }, []);
  useLayoutEffect(draw, [strokes, draw, done]);

  const at = (e: React.PointerEvent<HTMLCanvasElement>): Pt => {
    const r = e.currentTarget.getBoundingClientRect();
    return [r1(((e.clientX - r.left) * PAD_W) / r.width), r1(((e.clientY - r.top) * padH) / r.height)];
  };
  const down = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
    live.current = [...live.current, [at(e)]]; setStrokes(live.current); setStatus("");
  };
  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const s = live.current[live.current.length - 1];
    s.push(at(e)); setStrokes([...live.current]);
  };

  const moveSig = (b0: Box): DragFn => (dx, dy) => setSig({ ...b0, x: clamp(b0.x + dx, 0, size.w - b0.w), y: clamp(b0.y + dy, 0, size.h - b0.h) });
  const sizeSig = (b0: Box): DragFn => (dx) => {
    const w = clamp(b0.w + dx, MIN_W, Math.min(size.w - b0.x, (size.h - b0.y) / ratio.current));
    setSig({ ...b0, w, h: w * ratio.current });
  };
  const moveDate = (d0: DateSpec): DragFn => (dx, dy) => setDate({ ...d0, x: clamp(d0.x + dx, 0, size.w - 10), y: clamp(d0.y + dy, d0.size, size.h) });
  const keyMove = (e: React.KeyboardEvent, fn: (dx: number, dy: number) => void) => {
    const k = e.shiftKey ? 10 : 2;
    const d: Record<string, [number, number]> = { ArrowLeft: [-k, 0], ArrowRight: [k, 0], ArrowUp: [0, -k], ArrowDown: [0, k] };
    if (d[e.key]) { e.preventDefault(); fn(d[e.key][0], d[e.key][1]); }
  };

  const sign = async () => {
    if (!strokes.length) { setStatus("No signature"); return; }
    const text = (date?.text || "").trim();
    if (!DATE_OK.test(text)) { setStatus("Sign failed: date has characters Helvetica cannot draw"); return; }
    setBusy(true); setStatus("");
    try {
      await submit({ strokes, padW: PAD_W, padH, page, sig: { x: r1(sig.x), y: r1(sig.y), w: r1(sig.w), h: r1(sig.h) }, date: date && text ? { text, x: r1(date.x), y: r1(date.y), size: date.size } : null });
      setStatus("Signed");
    } catch (e) { console.error(`${TAG} submit failed`, e); setStatus(`Sign failed: ${reason(e)}`); setBusy(false); }
  };
  const abort = async () => {
    setBusy(true);
    try { await cancel(); setStatus("Cancelled"); }
    catch (e) { console.error(`${TAG} cancel failed`, e); setStatus(`Sign failed: ${reason(e)}`); setBusy(false); }
  };

  if (done) return <div className="sp-status" role="status">{"cancelled" in done ? "Cancelled" : "Signed"}</div>;
  if (status === "Signed" || status === "Cancelled") return <div className="sp-status" role="status">{status}</div>;

  const pc = (v: number, of: number) => `${(v / of) * 100}%`;
  return (
    <div className="sp">
      {p.pageCount > 1 && (
        <label className="sp-field">Page
          <select value={page} onChange={(e) => setPage(Number(e.target.value))} disabled={busy}>
            {Array.from({ length: p.pageCount }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
          </select>
        </label>
      )}
      <div className="sp-view" ref={view}>
      <div className="sp-page" ref={wrap} style={{ aspectRatio: `${size.w} / ${size.h}`, width: fitW ? `${fitW * zoom}px` : "100%" }}>
        {img && <img src={img} alt={`Page ${page}`} draggable={false} />}
        <div
          className="sp-sig" role="group" aria-label="Signature box" tabIndex={0}
          style={{ left: pc(sig.x, size.w), top: pc(sig.y, size.h), width: pc(sig.w, size.w), height: pc(sig.h, size.h) }}
          onPointerDown={drag(moveSig(sig))} onKeyDown={(e) => keyMove(e, moveSig(sig))}
        >
          <svg viewBox={`0 0 ${PAD_W} ${padH}`} preserveAspectRatio="none" aria-hidden="true">
            {strokes.map((s, i) => s.length === 1
              ? <circle key={i} cx={s[0][0]} cy={s[0][1]} r={LINE_W * 0.75} fill="#000" />
              : <path key={i} d={PATH(s)} fill="none" stroke="#000" strokeWidth={LINE_W} strokeLinecap="round" strokeLinejoin="round" />)}
          </svg>
          <span className="sp-grip" role="slider" aria-label="Resize signature" aria-valuemin={MIN_W} aria-valuemax={Math.round(size.w)} aria-valuenow={Math.round(sig.w)} tabIndex={0}
            onPointerDown={drag(sizeSig(sig))}
            onKeyDown={(e) => { const k = e.shiftKey ? 10 : 2; if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); sizeSig(sig)(k, 0); } if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); sizeSig(sig)(-k, 0); } }} />
        </div>
        {date && (
          <span
            className={`sp-date${date.text ? "" : " sp-empty"}`} role="group" aria-label="Date position" tabIndex={0}
            style={{ left: pc(date.x, size.w), top: pc(date.y - date.size * 0.85, size.h), fontSize: `${(date.size / size.w) * 100}cqw` }}
            onPointerDown={drag(moveDate(date))} onKeyDown={(e) => keyMove(e, moveDate(date))}
          >{date.text}</span>
        )}
      </div>
      </div>
      <div className="sp-field">
        <span id={sigId}>Signature</span>
        <canvas ref={cvs} width={PAD_W} height={padH} className="sp-canvas" role="img" aria-labelledby={sigId} style={{ aspectRatio: `${PAD_W} / ${padH}` }}
          onPointerDown={down} onPointerMove={move} />
      </div>
      {date && (
        <label className="sp-field">Date
          <input type="text" value={date.text} maxLength={200} onChange={(e) => setDate({ ...date, text: e.target.value })} disabled={busy} />
        </label>
      )}
      <div className="sp-actions">
        <button className="plugin-btn" onClick={() => { live.current = []; setStrokes([]); setStatus(""); }} disabled={busy}>Clear</button>
        <button className="plugin-btn sp-primary" onClick={() => void sign()} disabled={busy}>Sign</button>
        <button className="plugin-btn" onClick={() => void abort()} disabled={busy}>Cancel</button>
      </div>
      <div className={status.startsWith("Sign failed") || status.startsWith("Page preview") ? "plugin-err sp-live" : "sp-status sp-live"} role="status" aria-live="polite">{status}</div>
    </div>
  );
}

function SignCard({ resultText, isError, running }: ToolCardProps) {
  if (running) return <div className="sp-card">Signature pending</div>;
  const t = (resultText || "").trim();
  if (isError) return <div className="sp-card sp-card-err">{t.split("\n")[0] || "Sign failed"}</div>;
  if (/^cancelled$/i.test(t)) return <div className="sp-card">Cancelled</div>;
  const m = /^Signed: (.+) \(page \d+\)$/.exec(t);
  return <div className="sp-card">{m ? `Signed: ${m[1].split("/").pop()}` : t.split("\n")[0]}</div>;
}

export default defineAppPlugin({ widgets: { "signature-pad": Pad }, cards: { sign_pdf: SignCard } });
