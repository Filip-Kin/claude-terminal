// Map widget cards (cards.ts): live widgets chats pin to the mind map (grouped under the chat's
// project circle). Cards can be updated by background jobs without a chat turn and outlive their
// chat for up to 30 days. State: claude-app-cards.json (one file per user).
// Card ids are CSPRNG UUIDs (unguessable), so owner-gated update/dismiss routes need no chat id.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { userInfo } from "os";
import { dirname, join } from "path";

export type CardKind = "progress" | "number" | "status" | "series";
export type CardTone = "ok" | "warn" | "bad" | "info";
export type CardImportance = 1 | 2 | 3;
export interface CardPoint { t: number; v: number; lo?: number; hi?: number }
export interface CompactSeries { t0: number; dt?: number; t: number[]; v: number[] }

export interface Card {
  id: string;
  chat: string;
  chatTitle: string;
  project: string;
  kind: CardKind;
  title: string;
  text?: string;
  value?: number;
  max?: number;
  unit?: string;
  eta?: number;
  tone?: CardTone;
  importance: CardImportance;
  points?: CardPoint[];
  at: number;
  until: number;
}

export type MapCard = Omit<Card, "points"> & { p?: CompactSeries };
export type StoredCard = Omit<Card, "chatTitle">;

export interface PinCardInput {
  id?: string;
  project?: string;
  kind?: string;
  title?: string;
  text?: string | null;
  value?: number | null;
  max?: number | null;
  unit?: string | null;
  eta?: number | string | null;
  eta_minutes?: number | null;
  tone?: string | null;
  importance?: number;
  minutes?: number;
}

export interface UpdateCardInput {
  id: string;
  value?: number | null;
  max?: number | null;
  text?: string | null;
  eta?: number | string | null;
  eta_minutes?: number | null;
  tone?: string | null;
  minutes?: number;
}

export interface CardCliConfig {
  bin: string;
  url: string;
  owner: string;
}

export const MAX_PER_CHAT = 3;
export const MAX_TOTAL_CARDS = 40;
export const MAX_HIGH_IMPORTANCE_PER_CHAT = 1;
export const DEFAULT_IMPORTANCE: CardImportance = 2;
export const DEFAULT_MINUTES = 720;
export const MAX_MINUTES = 43200; // 30 days
export const POINTS_MAX = 300;
export const MAP_POINTS_MAX = 120;
export const DEFAULT_PROJECT = "project:home";
export const MIN_ETA_MS = Date.UTC(2026, 0, 1);

const EXPIRED_KEEP_MS = 30 * 24 * 3_600_000;
const EXPIRED_KEEP_MAX = 200;
const DEFAULT_CLI_URL = "http://127.0.0.1:7682/app/api/cards/update";
const TITLE_MAX = 200;
const TEXT_MAX = 500;
const UNIT_MAX = 24;

const KINDS = new Set<string>(["progress", "number", "status", "series"]);
const TONES = new Set<string>(["ok", "warn", "bad", "info"]);

// #region validation and parsing helpers
const isKind = (v: unknown): v is CardKind => typeof v === "string" && KINDS.has(v);
const isTone = (v: unknown): v is CardTone => typeof v === "string" && TONES.has(v);
const isImportance = (v: unknown): v is CardImportance => v === 1 || v === 2 || v === 3;
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const isPoint = (v: unknown): v is CardPoint => {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (
    isFiniteNum(p.t) &&
    isFiniteNum(p.v) &&
    (p.lo === undefined || isFiniteNum(p.lo)) &&
    (p.hi === undefined || isFiniteNum(p.hi))
  );
};

function isStoredCard(v: unknown): v is StoredCard {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.id === "string" && c.id.length > 0 &&
    typeof c.chat === "string" && c.chat.length > 0 &&
    typeof c.project === "string" && c.project.length > 0 &&
    isKind(c.kind) &&
    typeof c.title === "string" && c.title.length > 0 &&
    isImportance(c.importance) &&
    isFiniteNum(c.at) &&
    isFiniteNum(c.until) &&
    (c.value === undefined || isFiniteNum(c.value)) &&
    (c.max === undefined || isFiniteNum(c.max)) &&
    (c.eta === undefined || isFiniteNum(c.eta)) &&
    (c.tone === undefined || isTone(c.tone)) &&
    (c.points === undefined || (Array.isArray(c.points) && c.points.every(isPoint)))
  );
}

