// Claude Wrapped: a full-screen, Stories-style recap of the year. Loaded on demand (React.lazy in main.tsx).
//
// Data: GET /app/api/wrapped?year= returns the JSON built by wrapped-scan.ts (see wrapped-build.ts for the
// shape). Every slide is skipped when its data is missing or thin; nothing is invented.
// Controls: tap the right or left third (or the chevrons) = next or back, press and hold = pause, swipe
// sideways = next or back, swipe down or X = close. Keys: arrows, Space, M, Esc.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { WrappedData } from "../wrapped-build";
import { AXIS_CUT } from "../wrapped-stats";
import { CARD_THEMES, Soundtrack, canvasBlob, confetti, renderCard } from "./wrapped-fx";

// #region data loading
interface Progress { phase: string; filesDone: number; filesTotal: number; bytesDone: number; bytesTotal: number }
type Load =
  | { k: "loading" }
  | { k: "scanning"; p: Progress | null }
  | { k: "none" }
  | { k: "error"; msg: string }
  | { k: "ready"; data: WrappedData };
type Reply =
  | { status: "ready"; data: WrappedData; refreshing: boolean }
  | { status: "scanning"; progress: Progress | null }
  | { status: "none" }
  | { status: "error"; error: string };

function useWrapped(year: number | undefined): { load: Load; rescan: () => void } {
  const q = year ? `?year=${year}` : ""; // no year: the server answers for the season's year
  const [load, setLoad] = useState<Load>({ k: "loading" });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pull = async () => {
      try {
        const r = await fetch(`/app/api/wrapped${q}`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = (await r.json()) as Reply;
        if (dead) return;
        if (j.status === "ready") setLoad({ k: "ready", data: j.data });
        else if (j.status === "scanning") { setLoad({ k: "scanning", p: j.progress }); timer = setTimeout(pull, 1000); }
        else if (j.status === "none") setLoad({ k: "none" });
        else setLoad({ k: "error", msg: j.error });
      } catch (e) {
        if (!dead) setLoad({ k: "error", msg: `Request failed: ${(e as Error).message}` });
      }
    };
    void pull();
    return () => { dead = true; if (timer) clearTimeout(timer); };
  }, [year, nonce]);
  const rescan = useCallback(() => {
    setLoad({ k: "scanning", p: null });
    fetch(`/app/api/wrapped/scan${q}`, { method: "POST" }).finally(() => setNonce((n) => n + 1));
  }, [year]);
  return { load, rescan };
}
// #endregion

