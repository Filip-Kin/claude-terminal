// The time slider: the map as it was, its events replayed at REPLAY times their speed.
import React, { useEffect, useState } from "react";
import type { MapData } from "./map-model";

const REPLAY = 20, TICK_MS = 250, PLAY_MS = 10 * 60_000, RANGE_MS = 30_000, FETCH_MS = 150, SHOWN_MS = 60 * 60_000;
export type Range = { from: number; to: number };

// The map at `at` as it plays on from there; null while live or not loaded yet.
export function replayed(then: MapData, at: number, elapsed: number): MapData {
  const now = at + Math.min(PLAY_MS, elapsed * REPLAY);
  return { ...then, now, events: then.events.filter((e) => e.ts <= now && e.ts > now - SHOWN_MS) };
}
export function useHistory(): { at: number | null; setAt: (at: number | null) => void; past: MapData | null; range: Range | null } {
  const [at, setAt] = useState<number | null>(null);
  const [range, setRange] = useState<Range | null>(null);
  const [loaded, setLoaded] = useState<{ at: number; map: MapData; since: number } | null>(null);
  const [, setTick] = useState(0);
  useEffect(() => {
    let dead = false;
    const pull = () => fetch("/app/api/chat-map/history").then((r) => (r.ok ? r.json() : null)).then((j: Range | null) => { if (!dead && j?.from) setRange(j); })
      .catch((e) => console.error("[chatmap] history not loaded:", e));
    void pull();
    const t = setInterval(pull, RANGE_MS);
    return () => { dead = true; clearInterval(t); };
  }, []);
  useEffect(() => {
    if (at === null) { setLoaded(null); return; }
    let dead = false;
    const t = setTimeout(() => fetch(`/app/api/chat-map/history?at=${Math.round(at)}`).then(async (r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); const map = (await r.json()) as MapData; if (!dead) setLoaded({ at, map, since: Date.now() }); })
      .catch((e) => console.error("[chatmap] history not loaded:", e)), FETCH_MS);
    return () => { dead = true; clearTimeout(t); };
  }, [at]);
  useEffect(() => {
    if (!loaded) return;
    const t = setInterval(() => setTick((n) => n + 1), TICK_MS);
    return () => clearInterval(t);
  }, [loaded]);
  return { at, setAt, range, past: at !== null && loaded ? replayed(loaded.map, loaded.at, Date.now() - loaded.since) : null };
}

const clockOf = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function TimeBar({ range, at, now, onAt }: { range: Range; at: number | null; now: number; onAt: (at: number | null) => void }) {
  return (
    <div className="cm-time">
      <span>{clockOf(at === null ? range.to : now)}</span>
      <input type="range" aria-label="Time" min={range.from} max={range.to} step={1000} value={at ?? range.to}
        onChange={(e) => { const v = Number(e.target.value); onAt(v >= range.to - 1000 ? null : v); }} />
      <button type="button" className={at === null ? "on" : ""} onClick={() => onAt(null)}>Live</button>
    </div>
  );
}