function normalizeProject(raw: string | undefined): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return DEFAULT_PROJECT;
  return s.startsWith("project:") ? s : `project:${s}`;
}

export function compareCards(a: Pick<StoredCard, "importance" | "at" | "id">, b: Pick<StoredCard, "importance" | "at" | "id">): number {
  return b.importance - a.importance || b.at - a.at || a.id.localeCompare(b.id);
}

// Parse ETA from epoch ms, epoch seconds (< 1e11), +MINUTES, or local HH:MM (today or tomorrow).
export function parseEta(raw: unknown, now = Date.now()): { eta: number } | { error: string } {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return { error: "Invalid eta" };
    const ms = raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
    return ms < MIN_ETA_MS ? { error: "ETA must be in 2026 or later" } : { eta: ms };
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return { error: "Invalid eta" };
    if (/^\+(?:\d+\.?\d*|\.\d+)$/.test(s)) {
      const mins = Number(s.slice(1));
      if (!Number.isFinite(mins) || mins < 0) return { error: "Invalid eta" };
      const ms = Math.round(now + mins * 60_000);
      return ms < MIN_ETA_MS ? { error: "ETA must be in 2026 or later" } : { eta: ms };
    }
    const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (hm) {
      const h = Number(hm[1]), min = Number(hm[2]);
      if (h > 23 || min > 59) return { error: "Invalid eta time" };
      const d = new Date(now);
      d.setHours(h, min, 0, 0);
      if (d.getTime() <= now) d.setDate(d.getDate() + 1);
      const ms = d.getTime();
      return ms < MIN_ETA_MS ? { error: "ETA must be in 2026 or later" } : { eta: ms };
    }
    if (/^(?:\d+\.?\d*|\.\d+)$/.test(s)) {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0) return { error: "Invalid eta" };
      const ms = n < 1e11 ? Math.round(n * 1000) : Math.round(n);
      return ms < MIN_ETA_MS ? { error: "ETA must be in 2026 or later" } : { eta: ms };
    }
  }
  return { error: "Invalid eta" };
}

function resolveEtaFields(
  etaArg: number | string | null | undefined,
  etaMinArg: number | null | undefined,
  now: number,
): { kind: "keep" } | { kind: "clear" } | { kind: "set"; eta: number } | { error: string } {
  const hasEta = etaArg !== undefined && etaArg !== null;
  const hasMin = etaMinArg !== undefined && etaMinArg !== null;
  if (hasEta && hasMin) return { error: "Pass eta or eta_minutes, not both" };
  if (hasEta) {
    const r = parseEta(etaArg, now);
    return "error" in r ? r : { kind: "set", eta: r.eta };
  }
  if (hasMin) {
    if (!isFiniteNum(etaMinArg) || etaMinArg < 0) return { error: "Invalid eta_minutes" };
    const ms = Math.round(now + etaMinArg * 60_000);
    return ms < MIN_ETA_MS ? { error: "ETA must be in 2026 or later" } : { kind: "set", eta: ms };
  }
  if (etaArg === null || etaMinArg === null) return { kind: "clear" };
  return { kind: "keep" };
}
// #endregion

// #region multi-resolution series storage (<= 300 points spanning the card's whole life)
export interface SeriesMeta {
  bucketMs: number;
  counts: number[];
}

const cleanNum = (n: number): number => Math.round(n * 1e6) / 1e6;

export function initSeriesMeta(points: readonly CardPoint[] | undefined): SeriesMeta {
  if (!points || points.length === 0) return { bucketMs: 0, counts: [] };
  const span = points.length >= 2 ? points[points.length - 1].t - points[0].t : 0;
  const est = points.length >= POINTS_MAX / 2 && span > 0 ? Math.floor(span / points.length) : 0;
  return { bucketMs: est >= 1000 ? est : 0, counts: points.map(() => 1) };
}