// #region helpers
const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const hh = (h: number) => String(h).padStart(2, "0") + ":00";
const clock24 = (ts: number, tz: string) => new Date(ts).toLocaleTimeString("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const day = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
const longDay = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const big = (n: number) => (n >= 1e9 ? (n / 1e9).toFixed(n >= 1e11 ? 0 : 1) : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) : fmt(n));
const bigUnit = (n: number) => (n >= 1e9 ? "billion" : n >= 1e6 ? "million" : "");
const clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
const projLabel = (p: string) => (p === "Home" ? "Home folder" : p);
const niceRound = (x: number): number => {
  if (x < 20) return Math.max(1, Math.round(x));
  const mag = Math.pow(10, Math.floor(Math.log10(x)) - 1);
  const step = x < 100 ? 5 : mag * 5;
  return Math.max(1, Math.round(x / step) * step);
};
function usePrefersReduced(): boolean {
  const [r, setR] = useState(() => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const m = matchMedia("(prefers-reduced-motion: reduce)");
    const on = () => setR(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return r;
}
// #endregion

// #region story context
type Sfx = "reveal" | "right" | "wrong" | "flip" | "tick" | "win";
interface StoryCtx {
  data: WrappedData;
  year: number;
  reduced: boolean;
  pausedRef: React.MutableRefObject<boolean>; // visuals frozen: press-and-hold, or the start cover is up
  sfx: (k: Sfx) => void;
  poke: () => void; // an interaction happened: keep this slide up for a few more seconds
  next: () => void;
  replay: () => void;
}
const Ctx = createContext<StoryCtx | null>(null);
const useStory = (): StoryCtx => {
  const c = useContext(Ctx);
  if (!c) throw new Error("outside story");
  return c;
};

// Counts up from 0 on mount. Frozen while the story is on hold.
function useCount(to: number, dur = 1500, delay = 0): number {
  const { reduced, pausedRef } = useStory();
  const [v, setV] = useState(reduced ? to : 0);
  useEffect(() => {
    if (reduced) { setV(to); return; }
    let raf = 0, acc = -delay, last = performance.now();
    const tick = (t: number) => {
      const dt = t - last; last = t;
      if (!pausedRef.current) acc += dt;
      const p = clamp(acc / dur);
      setV(to * (1 - Math.pow(1 - p, 3)));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [to, dur, delay, reduced, pausedRef]);
  return v;
}
function Num({ to, dur, delay, f = fmt }: { to: number; dur?: number; delay?: number; f?: (n: number) => string }) {
  return <>{f(useCount(to, dur, delay))}</>;
}
// Staggered reveal: children fade and rise after `d` steps.
function R({ d = 0, children, className = "" }: { d?: number; children: React.ReactNode; className?: string }) {
  return <div className={"wr-r " + className} style={{ ["--d" as string]: `${d * 0.16}s` }}>{children}</div>;
}
function Since({ iso, label = "Since" }: { iso: string | null | undefined; label?: string }) {
  const { year } = useStory();
  if (!iso || iso <= `${year}-01-07`) return null;
  return <div className="wr-since">{label} {day(iso)}</div>;
}
function Typer({ text, delay = 1100, onDone }: { text: string; delay?: number; onDone?: () => void }) {
  const { reduced, pausedRef } = useStory();
  const [n, setN] = useState(reduced ? text.length : 0);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (reduced) { setN(text.length); done.current?.(); return; }
    const cps = Math.max(30, text.length / 4.5);
    let raf = 0, acc = -delay * cps / 1000, last = performance.now();
    const tick = (t: number) => {
      const dt = t - last; last = t;
      if (!pausedRef.current) acc += (dt * cps) / 1000;
      const k = clamp(Math.floor(acc), 0, text.length);
      setN(k);
      if (k >= text.length) { done.current?.(); return; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [text, delay, reduced, pausedRef]);
  return <>{text.slice(0, n)}<span className="wr-caret" /></>;
}
// #endregion

// #region slides
interface Theme { a: string; b: string; c: string; ink: string; accent: string; light?: boolean }
interface Slide { id: string; dur: number; theme: Theme; node: React.ReactNode }

const T = {
  ember: { a: "#ff6b3d", b: "#7a1fff", c: "#ff2d87", ink: "#fff", accent: "#ffe27a" },
  term: { a: "#06110c", b: "#0b2a1a", c: "#0f3d27", ink: "#d9ffe9", accent: "#5dffa6" },
  sun: { a: "#ffd400", b: "#ff9e00", c: "#fff27a", ink: "#17120a", accent: "#17120a", light: true },
  forest: { a: "#052e1a", b: "#0a5a35", c: "#14803f", ink: "#f0fff6", accent: "#b6ff3c" },
  fire: { a: "#ff3d00", b: "#ff9100", c: "#ffd000", ink: "#fff", accent: "#fff3b0" },
  blue: { a: "#1238c9", b: "#0ea5e9", c: "#6366f1", ink: "#fff", accent: "#aef0ff" },
  plum: { a: "#5b21b6", b: "#db2777", c: "#f97316", ink: "#fff", accent: "#ffe4f2" },
  teal: { a: "#042f2e", b: "#0f766e", c: "#14b8a6", ink: "#ecfffb", accent: "#7dfcf0" },
  mag: { a: "#9d174d", b: "#1e1b4b", c: "#be185d", ink: "#fff", accent: "#ffd2e6" },
  cream: { a: "#fff1dc", b: "#ffd9a8", c: "#ffc2a1", ink: "#26150a", accent: "#d9480f", light: true },
  steel: { a: "#0b1220", b: "#16253d", c: "#0e7490", ink: "#eaf6ff", accent: "#5ee1ff" },
  indigo: { a: "#1e1b4b", b: "#3730a3", c: "#a16207", ink: "#fff", accent: "#ffd166" },
  mint: { a: "#0f172a", b: "#be185d", c: "#10b981", ink: "#fff", accent: "#a7f3d0" },
  night: { a: "#070a24", b: "#161a5e", c: "#4c1d95", ink: "#eef0ff", accent: "#ffd166" },
  paper: { a: "#f6efe2", b: "#ecdcc0", c: "#f3c9a8", ink: "#231c15", accent: "#c4491f", light: true },
  gold: { a: "#0a0a0a", b: "#2a1c05", c: "#7a5400", ink: "#fff8e1", accent: "#ffc83d" },
  money: { a: "#022c22", b: "#047857", c: "#10b981", ink: "#ecfff6", accent: "#fde68a" },
  aurora: { a: "#0b1030", b: "#0d9488", c: "#9333ea", ink: "#fff", accent: "#fef08a" },
  limit: { a: "#1c0a0c", b: "#5a0f22", c: "#c2253a", ink: "#fff", accent: "#ffb199" },
  final: { a: "#120b16", b: "#2a1233", c: "#3b1a2a", ink: "#fff", accent: "#ffb48a" },
} satisfies Record<string, Theme>;

function Bars({ rows, accent, unit = "", max }: { rows: { name: string; v: number; sub?: string }[]; accent?: string; unit?: string; max?: number }) {
  const m = max ?? Math.max(...rows.map((r) => r.v), 1);
  return (
    <div className="wr-bars-list">
      {rows.map((r, i) => (
        <div className="wr-brow" key={r.name} style={{ ["--d" as string]: `${0.5 + i * 0.12}s` }}>
          <div className="wr-bl"><span className="wr-bn">{r.name}</span><span className="wr-bv">{r.sub ?? fmt(r.v) + unit}</span></div>
          <div className="wr-bt"><i style={{ width: `${(r.v / m) * 100}%`, background: accent }} /></div>
        </div>
      ))}
    </div>
  );
}

function Intro() {
  const { data, year } = useStory();
  const since = data.share.since;
  return (
    <div className="wr-col wr-center">
      <R d={0} className="wr-kicker">Claude Wrapped</R>
      <R d={1}><div className="wr-mega wr-grad">{year}</div></R>
      <R d={3} className="wr-h2">Your year with Claude</R>
      {since && since > `${year}-01-07` && <R d={4} className="wr-sub">Counted since {day(since)}</R>}
    </div>
  );
}

function FirstPrompt() {
  const { data, sfx } = useStory();
  const f = data.firstPrompt!;
  const [typed, setTyped] = useState(false);
  const onDone = useCallback(() => { setTyped(true); sfx("tick"); }, [sfx]);
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Where it started</R>
      <R d={1} className="wr-h2">Your first real prompt</R>
      <div className="wr-term">
        <div className="wr-term-bar"><i /><i /><i /><span>{day(f.date)} · {clock24(f.ts, data.tz)} · {projLabel(f.project)}</span></div>
        <div className="wr-term-body"><span className="wr-prompt-sign">&gt; </span><Typer text={f.text} onDone={onDone} /></div>
      </div>
      <div className={"wr-after" + (typed ? " on" : "")}>
        {data.prompts && data.prompts.count > 1 && <div className="wr-h2">Then {fmt(data.prompts.count - 1)} more.</div>}
      </div>
      <Since iso={data.coverage.history?.from ?? data.coverage.transcripts?.from} />
    </div>
  );
}

// Four ranges, exactly one contains the real value. Which one is fixed by the value itself, so a replay
// shows the same question.
export function optionsFor(real: number): { label: string; lo: number; hi: number }[] {
  const k = hash(String(Math.round(real))) % 4; // index of the range holding the real value
  const mult = [[1.4, 2.2, 3.5], [0.55, 1.5, 2.4], [0.3, 0.6, 1.5], [0.2, 0.4, 0.8]][k];
  const e = mult.map((m) => niceRound(real * m));
  // rounding may push the real value out of its range: pull the edges back around it
  if (k >= 1) e[k - 1] = Math.min(e[k - 1], Math.floor(real));
  if (k <= 2) e[k] = Math.max(e[k], Math.floor(real) + 1);
  for (let i = 1; i < 3; i++) if (e[i] <= e[i - 1]) e[i] = e[i - 1] + Math.max(1, Math.round(e[i - 1] * 0.25));
  if (k >= 1 && e[k - 1] <= 0) e[k - 1] = 1;
  const rs = [{ lo: 0, hi: e[0] }, { lo: e[0], hi: e[1] }, { lo: e[1], hi: e[2] }, { lo: e[2], hi: Infinity }];
  return rs.map((r) => ({ ...r, label: r.hi === Infinity ? `Over ${fmt(r.lo)}` : r.lo === 0 ? `Under ${fmt(r.hi)}` : `${fmt(r.lo)} to ${fmt(r.hi)}` }));
}

function QuizHours() {
  const { data, sfx, poke } = useStory();
  const hours = data.active!.hours;
  const opts = useMemo(() => optionsFor(hours), [hours]);
  const [pick, setPick] = useState<number | null>(null);
  const right = opts.findIndex((r) => hours >= r.lo && hours < r.hi);
  const choose = (i: number) => {
    if (pick !== null) return;
    setPick(i);
    sfx(i === right ? "right" : "wrong");
    setTimeout(() => sfx("reveal"), 700);
    poke();
  };
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Quick guess</R>
      {pick === null ? (
        <>
          <R d={1} className="wr-h1">How many hours did you spend with Claude?</R>
          <div className="wr-opts">
            {opts.map((o, i) => (
              <button key={i} data-tap className="wr-opt" style={{ ["--d" as string]: `${0.5 + i * 0.1}s` }} onClick={() => choose(i)}>{o.label}</button>
            ))}
          </div>
        </>
      ) : (
        <div className="wr-reveal">
          <div className={"wr-react " + (pick === right ? "good" : "bad")}>{pick === right ? "Nailed it." : "Not quite."}</div>
          <div className="wr-mega"><Num to={hours} dur={1800} delay={400} /></div>
          <div className="wr-h2">hours with Claude</div>
          <R d={6} className="wr-sub">That is {(hours / 24).toFixed(1)} days without a break, or {(hours / 40).toFixed(0)} full work weeks.</R>
          <R d={7} className="wr-tiny">{data.active!.definition}</R>
        </div>
      )}
      <Since iso={data.coverage.history?.from ?? data.coverage.transcripts?.from} />
    </div>
  );
}

function Calendar() {
  const { data, year } = useStory();
  const a = data.active!;
  const vals = Object.values(a.perDay).map((d) => d.p).filter((p) => p > 0).sort((x, y) => x - y);
  const q = (p: number) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] || 1;
  const cut = [q(0.25), q(0.5), q(0.75), q(0.92)];
  const level = (p: number) => (p <= 0 ? 0 : p <= cut[0] ? 1 : p <= cut[1] ? 2 : p <= cut[2] ? 3 : 4);
  const first = a.since || `${year}-01-01`;
  let n = 0;
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Showing up</R>
      <R d={1}><div className="wr-mega"><Num to={a.days} dur={1400} delay={300} /></div></R>
      <R d={2} className="wr-h2">days with Claude</R>
      <div className="wr-cal">
        {Array.from({ length: 12 }, (_, m) => {
          const dim = new Date(year, m + 1, 0).getDate();
          const off = new Date(year, m, 1).getDay();
          return (
            <div className="wr-month" key={m}>
              <div className="wr-mname">{MONTHS[m]}</div>
              <div className="wr-mgrid">
                {Array.from({ length: off }, (_, i) => <i key={"o" + i} className="wr-off" />)}
                {Array.from({ length: dim }, (_, d) => {
                  const k = `${year}-${String(m + 1).padStart(2, "0")}-${String(d + 1).padStart(2, "0")}`;
                  const day0 = a.perDay[k];
                  const p = day0?.p ?? 0;
                  const before = k < first;
                  return <i key={k} className={`wr-cell l${day0?.tokensOnly ? 1 : level(p)}` + (before ? " pre" : "")} style={{ ["--d" as string]: `${0.7 + (n++) * 0.005}s` }} title={k} />;
                })}
              </div>
            </div>
          );
        })}
      </div>
      <Since iso={first} />
    </div>
  );
}

function Streak() {
  const { data } = useStory();
  const s = data.active!.streak;
  return (
    <div className="wr-col wr-center">
      <R d={0} className="wr-kicker">Longest streak</R>
      <R d={1}><div className="wr-mega"><Num to={s.length} dur={1600} delay={300} /></div></R>
      <R d={2} className="wr-h2">days in a row</R>
      <div className="wr-flame">
        {Array.from({ length: Math.min(s.length, 60) }, (_, i) => <i key={i} style={{ ["--d" as string]: `${0.8 + i * 0.03}s`, height: `${30 + ((i * 37) % 50)}%` }} />)}
      </div>
      {s.start && s.end && <R d={5} className="wr-sub">{day(s.start)} to {day(s.end)}</R>}
      <Since iso={data.active!.since} />
    </div>
  );
}

function Words() {
  const { data } = useStory();
  const p = data.prompts!;
  const books = clamp(Math.round(p.comparison.n), 1, 12);
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">You typed</R>
      <R d={1}><div className="wr-mega"><Num to={p.count} dur={1600} delay={300} /></div></R>
      <R d={2} className="wr-h2">prompts</R>
      <R d={3} className="wr-stat"><b><Num to={p.words} dur={1800} delay={800} /></b> words, about {p.avgWords.toFixed(0)} a prompt</R>
      <div className="wr-books" aria-hidden>
        {Array.from({ length: books }, (_, i) => <i key={i} style={{ ["--d" as string]: `${1.4 + i * 0.1}s`, height: `${60 + ((i * 29) % 40)}%`, background: `hsl(${(i * 47) % 360} 75% 62%)` }} />)}
      </div>
      <R d={9} className="wr-h2">That is {p.comparison.n >= 10 ? fmt(p.comparison.n) : p.comparison.n.toFixed(1)} {p.comparison.unit}.</R>
      <Since iso={data.coverage.history?.from ?? data.coverage.transcripts?.from} />
    </div>
  );
}

