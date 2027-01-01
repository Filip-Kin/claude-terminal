// Dashboard cards (cards.ts): live widget cards chats pin to the user's mind map (grouped under
// the chat's project circle). Cards can be updated by background jobs without a chat turn and can
// outlive their chat for up to 30 days. State: claude-app-cards.json (one file per user).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";

export type CardKind = "progress" | "number" | "status" | "series";
export type CardTone = "ok" | "warn" | "bad" | "info";
export type CardImportance = 1 | 2 | 3;
export interface CardPoint { t: number; v: number }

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

export type StoredCard = Omit<Card, "chatTitle">;

export interface PinCardInput {
  id?: string;
  project?: string;
  kind: string;
  title: string;
  text?: string;
  value?: number;
  max?: number;
  unit?: string;
  eta?: number;
  tone?: string;
  importance?: number;
  minutes?: number;
}

export interface UpdateCardInput {
  id: string;
  value?: number;
  max?: number;
  text?: string | null;
  eta?: number | null;
  tone?: string | null;
}

export const MAX_PER_CHAT = 3;
export const MAX_HIGH_IMPORTANCE_PER_CHAT = 1;
export const DEFAULT_IMPORTANCE: CardImportance = 2;
export const DEFAULT_MINUTES = 720;
export const MAX_MINUTES = 43200; // 30 days
export const POINTS_MAX = 300;
export const DEFAULT_PROJECT = "project:home";

const TITLE_MAX = 200;
const TEXT_MAX = 500;
const UNIT_MAX = 24;

const KINDS = new Set<string>(["progress", "number", "status", "series"]);
const TONES = new Set<string>(["ok", "warn", "bad", "info"]);

// #region validation helpers
const isKind = (v: unknown): v is CardKind => typeof v === "string" && KINDS.has(v);
const isTone = (v: unknown): v is CardTone => typeof v === "string" && TONES.has(v);
const isImportance = (v: unknown): v is CardImportance => v === 1 || v === 2 || v === 3;
const isPoint = (v: unknown): v is CardPoint => {
  if (!v || typeof v !== "object") return false;
  const p = v as { t?: unknown; v?: unknown };
  return typeof p.t === "number" && Number.isFinite(p.t) && typeof p.v === "number" && Number.isFinite(p.v);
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
    typeof c.at === "number" && Number.isFinite(c.at) &&
    typeof c.until === "number" && Number.isFinite(c.until) &&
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

function appendPoint(prev: readonly CardPoint[] | undefined, t: number, v: number): CardPoint[] {
  const next = [...(prev ?? []), { t, v }];
  return next.length > POINTS_MAX ? next.slice(next.length - POINTS_MAX) : next;
}
// #endregion

// #region file-backed store (atomic write, cached per file path)
interface Store {
  v: number;
  cards: StoredCard[];
}

const stores = new Map<string, Store>();

function load(file: string): Store {
  const had = stores.get(file);
  if (had) return had;
  let v = 0;
  let cards: StoredCard[] = [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; cards?: unknown };
    if (typeof raw.v === "number" && Number.isFinite(raw.v)) v = raw.v;
    if (Array.isArray(raw.cards)) cards = raw.cards.filter(isStoredCard);
  } catch (e) {
    // A file that cannot be read is not written over.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[cards] read failed:", (e as Error).message);
      throw e;
    }
  }
  const s: Store = { v, cards };
  stores.set(file, s);
  return s;
}

function save(file: string, v: number, cards: StoredCard[]): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify({ v, cards }), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  } catch (e) {
    console.error("[cards] write failed:", (e as Error).message);
    throw e;
  }
}

function pruneExpired(file: string, s: Store, now: number): boolean {
  const kept = s.cards.filter((c) => c.until > now);
  if (kept.length === s.cards.length) return false;
  const nextV = s.v + 1;
  save(file, nextV, kept);
  s.cards = kept;
  s.v = nextV;
  return true;
}