function makeBucketPoint(t: number, avg: number, lo: number, hi: number): CardPoint {
  const v = cleanNum(avg), loC = cleanNum(lo), hiC = cleanNum(hi);
  return loC < hiC ? { t, v, lo: loC, hi: hiC } : { t, v };
}

// Appends a sample to a series while keeping <= POINTS_MAX points spanning the entire history.
// When full, halves resolution by doubling bucket width and merging into weighted-mean/min/max buckets.
export function appendSeriesPoint(points: readonly CardPoint[], t: number, v: number, meta: SeriesMeta): CardPoint[] {
  const out = [...points];
  if (meta.counts.length !== out.length) meta.counts = out.map(() => 1);

  if (meta.bucketMs > 0 && out.length > 0) {
    const lastIdx = out.length - 1;
    const last = out[lastIdx];
    if (t >= last.t && t < last.t + meta.bucketMs) {
      const n = meta.counts[lastIdx] || 1;
      const lo = Math.min(last.lo ?? last.v, v);
      const hi = Math.max(last.hi ?? last.v, v);
      out[lastIdx] = makeBucketPoint(last.t, (last.v * n + v) / (n + 1), lo, hi);
      meta.counts[lastIdx] = n + 1;
      return out;
    }
  }

  out.push({ t, v: cleanNum(v) });
  meta.counts.push(1);
  if (out.length <= POINTS_MAX) return out;

  const t0 = out[0].t;
  const span = Math.max(0, out[out.length - 1].t - t0);
  const nextBucketMs = Math.max(meta.bucketMs * 2, Math.ceil(span / (POINTS_MAX / 2)), 1000);
  let merged: CardPoint[] = [];
  let newCounts: number[] = [];
  let curKey = -1;
  let sumV = 0, sumN = 0, curT = 0, curLo = Infinity, curHi = -Infinity;

  const flush = () => {
    if (sumN <= 0) return;
    merged.push(makeBucketPoint(curT, sumV / sumN, curLo, curHi));
    newCounts.push(sumN);
  };

  for (let i = 0; i < out.length; i++) {
    const p = out[i], c = meta.counts[i] || 1;
    const key = Math.max(0, Math.floor((p.t - t0) / nextBucketMs));
    if (key !== curKey) {
      flush();
      curKey = key;
      curT = p.t;
      sumV = p.v * c;
      sumN = c;
      curLo = p.lo ?? p.v;
      curHi = p.hi ?? p.v;
    } else {
      sumV += p.v * c;
      sumN += c;
      curLo = Math.min(curLo, p.lo ?? p.v);
      curHi = Math.max(curHi, p.hi ?? p.v);
    }
  }
  flush();

  // Safety fallback for non-monotonic timestamps: halve adjacent pairs until <= POINTS_MAX
  while (merged.length > POINTS_MAX) {
    const nextM: CardPoint[] = [];
    const nextC: number[] = [];
    for (let i = 0; i < merged.length; i += 2) {
      const a = merged[i], ca = newCounts[i] || 1;
      const b = merged[i + 1];
      if (!b) { nextM.push(a); nextC.push(ca); break; }
      const cb = newCounts[i + 1] || 1;
      const n = ca + cb;
      nextM.push(makeBucketPoint(a.t, (a.v * ca + b.v * cb) / n, Math.min(a.lo ?? a.v, b.lo ?? b.v), Math.max(a.hi ?? a.v, b.hi ?? b.v)));
      nextC.push(n);
    }
    merged = nextM;
    newCounts = nextC;
  }

  meta.bucketMs = nextBucketMs;
  meta.counts = newCounts;
  return merged;
}

export function roundSig(n: number, digits = 3): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  return Number(n.toPrecision(digits));
}