function ModelGuess() {
  const { data, sfx, poke } = useStory();
  const m = data.models!;
  const opts = useMemo(() => {
    const top4 = m.list.slice(0, 4);
    return [...top4].sort((a, b) => hash(a.id + "x") - hash(b.id + "x"));
  }, [m]);
  const [pick, setPick] = useState<string | null>(null);
  const winner = m.list[0];
  const choose = (id: string) => {
    if (pick) return;
    setPick(id); sfx(id === winner.id ? "right" : "wrong"); setTimeout(() => sfx("reveal"), 600); poke();
  };
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Quick guess</R>
      {!pick ? (
        <>
          <R d={1} className="wr-h1">Which model was your number one?</R>
          <div className="wr-opts">
            {opts.map((o, i) => <button key={o.id} data-tap className="wr-opt" style={{ ["--d" as string]: `${0.5 + i * 0.1}s` }} onClick={() => choose(o.id)}>{o.name}</button>)}
          </div>
        </>
      ) : (
        <div className="wr-reveal">
          <div className={"wr-react " + (pick === winner.id ? "good" : "bad")}>{pick === winner.id ? "Nailed it." : "Not quite."}</div>
          <div className="wr-mega wr-mega-s">{winner.name}</div>
          <R d={3} className="wr-h2">{Math.round(winner.share * 100)}% of the {m.basis}</R>
          <Bars rows={m.list.slice(0, 5).map((r) => ({ name: r.name, v: r.share, sub: Math.round(r.share * 100) + "%" }))} max={winner.share} />
          {m.subagents && <R d={6} className="wr-note">Subagents ran mostly on {m.subagents.name}</R>}
        </div>
      )}
      <Since iso={m.from} />
    </div>
  );
}