export function pinCard(file: string, chat: string, input: PinCardInput, now = Date.now()): { card: StoredCard; v: number } | { error: string } {
  if (!chat) return { error: "Chat id required" };
  if (!isKind(input.kind)) return { error: "Invalid card kind" };
  const title = typeof input.title === "string" ? input.title.trim().slice(0, TITLE_MAX) : "";
  if (!title) return { error: "Title required" };
  let text: string | undefined;
  if (input.text !== undefined) {
    if (typeof input.text !== "string") return { error: "Invalid text" };
    const t = input.text.trim().slice(0, TEXT_MAX);
    if (t) text = t;
  }
  if (input.value !== undefined && (typeof input.value !== "number" || !Number.isFinite(input.value))) return { error: "Invalid value" };
  if (input.max !== undefined && (typeof input.max !== "number" || !Number.isFinite(input.max))) return { error: "Invalid max" };
  let unit: string | undefined;
  if (input.unit !== undefined) {
    if (typeof input.unit !== "string") return { error: "Invalid unit" };
    const u = input.unit.trim().slice(0, UNIT_MAX);
    if (u) unit = u;
  }
  if (input.eta !== undefined && (typeof input.eta !== "number" || !Number.isFinite(input.eta) || input.eta <= 0)) return { error: "Invalid eta" };
  let tone: CardTone | undefined;
  if (input.tone !== undefined) {
    if (!isTone(input.tone)) return { error: "Invalid tone" };
    tone = input.tone;
  }
  let importanceArg: CardImportance | undefined;
  if (input.importance !== undefined) {
    if (!isImportance(input.importance)) return { error: "Invalid importance" };
    importanceArg = input.importance;
  }
  let minutesArg: number | undefined;
  if (input.minutes !== undefined) {
    if (typeof input.minutes !== "number" || !Number.isFinite(input.minutes) || input.minutes <= 0) return { error: "Invalid minutes" };
    minutesArg = Math.min(MAX_MINUTES, input.minutes);
  }

  const s = load(file);
  pruneExpired(file, s, now);

  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  if (rawId) {
    const idx = s.cards.findIndex((c) => c.id === rawId);
    if (idx === -1) return { error: "Card not found" };
    const cur = s.cards[idx];
    if (cur.chat !== chat) return { error: "Card belongs to another chat" };
    const importance: CardImportance = importanceArg ?? cur.importance;
    if (importance === 3) {
      const otherHigh = s.cards.find((c) => c.chat === chat && c.id !== cur.id && c.importance === 3);
      if (otherHigh) return { error: `Importance 3 limit: ${MAX_HIGH_IMPORTANCE_PER_CHAT} per chat (${otherHigh.id})` };
    }
    const project = cur.project !== DEFAULT_PROJECT || !input.project ? cur.project : normalizeProject(input.project);
    const until = minutesArg !== undefined ? now + minutesArg * 60_000 : cur.until;
    let points: CardPoint[] | undefined;
    if (input.kind === "series") {
      const base = cur.kind === "series" ? cur.points ?? [] : [];
      points = input.value !== undefined ? appendPoint(base, now, input.value) : [...base];
    }
    const updated: StoredCard = {
      id: cur.id,
      chat,
      project,
      kind: input.kind,
      title,
      ...(text !== undefined ? { text } : {}),
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.max !== undefined ? { max: input.max } : {}),
      ...(unit !== undefined ? { unit } : {}),
      ...(input.eta !== undefined ? { eta: Math.round(input.eta) } : {}),
      ...(tone !== undefined ? { tone } : {}),
      importance,
      ...(points !== undefined ? { points } : {}),
      at: now,
      until,
    };
    const nextCards = s.cards.map((c, i) => (i === idx ? updated : c));
    const nextV = s.v + 1;
    save(file, nextV, nextCards);
    s.cards = nextCards;
    s.v = nextV;
    return { card: updated, v: s.v };
  }

  const mine = s.cards.filter((c) => c.chat === chat);
  if (mine.length >= MAX_PER_CHAT) {
    return { error: `Card limit: ${MAX_PER_CHAT} per chat (${mine.map((c) => c.id).join(", ")})` };
  }
  const importance: CardImportance = importanceArg ?? DEFAULT_IMPORTANCE;
  if (importance === 3) {
    const otherHigh = mine.find((c) => c.importance === 3);
    if (otherHigh) return { error: `Importance 3 limit: ${MAX_HIGH_IMPORTANCE_PER_CHAT} per chat (${otherHigh.id})` };
  }
  const minutes = minutesArg ?? DEFAULT_MINUTES;
  const points: CardPoint[] | undefined = input.kind === "series"
    ? (input.value !== undefined ? [{ t: now, v: input.value }] : [])
    : undefined;
  const created: StoredCard = {
    id: crypto.randomUUID(),
    chat,
    project: normalizeProject(input.project),
    kind: input.kind,
    title,
    ...(text !== undefined ? { text } : {}),
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.max !== undefined ? { max: input.max } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(input.eta !== undefined ? { eta: Math.round(input.eta) } : {}),
    ...(tone !== undefined ? { tone } : {}),
    importance,
    ...(points !== undefined ? { points } : {}),
    at: now,
    until: now + minutes * 60_000,
  };
  const nextCards = [...s.cards, created];
  const nextV = s.v + 1;
  save(file, nextV, nextCards);
  s.cards = nextCards;
  s.v = nextV;
  return { card: created, v: s.v };
}