// Compact wire representation for chat-map: <= MAP_POINTS_MAX points, 3 significant digits,
// seconds offsets from t0 (with optional dt when spacing is uniform).
export function compactSeries(points: readonly CardPoint[] | undefined, cap = MAP_POINTS_MAX): CompactSeries | undefined {
  if (!points || points.length === 0) return undefined;
  let sampled: { t: number; v: number }[];
  if (points.length <= cap) {
    sampled = points.map((p) => ({ t: p.t, v: p.v }));
  } else {
    sampled = [];
    const binSize = points.length / cap;
    for (let i = 0; i < cap; i++) {
      const start = Math.floor(i * binSize);
      const end = i === cap - 1 ? points.length : Math.max(start + 1, Math.floor((i + 1) * binSize));
      let sum = 0;
      for (let j = start; j < end; j++) sum += points[j].v;
      sampled.push({ t: points[start].t, v: sum / (end - start) });
    }
  }
  const t0 = Math.round(sampled[0].t);
  const t = sampled.map((p) => Math.round((p.t - t0) / 1000));
  const v = sampled.map((p) => roundSig(p.v, 3));
  let dt: number | undefined;
  if (t.length >= 2) {
    const step = t[1] - t[0];
    if (step > 0 && t.every((val, idx) => idx === 0 || val - t[idx - 1] === step)) dt = step;
  }
  return dt !== undefined ? { t0, dt, t, v } : { t0, t, v };
}

export function toMapCard(card: Card): MapCard {
  const { points, ...rest } = card;
  const p = compactSeries(points);
  return p ? { ...rest, p } : rest;
}
// #endregion

// #region file-backed store (atomic write, cached per file path)
interface Store {
  cards: StoredCard[];
  expired: Record<string, number>;
  seriesMeta: Map<string, SeriesMeta>;
}

const stores = new Map<string, Store>();
const loggedCorrupt = new Map<string, string>();
const loggedInvalid = new Set<string>();

function fileSig(file: string): string {
  try {
    const st = statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code ?? "err";
  }
}

function load(file: string): Store {
  const had = stores.get(file);
  if (had) return had;
  const cards: StoredCard[] = [];
  const expired: Record<string, number> = {};
  const seriesMeta = new Map<string, SeriesMeta>();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { cards?: unknown; expired?: unknown };
    loggedCorrupt.delete(file);
    if (Array.isArray(raw.cards)) {
      for (let i = 0; i < raw.cards.length; i++) {
        const item = raw.cards[i];
        if (isStoredCard(item)) {
          cards.push(item);
          if (item.kind === "series") seriesMeta.set(item.id, initSeriesMeta(item.points));
        } else {
          const itemId = item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string" && (item as { id: string }).id
            ? (item as { id: string }).id
            : `index:${i}`;
          const logKey = `${file}\0${itemId}`;
          if (!loggedInvalid.has(logKey)) {
            loggedInvalid.add(logKey);
            console.error(`[cards] dropped invalid stored card ${itemId}`);
          }
        }
      }
    }
    if (raw.expired && typeof raw.expired === "object" && !Array.isArray(raw.expired)) {
      for (const [k, v] of Object.entries(raw.expired)) {
        if (isFiniteNum(v)) expired[k] = v;
      }
    }
  } catch (e) {
    // A file that cannot be read is not written over. Log once per file mtime.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      const sig = fileSig(file);
      if (loggedCorrupt.get(file) !== sig) {
        loggedCorrupt.set(file, sig);
        console.error("[cards] read failed:", (e as Error).message);
      }
      throw e;
    }
  }
  const s: Store = { cards, expired, seriesMeta };
  stores.set(file, s);
  return s;
}

function trimExpired(expired: Record<string, number>, now: number): Record<string, number> {
  const entries = Object.entries(expired)
    .filter(([, at]) => now - at <= EXPIRED_KEEP_MS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, EXPIRED_KEEP_MAX);
  return Object.fromEntries(entries);
}

function save(file: string, cards: StoredCard[], expired: Record<string, number>): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify({ cards, expired }), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  } catch (e) {
    console.error("[cards] write failed:", (e as Error).message);
    throw e;
  }
}

function pruneExpired(file: string, s: Store, now: number): boolean {
  const kept: StoredCard[] = [];
  let dropped = false;
  const nextExpired: Record<string, number> = { ...s.expired };
  for (const c of s.cards) {
    if (c.until > now) kept.push(c);
    else {
      dropped = true;
      nextExpired[c.id] = now;
      s.seriesMeta.delete(c.id);
    }
  }
  if (!dropped) return false;
  const trimmed = trimExpired(nextExpired, now);
  save(file, kept, trimmed);
  s.cards = kept;
  s.expired = trimmed;
  return true;
}