function Projects() {
  const { data } = useStory();
  const rows = data.projects.slice(0, 6);
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Home base</R>
      <R d={1} className="wr-h1">Where you spent it</R>
      <Bars rows={rows.map((p) => ({ name: projLabel(p.name), v: p.prompts, sub: `${fmt(p.prompts)} prompts` + (p.hours >= 1 ? ` · ${p.hours.toFixed(0)} h` : "") }))} />
      <Since iso={data.coverage.history?.from ?? data.coverage.transcripts?.from} />
    </div>
  );
}

function BiggestDay() {
  const { data } = useStory();
  const b = data.biggestDay!;
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Your biggest day</R>
      <R d={1} className="wr-h1">{longDay(b.date)}</R>
      <R d={2}><div className="wr-mega"><Num to={b.prompts} dur={1500} delay={500} /></div></R>
      <R d={3} className="wr-h2">prompts in one day</R>
      <div className="wr-chips">
        {b.minutes >= 30 && <R d={5} className="wr-chip">{(b.minutes / 60).toFixed(1)} hours with Claude</R>}
        {b.tokens > 0 && <R d={6} className="wr-chip">{big(b.tokens)} {bigUnit(b.tokens)} tokens</R>}
        {b.project && <R d={7} className="wr-chip">Mostly in {projLabel(b.project)}</R>}
      </div>
    </div>
  );
}

function Genres() {
  const { data } = useStory();
  const g = data.genres;
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">You had a favourite</R>
      <R d={11}><div className="wr-mega wr-mega-s">{g[0].name}</div></R>
      <R d={13} className="wr-sub">{Math.round(g[0].share * 100)}% of your sessions</R>
      <div className="wr-late"><Bars rows={g.slice(0, 5).map((x) => ({ name: x.name, v: x.value, sub: Math.round(x.share * 100) + "%" }))} /></div>
      <Since iso={data.coverage.history?.from ?? data.coverage.transcripts?.from} />
    </div>
  );
}

function Toolbox() {
  const { data } = useStory();
  const e = data.extras;
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">The toolbox</R>
      <R d={1} className="wr-h1">What Claude reached for</R>
      <Bars rows={data.tools.slice(0, 6).map((t) => ({ name: t.name, v: t.count }))} />
      <div className="wr-chips">
        {e.gitCommits > 0 && <R d={9} className="wr-chip">{fmt(e.gitCommits)} commits</R>}
        {e.linesWritten > 0 && <R d={10} className="wr-chip">{fmt(e.linesWritten)} lines written</R>}
        {e.webSearches > 0 && <R d={11} className="wr-chip">{fmt(e.webSearches)} web searches</R>}
      </div>
      <Since iso={data.coverage.transcripts?.from} />
    </div>
  );
}

function Crew() {
  const { data } = useStory();
  const a = data.agents.total;
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Your crew</R>
      {a > 0 && <><R d={1}><div className="wr-mega"><Num to={a} dur={1500} delay={300} /></div></R><R d={2} className="wr-h2">subagents sent off to work</R></>}
      {data.skills.length > 0 && <><R d={3} className="wr-label">Skills</R><div className="wr-chips">{data.skills.slice(0, 4).map((s, i) => <R key={s.name} d={4 + i * 0.3} className="wr-chip">{s.name} <b>{s.count}</b></R>)}</div></>}
      {data.mcp.length > 0 && <><R d={6} className="wr-label">Connected tools</R><div className="wr-chips">{data.mcp.slice(0, 3).map((s, i) => <R key={s.name} d={7 + i * 0.3} className="wr-chip">{s.name.replace(/^claude[_]ai_/, "").replace(/_/g, " ")} <b>{s.count}</b></R>)}</div></>}
      {data.slash.length > 0 && <><R d={8} className="wr-label">Commands</R><div className="wr-chips">{data.slash.slice(0, 3).map((s, i) => <R key={s.name} d={9 + i * 0.3} className="wr-chip">/{s.name} <b>{s.count}</b></R>)}</div></>}
      <Since iso={data.coverage.transcripts?.from} />
    </div>
  );
}

function Langs() {
  const { data } = useStory();
  const l = data.langs.slice(0, 5);
  const cols = ["#ffd166", "#ef476f", "#06d6a0", "#118ab2", "#c77dff"];
  const R0 = 80, C = 2 * Math.PI * R0;
  let acc = 0;
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Your languages</R>
      <R d={1} className="wr-h1">{l[0].name} led the way</R>
      <div className="wr-donut">
        <svg viewBox="0 0 200 200">
          <circle cx="100" cy="100" r={R0} fill="none" stroke="rgba(255,255,255,.12)" strokeWidth="26" />
          {l.map((x, i) => {
            const len = x.share * C;
            const off = acc; acc += len;
            return <circle key={x.name} className="wr-arc" cx="100" cy="100" r={R0} fill="none" stroke={cols[i]} strokeWidth="26" strokeDasharray={`${Math.max(0, len - 2)} ${C}`} strokeDashoffset={-off} transform="rotate(-90 100 100)" style={{ ["--d" as string]: `${0.5 + i * 0.25}s` }} />;
          })}
        </svg>
        <div className="wr-donut-c">{Math.round(l[0].share * 100)}%</div>
      </div>
      <div className="wr-legend">{l.map((x, i) => <div key={x.name}><i style={{ background: cols[i] }} />{x.name} <b>{Math.round(x.share * 100)}%</b></div>)}</div>
      <Since iso={data.coverage.transcripts?.from} />
    </div>
  );
}

