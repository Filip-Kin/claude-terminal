// What the chat map showed over the last hours, for its time slider: which objects there were and their
// status every SHOT_MS, and every event. In memory only, bounded in time and size.
import type { MapData, MapEvent, MapLink, MapObject, MapStatus } from "./app/map-model.ts";

export const SHOT_MS = 30_000, KEEP_MS = 6 * 60 * 60_000, MAX_BYTES = 20 * 1048576;
const EVENTS_BEFORE_MS = 5 * 60_000, EVENTS_AFTER_MS = 10 * 60_000; // round a moment: what a replay at 20x plays
const STATUS: (MapStatus | undefined)[] = [undefined, "busy", "waiting", "ready", "idle", "off"];

type Meta = Pick<MapObject, "id" | "kind" | "label" | "sub" | "icon" | "group" | "dim" | "open">;
type Shot = { t: number; who: Uint32Array; status: Uint8Array; weight: Uint8Array };

export class MapHistory {
  private metas: Meta[] = [];
  private index = new Map<string, number>();
  private links = new Map<string, MapLink>();
  private events = new Map<string, MapEvent>();
  private shots: Shot[] = [];
  private metaBytes = 0;
  private shotBytes = 0;
  private dropped = 0; // shots let go since the objects were last tidied

  record(map: MapData): void {
    for (const e of map.events) this.events.set(`${e.ts} ${e.from} ${e.to} ${e.kind}`, e);
    for (const l of map.links) this.links.set(`${l.from} ${l.to} ${l.kind}`, l);
    const last = this.shots.at(-1);
    if (last && map.now - last.t < SHOT_MS) return;
    const n = map.objects.length, shot: Shot = { t: map.now, who: new Uint32Array(n), status: new Uint8Array(n), weight: new Uint8Array(n) };
    map.objects.forEach((o, i) => {
      const meta: Meta = { id: o.id, kind: o.kind, label: o.label, ...(o.sub ? { sub: o.sub } : {}), ...(o.icon ? { icon: o.icon } : {}), ...(o.group ? { group: o.group } : {}), ...(o.dim ? { dim: true } : {}), ...(o.open ? { open: o.open } : {}) };
      let at = this.index.get(o.id);
      if (at === undefined) { at = this.metas.length; this.index.set(o.id, at); this.metaBytes += JSON.stringify(meta).length * 2; }
      this.metas[at] = meta; // its newest name
      shot.who[i] = at;
      shot.status[i] = Math.max(0, STATUS.indexOf(o.status));
      shot.weight[i] = Math.round(o.weight * 100);
    });
    this.shots.push(shot);
    this.shotBytes += n * 6;
    this.prune(map.now);
  }

  private prune(now: number): void {
    while (this.shots.length > 1 && (now - this.shots[0].t > KEEP_MS || this.bytes() > MAX_BYTES)) { this.shotBytes -= this.shots.shift()!.who.length * 6; this.dropped++; }
    const from = this.shots[0]?.t ?? now;
    for (const [key, e] of this.events) if (e.ts < from - EVENTS_BEFORE_MS) this.events.delete(key);
    // objects gone from every shot: looked for now and then, rebuilt once they outnumber those still in one
    if (this.dropped < 120) return;
    this.dropped = 0;
    const held = new Set<number>();
    for (const s of this.shots) for (const i of s.who) held.add(i);
    if (this.metas.length <= 2 * held.size + 500) return;
    const moved = new Map<number, number>(), metas = [...held].map((old, i) => { moved.set(old, i); return this.metas[old]; });
    for (const s of this.shots) s.who = s.who.map((i) => moved.get(i)!);
    this.metas = metas;
    this.index = new Map(metas.map((m, i) => [m.id, i]));
    this.metaBytes = JSON.stringify(metas).length * 2;
    for (const [key, l] of this.links) if (!this.index.has(l.from) || !this.index.has(l.to)) this.links.delete(key);
  }

  // Roughly what it holds; an event or a link is counted as 200 bytes.
  bytes(): number {
    return this.metaBytes + this.shotBytes + 200 * (this.events.size + this.links.size);
  }
  range(): { from: number; to: number } | null {
    return this.shots.length ? { from: this.shots[0].t, to: this.shots[this.shots.length - 1].t } : null;
  }
  // The map as it was at `t` (the newest shot at or before it), with the events around it.
  at(t: number): MapData | null {
    const shot = this.shots.findLast((s) => s.t <= t) ?? this.shots[0];
    if (!shot) return null;
    const objects = [...shot.who].map((i, n): MapObject => {
      const status = STATUS[shot.status[n]];
      return { ...this.metas[i], ...(status ? { status } : {}), weight: shot.weight[n] / 100 };
    });
    const there = new Set(objects.map((o) => o.id)), both = (x: { from: string; to: string }) => there.has(x.from) && there.has(x.to);
    return { objects, links: [...this.links.values()].filter(both), events: [...this.events.values()].filter((e) => e.ts > t - EVENTS_BEFORE_MS && e.ts <= t + EVENTS_AFTER_MS && both(e)).sort((a, b) => a.ts - b.ts), now: t };
  }
}

// Records while somebody uses the map: from the first poll until KEEP_MS after the last.
export function recorder(take: () => Promise<MapData>, clock: () => number = Date.now) {
  const history = new MapHistory();
  let timer: ReturnType<typeof setInterval> | null = null, asked = 0;
  const seen = (map: MapData) => {
    history.record(map);
    asked = clock();
    if (timer) return;
    timer = setInterval(() => {
      if (clock() - asked > KEEP_MS) { clearInterval(timer!); timer = null; return; }
      void take().then((m) => history.record(m)).catch((e) => console.error("[map-history] not recorded:", e));
    }, SHOT_MS);
    timer.unref?.();
  };
  return { seen, history };
}