function missingError(s: Store, id: string): { error: string; status: 404 } {
  return Object.hasOwn(s.expired, id) ? { error: "Card expired", status: 404 } : { error: "Card not found", status: 404 };
}

export function pinCard(file: string, chat: string, input: PinCardInput, now = Date.now()): { card: StoredCard } | { error: string } {
  if (!chat) return { error: "Chat id required" };
  if (input.text !== undefined && input.text !== null && typeof input.text !== "string") return { error: "Invalid text" };
  if (input.value !== undefined && input.value !== null && !isFiniteNum(input.value)) return { error: "Invalid value" };
  if (input.max !== undefined && input.max !== null && !isFiniteNum(input.max)) return { error: "Invalid max" };
  if (input.unit !== undefined && input.unit !== null && typeof input.unit !== "string") return { error: "Invalid unit" };
  if (input.tone !== undefined && input.tone !== null && !isTone(input.tone)) return { error: "Invalid tone" };
  if (input.importance !== undefined && !isImportance(input.importance)) return { error: "Invalid importance" };
  let minutesArg: number | undefined;
  if (input.minutes !== undefined) {
    if (!isFiniteNum(input.minutes) || input.minutes <= 0) return { error: "Invalid minutes" };
    minutesArg = Math.min(MAX_MINUTES, input.minutes);
  }
  const etaParsed = resolveEtaFields(input.eta, input.eta_minutes, now);
  if ("error" in etaParsed) return { error: etaParsed.error };

  const s = load(file);
  pruneExpired(file, s, now);

  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  if (rawId) {
    const idx = s.cards.findIndex((c) => c.id === rawId);
    if (idx === -1) return { error: missingError(s, rawId).error };
    const cur = s.cards[idx];
    if (cur.chat !== chat) return { error: "Card belongs to another chat" };
    if (input.kind !== undefined && input.kind !== cur.kind) return { error: "Kind is fixed" };

    let title = cur.title;
    if (input.title !== undefined) {
      const t = typeof input.title === "string" ? input.title.trim().slice(0, TITLE_MAX) : "";
      if (!t) return { error: "Title required" };
      title = t;
    }

    const importance: CardImportance = input.importance !== undefined ? input.importance as CardImportance : cur.importance;
    if (importance === 3) {
      const otherHigh = s.cards.find((c) => c.chat === chat && c.id !== cur.id && c.importance === 3);
      if (otherHigh) return { error: `Importance 3 limit: ${MAX_HIGH_IMPORTANCE_PER_CHAT} per chat (${otherHigh.id})` };
    }

    let nextText = cur.text;
    if (input.text === null) nextText = undefined;
    else if (typeof input.text === "string") {
      const t = input.text.trim().slice(0, TEXT_MAX);
      nextText = t || undefined;
    }

    let nextValue = cur.value;
    if (input.value === null) nextValue = undefined;
    else if (typeof input.value === "number") nextValue = input.value;

    let nextMax = cur.max;
    if (input.max === null) nextMax = undefined;
    else if (typeof input.max === "number") nextMax = input.max;

    let nextUnit = cur.unit;
    if (input.unit === null) nextUnit = undefined;
    else if (typeof input.unit === "string") {
      const u = input.unit.trim().slice(0, UNIT_MAX);
      nextUnit = u || undefined;
    }

    let nextEta = cur.eta;
    if (etaParsed.kind === "clear") nextEta = undefined;
    else if (etaParsed.kind === "set") nextEta = etaParsed.eta;

    let nextTone = cur.tone;
    if (input.tone === null) nextTone = undefined;
    else if (typeof input.tone === "string") nextTone = input.tone as CardTone;

    const project = cur.project !== DEFAULT_PROJECT || !input.project ? cur.project : normalizeProject(input.project);
    const until = minutesArg !== undefined ? now + minutesArg * 60_000 : cur.until;

    let nextPoints = cur.points;
    let nextMeta: SeriesMeta | undefined;
    if (cur.kind === "series") {
      const baseMeta = s.seriesMeta.get(cur.id) ?? initSeriesMeta(cur.points);
      nextMeta = { bucketMs: baseMeta.bucketMs, counts: [...baseMeta.counts] };
      nextPoints = typeof input.value === "number"
        ? appendSeriesPoint(cur.points ?? [], now, input.value, nextMeta)
        : [...(cur.points ?? [])];
    }

    const updated: StoredCard = {
      id: cur.id,
      chat,
      project,
      kind: cur.kind,
      title,
      ...(nextText !== undefined ? { text: nextText } : {}),
      ...(nextValue !== undefined ? { value: nextValue } : {}),
      ...(nextMax !== undefined ? { max: nextMax } : {}),
      ...(nextUnit !== undefined ? { unit: nextUnit } : {}),
      ...(nextEta !== undefined ? { eta: nextEta } : {}),
      ...(nextTone !== undefined ? { tone: nextTone } : {}),
      importance,
      ...(nextPoints !== undefined ? { points: nextPoints } : {}),
      at: now,
      until,
    };
    const nextCards = s.cards.map((c, i) => (i === idx ? updated : c));
    save(file, nextCards, s.expired);
    s.cards = nextCards;
    if (nextMeta) s.seriesMeta.set(cur.id, nextMeta);
    return { card: updated };
  }

  // Create new card
  if (!isKind(input.kind)) return { error: "Invalid card kind" };
  const title = typeof input.title === "string" ? input.title.trim().slice(0, TITLE_MAX) : "";
  if (!title) return { error: "Title required" };

  if (s.cards.length >= MAX_TOTAL_CARDS) {
    return { error: `Card limit: ${MAX_TOTAL_CARDS}` };
  }
  const mine = s.cards.filter((c) => c.chat === chat);
  if (mine.length >= MAX_PER_CHAT) {
    return { error: `Card limit: ${MAX_PER_CHAT} per chat (${mine.map((c) => c.id).join(", ")})` };
  }
  const importance: CardImportance = input.importance !== undefined ? input.importance as CardImportance : DEFAULT_IMPORTANCE;
  if (importance === 3) {
    const otherHigh = mine.find((c) => c.importance === 3);
    if (otherHigh) return { error: `Importance 3 limit: ${MAX_HIGH_IMPORTANCE_PER_CHAT} per chat (${otherHigh.id})` };
  }

  const text = typeof input.text === "string" ? input.text.trim().slice(0, TEXT_MAX) || undefined : undefined;
  const value = typeof input.value === "number" ? input.value : undefined;
  const max = typeof input.max === "number" ? input.max : undefined;
  const unit = typeof input.unit === "string" ? input.unit.trim().slice(0, UNIT_MAX) || undefined : undefined;
  const eta = etaParsed.kind === "set" ? etaParsed.eta : undefined;
  const tone = typeof input.tone === "string" ? input.tone as CardTone : undefined;
  const minutes = minutesArg ?? DEFAULT_MINUTES;

  const id = crypto.randomUUID();
  const points: CardPoint[] | undefined = input.kind === "series"
    ? (value !== undefined ? [{ t: now, v: cleanNum(value) }] : [])
    : undefined;
  const created: StoredCard = {
    id,
    chat,
    project: normalizeProject(input.project),
    kind: input.kind,
    title,
    ...(text !== undefined ? { text } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(eta !== undefined ? { eta } : {}),
    ...(tone !== undefined ? { tone } : {}),
    importance,
    ...(points !== undefined ? { points } : {}),
    at: now,
    until: now + minutes * 60_000,
  };
  const nextCards = [...s.cards, created];
  save(file, nextCards, s.expired);
  s.cards = nextCards;
  if (created.kind === "series") s.seriesMeta.set(id, initSeriesMeta(points));
  return { card: created };
}

export function updateCard(file: string, input: UpdateCardInput, now = Date.now()): { card: StoredCard } | { error: string; status: 400 | 404 } {
  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  if (!rawId) return { error: "Card id required", status: 400 };
  if (input.value !== undefined && input.value !== null && !isFiniteNum(input.value)) return { error: "Invalid value", status: 400 };
  if (input.max !== undefined && input.max !== null && !isFiniteNum(input.max)) return { error: "Invalid max", status: 400 };
  if (input.text !== undefined && input.text !== null && typeof input.text !== "string") return { error: "Invalid text", status: 400 };
  if (input.tone !== undefined && input.tone !== null && !isTone(input.tone)) return { error: "Invalid tone", status: 400 };
  let minutesArg: number | undefined;
  if (input.minutes !== undefined) {
    if (!isFiniteNum(input.minutes) || input.minutes <= 0) return { error: "Invalid minutes", status: 400 };
    minutesArg = Math.min(MAX_MINUTES, input.minutes);
  }
  const etaParsed = resolveEtaFields(input.eta, input.eta_minutes, now);
  if ("error" in etaParsed) return { error: etaParsed.error, status: 400 };

  const s = load(file);
  pruneExpired(file, s, now);
  const idx = s.cards.findIndex((c) => c.id === rawId);
  if (idx === -1) return missingError(s, rawId);
  const cur = s.cards[idx];

  let nextValue = cur.value;
  if (input.value === null) nextValue = undefined;
  else if (typeof input.value === "number") nextValue = input.value;

  let nextMax = cur.max;
  if (input.max === null) nextMax = undefined;
  else if (typeof input.max === "number") nextMax = input.max;

  let nextText = cur.text;
  if (input.text === null) nextText = undefined;
  else if (typeof input.text === "string") {
    const t = input.text.trim().slice(0, TEXT_MAX);
    nextText = t || undefined;
  }

  let nextEta = cur.eta;
  if (etaParsed.kind === "clear") nextEta = undefined;
  else if (etaParsed.kind === "set") nextEta = etaParsed.eta;

  let nextTone = cur.tone;
  if (input.tone === null) nextTone = undefined;
  else if (typeof input.tone === "string") nextTone = input.tone as CardTone;

  const until = minutesArg !== undefined ? now + minutesArg * 60_000 : cur.until;

  let nextPoints = cur.points;
  let nextMeta: SeriesMeta | undefined;
  if (cur.kind === "series") {
    const baseMeta = s.seriesMeta.get(cur.id) ?? initSeriesMeta(cur.points);
    nextMeta = { bucketMs: baseMeta.bucketMs, counts: [...baseMeta.counts] };
    nextPoints = typeof input.value === "number"
      ? appendSeriesPoint(cur.points ?? [], now, input.value, nextMeta)
      : [...(cur.points ?? [])];
  }

  const updated: StoredCard = {
    id: cur.id,
    chat: cur.chat,
    project: cur.project,
    kind: cur.kind,
    title: cur.title,
    ...(nextText !== undefined ? { text: nextText } : {}),
    ...(nextValue !== undefined ? { value: nextValue } : {}),
    ...(nextMax !== undefined ? { max: nextMax } : {}),
    ...(cur.unit !== undefined ? { unit: cur.unit } : {}),
    ...(nextEta !== undefined ? { eta: nextEta } : {}),
    ...(nextTone !== undefined ? { tone: nextTone } : {}),
    importance: cur.importance,
    ...(nextPoints !== undefined ? { points: nextPoints } : {}),
    at: now,
    until,
  };
  const nextCards = s.cards.map((c, i) => (i === idx ? updated : c));
  save(file, nextCards, s.expired);
  s.cards = nextCards;
  if (nextMeta) s.seriesMeta.set(cur.id, nextMeta);
  return { card: updated };
}

export function unpinCard(file: string, chat: string, id: string, now = Date.now()): { ok: true } | { error: string } {
  const rawId = typeof id === "string" ? id.trim() : "";
  if (!rawId) return { error: "Card id required" };
  const s = load(file);
  pruneExpired(file, s, now);
  const idx = s.cards.findIndex((c) => c.id === rawId);
  if (idx === -1) return { error: missingError(s, rawId).error };
  if (s.cards[idx].chat !== chat) return { error: "Card belongs to another chat" };
  const nextCards = s.cards.filter((_, i) => i !== idx);
  save(file, nextCards, s.expired);
  s.cards = nextCards;
  s.seriesMeta.delete(rawId);
  return { ok: true };
}

export function dismissCard(file: string, id: string, now = Date.now()): { ok: true } | { error: string; status: 400 | 404 } {
  const rawId = typeof id === "string" ? id.trim() : "";
  if (!rawId) return { error: "Card id required", status: 400 };
  const s = load(file);
  pruneExpired(file, s, now);
  const idx = s.cards.findIndex((c) => c.id === rawId);
  if (idx === -1) return missingError(s, rawId);
  const nextCards = s.cards.filter((_, i) => i !== idx);
  save(file, nextCards, s.expired);
  s.cards = nextCards;
  s.seriesMeta.delete(rawId);
  return { ok: true };
}

export function listCards(file: string, now = Date.now()): StoredCard[] {
  const s = load(file);
  pruneExpired(file, s, now);
  return [...s.cards].sort(compareCards);
}

// Non-throwing read for chat-map: corrupt file is logged once per mtime by load(), then returns [].
export function readCardsForMap(file: string, now = Date.now()): StoredCard[] {
  try { return listCards(file, now); }
  catch { return []; }
}

export function cardsRenamed(file: string, fromChat: string, toChat: string): void {
  if (!fromChat || !toChat || fromChat === toChat) return;
  const s = load(file);
  let changed = false;
  const nextCards = s.cards.map((c) => {
    if (c.chat !== fromChat) return c;
    changed = true;
    return { ...c, chat: toChat };
  });
  if (changed) {
    save(file, nextCards, s.expired);
    s.cards = nextCards;
  }
}

export function resetCardsCache(file?: string): void {
  if (file) { stores.delete(file); loggedCorrupt.delete(file); }
  else { stores.clear(); loggedCorrupt.clear(); loggedInvalid.clear(); }
}
// #endregion

// #region process-wide card host (set by server.ts and appRoutes)
function defaultCliBin(): string {
  const inRepo = join(import.meta.dir, "bin", "ct-card");
  if (existsSync(inRepo)) return inRepo;
  return "/usr/local/bin/ct-card";
}

function defaultOsUser(): string {
  try { return userInfo().username; } catch { return ""; }
}

let cardHost: { file: string; projectOf?: (chat: string) => Promise<string>; cli?: CardCliConfig } | null = null;

export const initCards = (file: string, projectOf?: (chat: string) => Promise<string>, cli?: Partial<CardCliConfig>): void => {
  const prev = cardHost?.file === file ? cardHost : null;
  const mergedCli: CardCliConfig = {
    bin: cli?.bin ?? prev?.cli?.bin ?? defaultCliBin(),
    url: cli?.url ?? prev?.cli?.url ?? DEFAULT_CLI_URL,
    owner: cli?.owner ?? prev?.cli?.owner ?? process.env.GUEST_USER ?? defaultOsUser(),
  };
  cardHost = { file, projectOf: projectOf ?? prev?.projectOf, cli: mergedCli };
};

export const appCardsFile = (): string | null => cardHost?.file ?? null;

export async function resolveCardProject(chat: string): Promise<string> {
  if (!cardHost?.projectOf) return DEFAULT_PROJECT;
  try { return normalizeProject(await cardHost.projectOf(chat)); }
  catch (e) { console.error("[cards] project resolve failed:", chat, e); return DEFAULT_PROJECT; }
}

export function cardUpdateCommand(id: string): string {
  const cli = cardHost?.cli ?? { bin: defaultCliBin(), url: DEFAULT_CLI_URL, owner: process.env.GUEST_USER ?? defaultOsUser() };
  const envParts: string[] = [];
  if (cli.url && cli.url !== DEFAULT_CLI_URL) envParts.push(`CT_CARD_URL=${cli.url}`);
  const osUser = defaultOsUser();
  if (cli.owner && cli.owner !== osUser) envParts.push(`CT_OWNER=${cli.owner}`);
  const prefix = envParts.length ? `${envParts.join(" ")} ` : "";
  return `${prefix}${cli.bin} ${id} --value N`;
}
// #endregion