function Clock() {
  const { data, sfx, poke } = useStory();
  const c = data.clock!;
  const total = c.prompts.reduce((a, b) => a + b, 0);
  const max = Math.max(...c.prompts, 1);
  const [sel, setSel] = useState<number>(c.peak ?? 12);
  const ref = useRef<SVGSVGElement>(null);
  const down = useRef(false);
  const lastSel = useRef(sel);
  const at = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const ang = Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) + Math.PI / 2;
    const h = Math.floor((((ang % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI) * 24);
    if (h !== lastSel.current) { lastSel.current = h; setSel(h); sfx("tick"); }
    poke();
  };
  const bar = (h: number, len: number) => {
    const a = ((h + 0.5) / 24) * 2 * Math.PI - Math.PI / 2;
    return { x1: 150 + Math.cos(a) * 62, y1: 150 + Math.sin(a) * 62, x2: 150 + Math.cos(a) * (62 + len), y2: 150 + Math.sin(a) * (62 + len) };
  };
  return (
    <div className="wr-col wr-center">
      <R d={0} className="wr-kicker">The Claude clock</R>
      <R d={1} className="wr-h1">{c.label}</R>
      <svg ref={ref} data-tap className="wr-clock" viewBox="0 0 300 300"
        onPointerDown={(e) => { down.current = true; (e.target as Element).setPointerCapture?.(e.pointerId); at(e); }}
        onPointerMove={(e) => { if (down.current || e.pointerType === "mouse") at(e); }}
        onPointerUp={() => { down.current = false; }} onPointerCancel={() => { down.current = false; }}>
        <circle cx="150" cy="150" r="58" fill="rgba(255,255,255,.06)" />
        {[0, 6, 12, 18].map((h) => { const a = (h / 24) * 2 * Math.PI - Math.PI / 2; return <text key={h} x={150 + Math.cos(a) * 46} y={150 + Math.sin(a) * 46 + 4} textAnchor="middle" className="wr-ct">{hh(h).slice(0, 2)}</text>; })}
        {c.prompts.map((n, h) => {
          const b = bar(h, 6 + (n / max) * 74);
          return <line key={h} className={"wr-cbar" + (h === sel ? " sel" : "")} {...b} pathLength={1} style={{ ["--d" as string]: `${0.4 + h * 0.04}s` }} />;
        })}
      </svg>
      <div className="wr-clock-read" aria-live="polite">
        <b>{hh(sel)}</b> {fmt(c.prompts[sel])} prompts <span>{total ? ((c.prompts[sel] / total) * 100).toFixed(1) : 0}%</span>
      </div>
      <R d={5} className="wr-sub">{c.peak !== null && <>Peak at {hh(c.peak)}. </>}{c.nightShare >= 0.1 && <>{Math.round(c.nightShare * 100)}% after 22:00.</>}</R>
    </div>
  );
}

interface Receipt { key: string; front: string; back: string; note?: string; text?: string }
function Receipts() {
  const { data, sfx, poke } = useStory();
  const r = data.receipts!;
  const cards = useMemo<Receipt[]>(() => {
    const c: Receipt[] = [];
    if (r.please > 0) c.push({ key: "please", front: "Politeness", back: fmt(r.please), note: "times you said please" });
    if (r.thanks > 0) c.push({ key: "thanks", front: "Gratitude", back: fmt(r.thanks), note: "times you said thanks" });
    if (r.swears > 0) c.push({ key: "swears", front: "Language", back: fmt(r.swears), note: "prompts with swearing" });
    if (r.absolutelyRight > 0) c.push({ key: "ar", front: "Claude said", back: fmt(r.absolutelyRight), note: "You're absolutely right" });
    if (r.interrupts > 0) c.push({ key: "int", front: "Interruptions", back: fmt(r.interrupts), note: "times you cut Claude off" });
    if (r.limitHits > 0) c.push({ key: "lim", front: "Usage limits", back: fmt(r.limitHits), note: "times the limit cut in" });
    if (r.longest) c.push({ key: "long", front: "Longest prompt", back: fmt(r.longest.words), note: "words, " + day(r.longest.date) });
    if (r.shortest) c.push({ key: "short", front: "Shortest prompt", back: "“" + r.shortest.text.slice(0, 20) + "”", note: day(r.shortest.date) });
    if (r.mostRepeated) c.push({ key: "rep", front: "On repeat", back: "“" + r.mostRepeated.text.slice(0, 24) + "”", note: `typed ${fmt(r.mostRepeated.count)} times` });
    return c.slice(0, 8);
  }, [r]);
  const [on, setOn] = useState<Set<string>>(new Set());
  const flip = (k: string) => { setOn((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; }); sfx("flip"); poke(); };
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">The receipts</R>
      <R d={1} className="wr-h1">What the logs say</R>
      <div className="wr-flips">
        {cards.map((c, i) => (
          <button key={c.key} data-tap className={"wr-flip" + (on.has(c.key) ? " on" : "")} style={{ ["--d" as string]: `${0.4 + i * 0.1}s` }} onClick={() => flip(c.key)}>
            <span className="wr-flip-in">
              <span className="wr-face wr-front"><em>{c.front}</em><i>?</i></span>
              <span className="wr-face wr-back"><b>{c.back}</b><small>{c.note}</small></span>
            </span>
          </button>
        ))}
      </div>
      <Since iso={data.coverage.history?.from ?? data.coverage.transcripts?.from} />
    </div>
  );
}

const LIMIT_KINDS: [keyof NonNullable<WrappedData["limits"]>["byKind"], string][] = [["session", "Session"], ["weekly", "Weekly"], ["model", "Model"], ["spend", "Spend"]];
function Limits() {
  const { data } = useStory();
  const l = data.limits!;
  const kinds = LIMIT_KINDS.filter(([k]) => l.byKind[k] > 0);
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Plot twist</R>
      <R d={1} className="wr-h2">Claude left you on read</R>
      <R d={5}><div className="wr-mega"><Num to={l.total} dur={1500} delay={1100} /></div></R>
      <R d={6} className="wr-h2">{l.total === 1 ? "time" : "times"}</R>
      <R d={8} className="wr-stat"><b>{fmt(l.midTask)}</b> in the middle of a task</R>
      <div className="wr-chips">
        {kinds.map(([k, label], i) => <span key={k} className="wr-chip wr-r" style={{ ["--d" as string]: `${1.6 + i * 0.12}s` }}>{label} {fmt(l.byKind[k])}</span>)}
      </div>
      {l.resets.length > 0 && (
        <div className="wr-wall" aria-hidden>
          {l.resets.slice(-12).map((r, i) => <i key={i} className="wr-r" style={{ ["--d" as string]: `${2.0 + i * 0.05}s` }}>{r}</i>)}
        </div>
      )}
      <R d={14} className="wr-note">Worst day {day(l.worstDay.date)}, {fmt(l.worstDay.count)} {l.worstDay.count === 1 ? "hit" : "hits"}. Latest {l.latest.time} on {day(l.latest.date)}.</R>
      {l.cutOff && <R d={16} className="wr-quote">Cut off at “{l.cutOff.text.slice(0, 120)}{l.cutOff.text.length > 120 ? "…" : ""}”</R>}
      <Since iso={data.coverage.transcripts?.from} />
    </div>
  );
}