export function updateCard(file: string, input: UpdateCardInput, now = Date.now()): { card: StoredCard; v: number } | { error: string; status: 400 | 404 } {
  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  if (!rawId) return { error: "Card id required", status: 400 };
  if (input.value !== undefined && (typeof input.value !== "number" || !Number.isFinite(input.value))) return { error: "Invalid value", status: 400 };
  if (input.max !== undefined && (typeof input.max !== "number" || !Number.isFinite(input.max))) return { error: "Invalid max", status: 400 };
  if (input.text !== undefined && input.text !== null && typeof input.text !== "string") return { error: "Invalid text", status: 400 };
  if (input.eta !== undefined && input.eta !== null && (typeof input.eta !== "number" || !Number.isFinite(input.eta) || input.eta <= 0)) return { error: "Invalid eta", status: 400 };
  if (input.tone !== undefined && input.tone !== null && !isTone(input.tone)) return { error: "Invalid tone", status: 400 };

  const s = load(file);
  pruneExpired(file, s, now);
  const idx = s.cards.findIndex((c) => c.id === rawId);
  if (idx === -1) return { error: "Card not found", status: 404 };
  const cur = s.cards[idx];

  const nextValue = input.value !== undefined ? input.value : cur.value;
  const nextMax = input.max !== undefined ? input.max : cur.max;
  let nextText = cur.text;
  if (input.text === null) nextText = undefined;
  else if (typeof input.text === "string") {
    const t = input.text.trim().slice(0, TEXT_MAX);
    nextText = t || undefined;
  }
  let nextEta = cur.eta;
  if (input.eta === null) nextEta = undefined;
  else if (typeof input.eta === "number") nextEta = Math.round(input.eta);
  let nextTone = cur.tone;
  if (input.tone === null) nextTone = undefined;
  else if (typeof input.tone === "string") nextTone = input.tone as CardTone;

  let nextPoints = cur.points;
  if (cur.kind === "series") {
    nextPoints = input.value !== undefined ? appendPoint(cur.points, now, input.value) : [...(cur.points ?? [])];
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
    until: cur.until,
  };
  const nextCards = s.cards.map((c, i) => (i === idx ? updated : c));
  const nextV = s.v + 1;
  save(file, nextV, nextCards);
  s.cards = nextCards;
  s.v = nextV;
  return { card: updated, v: s.v };
}

export function unpinCard(file: string, chat: string, id: string, now = Date.now()): { ok: true; v: number } | { error: string } {
  const rawId = typeof id === "string" ? id.trim() : "";
  if (!rawId) return { error: "Card id required" };
  const s = load(file);
  pruneExpired(file, s, now);
  const idx = s.cards.findIndex((c) => c.id === rawId);
  if (idx === -1) return { error: "Card not found" };
  if (s.cards[idx].chat !== chat) return { error: "Card belongs to another chat" };
  const nextCards = s.cards.filter((_, i) => i !== idx);
  const nextV = s.v + 1;
  save(file, nextV, nextCards);
  s.cards = nextCards;
  s.v = nextV;
  return { ok: true, v: s.v };
}

export function dismissCard(file: string, id: string, now = Date.now()): { ok: true; v: number } | { error: string; status: 400 | 404 } {
  const rawId = typeof id === "string" ? id.trim() : "";
  if (!rawId) return { error: "Card id required", status: 400 };
  const s = load(file);
  pruneExpired(file, s, now);
  const idx = s.cards.findIndex((c) => c.id === rawId);
  if (idx === -1) return { error: "Card not found", status: 404 };
  const nextCards = s.cards.filter((_, i) => i !== idx);
  const nextV = s.v + 1;
  save(file, nextV, nextCards);
  s.cards = nextCards;
  s.v = nextV;
  return { ok: true, v: s.v };
}

export function listCards(file: string, now = Date.now()): { cards: StoredCard[]; v: number } {
  const s = load(file);
  pruneExpired(file, s, now);
  return { cards: [...s.cards].sort(compareCards), v: s.v };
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
    const nextV = s.v + 1;
    save(file, nextV, nextCards);
    s.cards = nextCards;
    s.v = nextV;
  }
}

export function touchCardsForChat(file: string, chat: string): void {
  const s = stores.get(file);
  if (!s) return;
  if (s.cards.some((c) => c.chat === chat)) s.v++;
}

export function resetCardsCache(file?: string): void {
  if (file) stores.delete(file);
  else stores.clear();
}
// #endregion

// #region process-wide card host (set by server.ts and appRoutes)
let cardHost: { file: string; projectOf?: (chat: string) => Promise<string> } | null = null;
export const initCards = (file: string, projectOf?: (chat: string) => Promise<string>): void => {
  cardHost = { file, projectOf: projectOf ?? (cardHost?.file === file ? cardHost.projectOf : undefined) };
};
export const appCardsFile = (): string | null => cardHost?.file ?? null;
export async function resolveCardProject(chat: string): Promise<string> {
  if (!cardHost?.projectOf) return DEFAULT_PROJECT;
  try { return normalizeProject(await cardHost.projectOf(chat)); }
  catch (e) { console.error("[cards] project resolve failed:", chat, e); return DEFAULT_PROJECT; }
}
export const dropCards = (): void => { cardHost = null; };
// #endregion