function Tokens() {
  const { data } = useStory();
  const t = data.tokens!;
  const months = t.byMonth.filter((m) => m.total > 0);
  const mx = Math.max(...months.map((m) => m.total), 1);
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">Tokens</R>
      <R d={1}><div className="wr-mega"><Num to={t.total} dur={1900} delay={300} f={(n) => big(n)} /></div></R>
      <R d={2} className="wr-h2">{bigUnit(t.total)} tokens read and written</R>
      <div className="wr-chart">
        {months.map((m, i) => (
          <div key={m.month} className={"wr-col-bar" + (m.source === "usage" ? " lo" : "")} style={{ ["--d" as string]: `${0.8 + i * 0.12}s` }}>
            <i style={{ height: `${Math.max(3, (m.total / mx) * 100)}%` }} />
            <span>{MONTHS[m.month]}</span>
          </div>
        ))}
      </div>
      <R d={9} className="wr-sub">{big(t.output)} {bigUnit(t.output)} of them were Claude's own words.</R>
      {t.byMonth.some((m) => m.source === "usage") && <R d={10} className="wr-note">Muted months include automated use</R>}
      <Since iso={t.from} />
    </div>
  );
}

function Cost() {
  const { data } = useStory();
  const c = data.tokens!.cost!;
  return (
    <div className="wr-col">
      <R d={0} className="wr-kicker">At API prices</R>
      <R d={1}><div className="wr-mega wr-mega-s"><Num to={c.usd} dur={2000} delay={300} f={(n) => "$" + fmt(n)} /></div></R>
      <R d={2} className="wr-h2">Estimate of what that use would cost</R>
      <Bars rows={c.byModel.slice(0, 4).map((m) => ({ name: m.name, v: m.usd, sub: "$" + fmt(m.usd) }))} />
      <R d={8} className="wr-tiny">List prices, {c.source}. A subscription is not billed this way.</R>
      <Since iso={c.from} label="Transcripts since" />
    </div>
  );
}

function Personality() {
  const { data, sfx } = useStory();
  const p = data.personality!;
  const host = useRef<HTMLDivElement>(null);
  const [flipped, setFlipped] = useState(false);
  const { reduced } = useStory();
  const flip = useCallback(() => {
    setFlipped((f) => {
      if (f) return f;
      sfx("win");
      if (host.current) confetti(host.current, ["#ffd166", "#ef476f", "#06d6a0", "#118ab2", "#c77dff", "#fff"], reduced);
      return true;
    });
  }, [sfx, reduced]);
  useEffect(() => { const t = setTimeout(flip, 5200); return () => clearTimeout(t); }, [flip]);
  const rows: { l: string; r: string; v: number }[] = [
    { l: "Day", r: "Night", v: clamp(p.axes.night / (AXIS_CUT.night * 2)) },
    { l: "Asker", r: "Builder", v: clamp(p.axes.builder / (AXIS_CUT.builder * 2)) },
    { l: "Hands-on", r: "Delegator", v: clamp(p.axes.delegator / (AXIS_CUT.delegator * 2)) },
    { l: "Sprint", r: "Marathon", v: clamp(p.axes.marathon / (AXIS_CUT.marathon * 2)) },
  ];
  return (
    <div className="wr-col wr-center" ref={host}>
      <R d={0} className="wr-kicker">And your Claude type is</R>
      <button data-tap className={"wr-card3d" + (flipped ? " on" : "")} onClick={flip} aria-label="Reveal">
        <span className="wr-card-in">
          <span className="wr-face wr-card-front"><i>?</i></span>
          <span className="wr-face wr-card-back">
            <small>{p.archetype.key}</small>
            <b>{p.archetype.name}</b>
            <em>{p.archetype.tagline}</em>
            <span className="wr-axes">
              {rows.map((a) => (
                <span key={a.l} className="wr-axis"><span>{a.l}</span><span className="wr-axtrack"><i style={{ left: `${a.v * 100}%` }} /></span><span>{a.r}</span></span>
              ))}
            </span>
          </span>
        </span>
      </button>
    </div>
  );
}

function Summary({ onReplay }: { onReplay: () => void }) {
  const { data, year } = useStory();
  const [theme, setTheme] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  useEffect(() => { if (cv.current) renderCard(cv.current, data.share, year, CARD_THEMES[theme]); }, [data, year, theme]);
  const file = async (): Promise<Blob | null> => (cv.current ? canvasBlob(cv.current) : null);
  const save = async () => {
    const b = await file();
    if (!b) { setMsg("Save failed: no image"); return; }
    const u = URL.createObjectURL(b);
    const a = document.createElement("a");
    a.href = u; a.download = `claude-wrapped-${year}.png`; a.click();
    setTimeout(() => URL.revokeObjectURL(u), 4000);
    setMsg(null);
  };
  const share = async () => {
    try {
      const b = await file();
      if (!b) throw new Error("no image");
      const f = new File([b], `claude-wrapped-${year}.png`, { type: "image/png" });
      if (navigator.canShare && !navigator.canShare({ files: [f] })) throw new Error("files not supported");
      await navigator.share({ files: [f], title: `My ${year} with Claude` });
      setMsg(null);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setMsg(`Share failed: ${(e as Error).message}`);
    }
  };
  return (
    <div className="wr-col wr-sum">
      <R d={0} className="wr-kicker">That was {year}</R>
      <R d={1} className="wr-cardwrap"><canvas ref={cv} className="wr-sharecv" /></R>
      <div className="wr-themes" data-tap>
        {CARD_THEMES.map((t, i) => (
          <button key={t.id} data-tap className={"wr-theme" + (i === theme ? " on" : "")} style={{ background: `linear-gradient(135deg, ${t.bg[0]}, ${t.bg[1]})`, color: t.accent }} onClick={() => setTheme(i)} aria-label={t.name} title={t.name} />
        ))}
      </div>
      <div className="wr-actions" data-tap>
        <button data-tap className="wr-btn pri" onClick={save}>Save</button>
        {typeof navigator.share === "function" && <button data-tap className="wr-btn" onClick={share}>Share</button>}
        <button data-tap className="wr-btn" onClick={onReplay}>Replay</button>
      </div>
      {msg && <div className="wr-err">{msg}</div>}
    </div>
  );
}
// #endregion

// #region slide list
function buildSlides(d: WrappedData, onReplay: () => void): Slide[] {
  const s: Slide[] = [];
  const add = (id: string, dur: number, theme: Theme, node: React.ReactNode) => s.push({ id, dur, theme, node });
  const prompts = d.prompts?.count ?? 0;
  add("intro", 5200, T.ember, <Intro />);
  if (d.firstPrompt && prompts >= 2) add("first", 11000, T.term, <FirstPrompt />);
  if (d.active && d.active.hours >= 1) add("hours", 45000, T.sun, <QuizHours />);
  if (d.active && d.active.days >= 3) add("calendar", 9500, T.forest, <Calendar />);
  if (d.active && d.active.streak.length >= 3) add("streak", 6500, T.fire, <Streak />);
  if (d.prompts && prompts >= 20) add("words", 8500, T.blue, <Words />);
  if (d.models && d.models.list.length >= 2) add("model", 45000, T.plum, <ModelGuess />);
  if (d.projects.length >= 2) add("projects", 8000, T.teal, <Projects />);
  if (d.biggestDay && d.biggestDay.prompts >= 10) add("bigday", 8000, T.mag, <BiggestDay />);
  if (d.genres.length >= 2) add("genres", 10000, T.cream, <Genres />);
  if (d.tools.length >= 3) add("tools", 8500, T.steel, <Toolbox />);
  if (d.agents.total > 0 || d.skills.length > 0 || d.mcp.length > 0) add("crew", 9000, T.indigo, <Crew />);
  if (d.langs.length >= 2) add("langs", 8500, T.mint, <Langs />);
  if (d.clock && d.clock.prompts.reduce((a, b) => a + b, 0) >= 30) add("clock", 16000, T.night, <Clock />);
  if (d.receipts && prompts >= 20) {
    const r = d.receipts;
    const n = [r.please, r.thanks, r.swears, r.absolutelyRight, r.interrupts, r.limitHits, r.longest ? 1 : 0, r.shortest ? 1 : 0, r.mostRepeated ? 1 : 0].filter((x) => x > 0).length;
    if (n >= 3) add("receipts", 40000, T.paper, <Receipts />);
  }
  if (d.limits && d.limits.total > 0) add("limits", 12500, T.limit, <Limits />);
  if (d.tokens && d.tokens.byMonth.filter((m) => m.total > 0).length >= 2) add("tokens", 9000, T.gold, <Tokens />);
  if (d.tokens?.cost && d.tokens.cost.usd >= 1) add("cost", 8500, T.money, <Cost />);
  if (d.personality) add("type", 14000, T.aurora, <Personality />);
  add("summary", Infinity, T.final, <Summary onReplay={onReplay} />);
  return s;
}
// #endregion

// #region story shell
const HOLD_MS = 240;
function Story({ data, year, onClose, needsStart }: { data: WrappedData; year: number; onClose: () => void; needsStart: boolean }) {
  const reduced = usePrefersReduced();
  const [idx, setIdx] = useState(0);
  const [started, setStarted] = useState(!needsStart);
  const [holding, setHolding] = useState(false);
  const [userPause, setUserPause] = useState(false);
  const [hidden, setHidden] = useState(document.hidden);
  const [muted, setMuted] = useState(() => { try { return localStorage.getItem("wrapped-mute") === "1"; } catch { return false; } });
  const [replayKey, setReplayKey] = useState(0);
  const paused = holding || userPause || hidden || !started;
  const timerPausedRef = useRef(paused); // the slide timer
  timerPausedRef.current = paused;
  const pausedRef = useRef(holding || !started); // counters, typing and CSS animations: only a hold freezes those
  pausedRef.current = holding || !started;

  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => { rootRef.current?.focus({ preventScroll: true }); }, []);
  const replay = useCallback(() => { setIdx(0); setReplayKey((k) => k + 1); }, []);
  const slides = useMemo(() => buildSlides(data, replay), [data, replay]);
  const slide = slides[Math.min(idx, slides.length - 1)];
  const idxRef = useRef(0);
  idxRef.current = idx;

  // sound
  const music = useRef<Soundtrack | null>(null);
  if (!music.current) music.current = new Soundtrack(muted);
  const startAudio = useCallback(() => { void music.current!.start().then(() => music.current!.setLevel(idxRef.current / Math.max(1, slides.length - 1))); }, [slides.length]);
  useEffect(() => {
    // opening from the drawer was a click, so audio can start at once; a bare URL waits for the first tap
    if (started && (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation?.hasBeenActive) startAudio();
    const m = music.current!;
    return () => m.close();
  }, [started, startAudio]);
  useEffect(() => { music.current!.setLevel(idx / Math.max(1, slides.length - 1)); }, [idx, slides.length]);
  useEffect(() => { music.current!.pause(paused); }, [paused]);
  useEffect(() => { music.current!.setMuted(muted); try { localStorage.setItem("wrapped-mute", muted ? "1" : "0"); } catch { /* storage off */ } }, [muted]);
  const sfx = useCallback((k: Sfx) => music.current!.stinger(k), []);

  // timer
  const elapsed = useRef(0);
  const barRef = useRef<HTMLDivElement>(null);
  const durRef = useRef(slide.dur);
  durRef.current = slide.dur;
  const go = useCallback((n: number) => {
    const t = clamp(n, 0, slides.length - 1);
    if (t === idxRef.current) return;
    elapsed.current = 0;
    setIdx(t);
  }, [slides.length]);
  const next = useCallback(() => { const i = idxRef.current; if (i < slides.length - 1) go(i + 1); }, [go, slides.length]);
  // back restarts the slide when it has been up for a moment, else goes to the previous one
  const prev = useCallback(() => {
    if (elapsed.current > 1800 || idxRef.current === 0) { elapsed.current = 0; setReplayKey((k) => k + 1); }
    else go(idxRef.current - 1);
  }, [go]);
  const poke = useCallback(() => { const left = 9000; elapsed.current = Math.min(elapsed.current, durRef.current - left); }, []);
  useEffect(() => { elapsed.current = 0; }, [replayKey]);
  useEffect(() => {
    let raf = 0, last = performance.now();
    const tick = (t: number) => {
      const dt = Math.min(100, t - last); last = t;
      if (!timerPausedRef.current && Number.isFinite(durRef.current)) {
        elapsed.current += dt;
        if (elapsed.current >= durRef.current) { next(); }
      }
      if (barRef.current) barRef.current.style.transform = `scaleX(${Number.isFinite(durRef.current) ? clamp(elapsed.current / durRef.current) : 1})`;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [next]);

  // visibility and keys
  useEffect(() => {
    const on = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); return; }
      if (!started) return;
      if (e.key === "ArrowRight") { e.preventDefault(); startAudio(); next(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); startAudio(); prev(); }
      else if (e.key === " " && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); startAudio(); setUserPause((p) => !p); }
      else if (e.key === "m" || e.key === "M") setMuted((m) => !m);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [next, prev, onClose, started, startAudio]);

  // pointer: tap thirds, hold, swipe
  const g = useRef<{ x: number; y: number; t: number; holdT: ReturnType<typeof setTimeout> | null; held: boolean; moved: boolean } | null>(null);
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as Element).closest("[data-tap], button, a, input")) return;
    startAudio();
    const st = { x: e.clientX, y: e.clientY, t: performance.now(), holdT: null as ReturnType<typeof setTimeout> | null, held: false, moved: false };
    st.holdT = setTimeout(() => { if (!st.moved) { st.held = true; setHolding(true); } }, HOLD_MS);
    g.current = st;
  };
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = g.current;
    if (!st) return;
    if (Math.hypot(e.clientX - st.x, e.clientY - st.y) > 12) { st.moved = true; if (st.holdT) clearTimeout(st.holdT); }
  };
  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = g.current;
    g.current = null;
    if (!st) return;
    if (st.holdT) clearTimeout(st.holdT);
    if (st.held) { setHolding(false); return; }
    const dx = e.clientX - st.x, dy = e.clientY - st.y;
    if (st.moved) {
      if (dy > 90 && dy > Math.abs(dx)) onClose();
      else if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) (dx < 0 ? next : prev)();
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    if (fx < 0.33) prev(); else if (fx > 0.67) next();
  };
  const onCancel = () => { const st = g.current; g.current = null; if (st?.holdT) clearTimeout(st.holdT); if (st?.held) setHolding(false); };

  const ctx = useMemo<StoryCtx>(() => ({ data, year, reduced, pausedRef, sfx, poke, next, replay }), [data, year, reduced, sfx, poke, next, replay]);
  const th = slide.theme;
  const style = { ["--a" as string]: th.a, ["--b" as string]: th.b, ["--c" as string]: th.c, ["--ink" as string]: th.ink, ["--ac" as string]: th.accent } as React.CSSProperties;

  return (
    <Ctx.Provider value={ctx}>
      <div className={"wr-root" + (holding || !started ? " paused" : "") + (reduced ? " reduced" : "") + (th.light ? " light" : "")} style={style} role="dialog" aria-modal="true" aria-label={`Wrapped ${year}`} tabIndex={-1} ref={rootRef}>
        <div className="wr-bd" aria-hidden><i /><i /><i /></div>
        <button data-tap className="wr-nav wr-nav-l" onClick={() => { startAudio(); prev(); }} aria-label="Previous" disabled={idx === 0}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M15 5l-7 7 7 7" /></svg></button>
        <div className="wr-stage" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onCancel}>
          <div className="wr-fx" aria-hidden><i /><i /><i /></div>
          <div className="wr-segs" aria-hidden>
            {slides.map((sl, i) => (
              <span key={sl.id} className="wr-seg"><i ref={i === idx ? barRef : undefined} style={{ transform: i < idx ? "scaleX(1)" : i > idx ? "scaleX(0)" : undefined }} /></span>
            ))}
          </div>
          <div className="wr-top">
            <span className="wr-brand">Wrapped {year}</span>
            <span className="wr-top-r">
              <button data-tap className="wr-ic" onClick={() => { startAudio(); setMuted((m) => !m); }} aria-label={muted ? "Unmute" : "Mute"} title={muted ? "Unmute" : "Mute"}>
                {muted
                  ? <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z" /><path d="M22 9l-6 6M16 9l6 6" /></svg>
                  : <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.500a9 9 0 0 1 0 13" /></svg>}
              </button>
              <button data-tap className="wr-ic" onClick={() => setUserPause((p) => !p)} aria-label={userPause ? "Play" : "Pause"} title={userPause ? "Play" : "Pause"}>
                {userPause
                  ? <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4l13 8-13 8z" /></svg>
                  : <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4h4v16H6zM14 4h4v16h-4z" /></svg>}
              </button>
              <button data-tap className="wr-ic" onClick={onClose} aria-label="Close" title="Close"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
            </span>
          </div>
          <div className="wr-slide" data-slide={slide.id} key={slide.id + ":" + replayKey}>{slide.node}</div>
          {!started && (
            <div className="wr-cover">
              <div className="wr-kicker">Claude Wrapped</div>
              <div className="wr-mega wr-grad">{year}</div>
              <button data-tap className="wr-btn pri big" onClick={() => { setStarted(true); startAudio(); }}>Start</button>
            </div>
          )}
        </div>
        <button data-tap className="wr-nav wr-nav-r" onClick={() => { startAudio(); next(); }} aria-label="Next" disabled={idx >= slides.length - 1}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M9 5l7 7-7 7" /></svg></button>
      </div>
    </Ctx.Provider>
  );
}
// #endregion

// #region overlay (states)
export default function WrappedOverlay({ onClose, year: yearProp }: { onClose: () => void; year?: number }) {
  const { load, rescan } = useWrapped(yearProp);
  const year = load.k === "ready" ? load.data.year : yearProp ?? new Date().getFullYear();
  const needsStart = useRef(!(navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation?.hasBeenActive).current;
  useEffect(() => {
    if (load.k === "ready") return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [load.k, onClose]);
  if (load.k === "ready") {
    const d = load.data;
    const empty = !d.prompts && !d.tokens;
    if (!empty) return <Story data={d} year={year} onClose={onClose} needsStart={needsStart} />;
  }
  const pct = load.k === "scanning" && load.p && load.p.bytesTotal ? clamp(load.p.bytesDone / load.p.bytesTotal) : null;
  return (
    <div className="wr-root wr-state" style={{ ["--a" as string]: "#1c1424", ["--b" as string]: "#3b1a2a", ["--c" as string]: "#2a1233", ["--ink" as string]: "#fff", ["--ac" as string]: "#ffb48a" } as React.CSSProperties} role="dialog" aria-label={`Wrapped ${year}`}>
      <div className="wr-bd" aria-hidden><i /><i /><i /></div>
      <button className="wr-ic wr-close-abs" onClick={onClose} aria-label="Close"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
      <div className="wr-statebox">
        <div className="wr-kicker">Wrapped {year}</div>
        {load.k === "loading" && <div className="wr-h2">Loading</div>}
        {load.k === "scanning" && (
          <>
            <div className="wr-h2">Scanning</div>
            <div className="wr-prog"><i style={{ width: pct === null ? "12%" : `${pct * 100}%` }} className={pct === null ? "ind" : ""} /></div>
            <div className="wr-tiny">{load.p && load.p.filesTotal ? `${fmt(load.p.filesDone)} of ${fmt(load.p.filesTotal)} files` : "Starting"}</div>
          </>
        )}
        {(load.k === "none" || (load.k === "ready")) && <div className="wr-h2">No activity this year</div>}
        {load.k === "error" && (
          <>
            <div className="wr-h2">{load.msg}</div>
            <button className="wr-btn pri" onClick={rescan}>Retry</button>
          </>
        )}
      </div>
    </div>
  );
}
// #endregion
