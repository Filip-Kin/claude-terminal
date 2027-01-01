// Dashboard cards (cards.ts): glanceable cards chats pin to the user's 3-column grid, plus live
// pending ask_user questions. Slots are assigned once (first-fit) and never move on their own.
// State: claude-app-cards.json (one file per user, beside read marks and map places).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";

export type PinnedCardKind = "progress" | "status" | "number" | "text";
export type CardKind = PinnedCardKind | "question";
export type CardTone = "ok" | "warn" | "bad" | "info";
export type CardSize = "1x1" | "2x1" | "3x1" | "3x2";
export type CardSlot = { x: 0 | 1 | 2; y: number };

export interface Card {
  id: string;
  chat: string;
  chatTitle: string;
  kind: CardKind;
  title: string;
  text?: string;
  value?: number;
  max?: number;
  unit?: string;
  tone?: CardTone;
  size: CardSize;
  slot: CardSlot;
  at: number;
  until: number;
  askId?: string;
  options?: string[];
}

export type StoredCard = Omit<Card, "chatTitle" | "askId" | "options"> & { kind: PinnedCardKind };
export type CardEntry = Omit<Card, "chatTitle">;
export type QuestionInput = { askId: string; chat: string; title: string; options: string[] };

export interface PinCardInput {
  id?: string;
  kind: string;
  title: string;
  text?: string;
  value?: number;
  max?: number;
  unit?: string;
  tone?: string;
  size?: string;
  minutes?: number;
}

export const GRID_WIDTH = 3;
export const MAX_PER_CHAT = 3;
export const DEFAULT_MINUTES = 720;
export const MAX_MINUTES = 10080;

const TITLE_MAX = 200;
const TEXT_MAX = 500;
const UNIT_MAX = 24;

const PINNED_KINDS = new Set<string>(["progress", "status", "number", "text"]);
const TONES = new Set<string>(["ok", "warn", "bad", "info"]);
const SIZES = new Set<string>(["1x1", "2x1", "3x1", "3x2"]);

// #region slot grid (3 units wide, endless downward; pure functions)
export const SIZE_DIMS: Record<CardSize, { w: 1 | 2 | 3; h: 1 | 2 }> = {
  "1x1": { w: 1, h: 1 },
  "2x1": { w: 2, h: 1 },
  "3x1": { w: 3, h: 1 },
  "3x2": { w: 3, h: 2 },
};

export interface PlacedRect {
  slot: CardSlot;
  size: CardSize;
}

export function rectsOverlap(a: PlacedRect, b: PlacedRect): boolean {
  const da = SIZE_DIMS[a.size], db = SIZE_DIMS[b.size];
  return (
    a.slot.x < b.slot.x + db.w &&
    b.slot.x < a.slot.x + da.w &&
    a.slot.y < b.slot.y + db.h &&
    b.slot.y < a.slot.y + da.h
  );
}

export function fitsAt(slot: CardSlot, size: CardSize, occupied: readonly PlacedRect[]): boolean {
  const { w } = SIZE_DIMS[size];
  if (!Number.isInteger(slot.x) || !Number.isInteger(slot.y) || slot.x < 0 || slot.y < 0 || slot.x + w > GRID_WIDTH) return false;
  const candidate: PlacedRect = { slot, size };
  return !occupied.some((o) => rectsOverlap(candidate, o));
}

export function findFreeSlot(size: CardSize, occupied: readonly PlacedRect[]): CardSlot {
  const { w } = SIZE_DIMS[size];
  const maxY = occupied.reduce((m, o) => Math.max(m, o.slot.y + SIZE_DIMS[o.size].h), 0);
  for (let y = 0; y <= maxY; y++) {
    for (let x = 0; x <= GRID_WIDTH - w; x++) {
      const slot: CardSlot = { x: x as 0 | 1 | 2, y };
      if (fitsAt(slot, size, occupied)) return slot;
    }
  }
  return { x: 0, y: maxY };
}

export function compareSlots(a: { slot: CardSlot }, b: { slot: CardSlot }): number {
  return a.slot.y - b.slot.y || a.slot.x - b.slot.x;
}
// #endregion

// #region validation helpers
const isPinnedKind = (v: unknown): v is PinnedCardKind => typeof v === "string" && PINNED_KINDS.has(v);
const isTone = (v: unknown): v is CardTone => typeof v === "string" && TONES.has(v);
const isSize = (v: unknown): v is CardSize => typeof v === "string" && SIZES.has(v);
const isSlot = (v: unknown): v is CardSlot => {
  if (!v || typeof v !== "object") return false;
  const s = v as { x?: unknown; y?: unknown };
  return (s.x === 0 || s.x === 1 || s.x === 2) && typeof s.y === "number" && Number.isInteger(s.y) && s.y >= 0;
};

function isStoredCard(v: unknown): v is StoredCard {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.id === "string" && c.id.length > 0 &&
    typeof c.chat === "string" && c.chat.length > 0 &&
    isPinnedKind(c.kind) &&
    typeof c.title === "string" && c.title.length > 0 &&
    isSize(c.size) &&
    isSlot(c.slot) &&
    typeof c.at === "number" && Number.isFinite(c.at) &&
    typeof c.until === "number" && Number.isFinite(c.until)
  );
}
// #endregion

// #region file-backed store (atomic write, cached per file path)
interface Store {
  v: number;
  pinned: StoredCard[];
  questions: Map<string, CardEntry>;
}

const stores = new Map<string, Store>();

function load(file: string): Store {
  const had = stores.get(file);
  if (had) return had;
  let v = 0;
  let pinned: StoredCard[] = [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; cards?: unknown };
    if (typeof raw.v === "number" && Number.isFinite(raw.v)) v = raw.v;
    if (Array.isArray(raw.cards)) pinned = raw.cards.filter(isStoredCard);
  } catch (e) {
    // A file that cannot be read is not written over.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[cards] read failed:", (e as Error).message);
      throw e;
    }
  }
  const s: Store = { v, pinned, questions: new Map() };
  stores.set(file, s);
  return s;
}

function save(file: string, v: number, pinned: StoredCard[]): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify({ v, cards: pinned }), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  } catch (e) {
    console.error("[cards] write failed:", (e as Error).message);
    throw e;
  }
}

function occupiedRects(s: Store, excludePinnedId?: string): PlacedRect[] {
  const out: PlacedRect[] = [];
  for (const c of s.pinned) if (c.id !== excludePinnedId) out.push(c);
  for (const q of s.questions.values()) out.push(q);
  return out;
}

function pruneExpired(file: string, s: Store, now: number): boolean {
  const kept = s.pinned.filter((c) => c.until > now);
  if (kept.length === s.pinned.length) return false;
  const nextV = s.v + 1;
  save(file, nextV, kept);
  s.pinned = kept;
  s.v = nextV;
  return true;
}

function questionEntry(q: QuestionInput, slot: CardSlot, now: number): CardEntry {
  return {
    id: `ask:${q.askId}`,
    chat: q.chat,
    kind: "question",
    title: q.title,
    size: "3x1",
    slot,
    at: now,
    until: now + MAX_MINUTES * 60_000,
    askId: q.askId,
    options: [...q.options],
  };
}

export function pinCard(file: string, chat: string, input: PinCardInput, now = Date.now()): { card: StoredCard; v: number } | { error: string } {
  if (!chat) return { error: "Chat id required" };
  if (input.kind === "question") return { error: "Questions cannot be pinned" };
  if (!isPinnedKind(input.kind)) return { error: "Invalid card kind" };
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
  let tone: CardTone | undefined;
  if (input.tone !== undefined) {
    if (!isTone(input.tone)) return { error: "Invalid tone" };
    tone = input.tone;
  }
  let sizeArg: CardSize | undefined;
  if (input.size !== undefined) {
    if (!isSize(input.size)) return { error: "Invalid size" };
    sizeArg = input.size;
  }
  let minutes = DEFAULT_MINUTES;
  if (input.minutes !== undefined) {
    if (typeof input.minutes !== "number" || !Number.isFinite(input.minutes) || input.minutes <= 0) return { error: "Invalid minutes" };
    minutes = Math.min(MAX_MINUTES, input.minutes);
  }

  const s = load(file);
  pruneExpired(file, s, now);

  const fields = {
    kind: input.kind,
    title,
    ...(text !== undefined ? { text } : {}),
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.max !== undefined ? { max: input.max } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(tone !== undefined ? { tone } : {}),
  };

  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  if (rawId) {
    const idx = s.pinned.findIndex((c) => c.id === rawId);
    if (idx === -1) return { error: "Card not found" };
    const cur = s.pinned[idx];
    if (cur.chat !== chat) return { error: "Card belongs to another chat" };
    const nextSize: CardSize = sizeArg ?? cur.size;
    const others = occupiedRects(s, cur.id);
    const nextSlot = nextSize === cur.size ? cur.slot : (fitsAt(cur.slot, nextSize, others) ? cur.slot : findFreeSlot(nextSize, others));
    const updated: StoredCard = { id: cur.id, chat, ...fields, size: nextSize, slot: nextSlot, at: now, until: now + minutes * 60_000 };
    const nextPinned = s.pinned.map((c, i) => (i === idx ? updated : c));
    const nextV = s.v + 1;
    save(file, nextV, nextPinned);
    s.pinned = nextPinned;
    s.v = nextV;
    return { card: updated, v: s.v };
  }

  const mine = s.pinned.filter((c) => c.chat === chat);
  if (mine.length >= MAX_PER_CHAT) {
    return { error: `Card limit: ${MAX_PER_CHAT} per chat (${mine.map((c) => c.id).join(", ")})` };
  }
  const size: CardSize = sizeArg ?? "1x1";
  const slot = findFreeSlot(size, occupiedRects(s));
  const created: StoredCard = { id: crypto.randomUUID(), chat, ...fields, size, slot, at: now, until: now + minutes * 60_000 };
  const nextPinned = [...s.pinned, created];
  const nextV = s.v + 1;
  save(file, nextV, nextPinned);
  s.pinned = nextPinned;
  s.v = nextV;
  return { card: created, v: s.v };
}

export function unpinCard(file: string, chat: string, id: string, now = Date.now()): { ok: true; v: number } | { error: string } {
  const rawId = typeof id === "string" ? id.trim() : "";
  if (!rawId) return { error: "Card id required" };
  const s = load(file);
  pruneExpired(file, s, now);
  const idx = s.pinned.findIndex((c) => c.id === rawId);
  if (idx === -1) return { error: "Card not found" };
  if (s.pinned[idx].chat !== chat) return { error: "Card belongs to another chat" };
  const nextPinned = s.pinned.filter((_, i) => i !== idx);
  const nextV = s.v + 1;
  save(file, nextV, nextPinned);
  s.pinned = nextPinned;
  s.v = nextV;
  return { ok: true, v: s.v };
}

export function dismissCard(file: string, id: string, now = Date.now()): { ok: true; v: number } | { error: string; status: 400 | 404 } {
  const rawId = typeof id === "string" ? id.trim() : "";
  if (!rawId) return { error: "Card id required", status: 400 };
  const s = load(file);
  pruneExpired(file, s, now);
  for (const q of s.questions.values()) {
    if (q.id === rawId || q.askId === rawId) return { error: "Question cannot be dismissed", status: 400 };
  }
  const idx = s.pinned.findIndex((c) => c.id === rawId);
  if (idx === -1) return { error: "Card not found", status: 404 };
  const nextPinned = s.pinned.filter((_, i) => i !== idx);
  const nextV = s.v + 1;
  save(file, nextV, nextPinned);
  s.pinned = nextPinned;
  s.v = nextV;
  return { ok: true, v: s.v };
}

export function addCardQuestion(file: string, q: QuestionInput, now = Date.now()): CardEntry {
  const s = load(file);
  pruneExpired(file, s, now);
  const existing = s.questions.get(q.askId);
  if (existing) return existing;
  const slot = findFreeSlot("3x1", occupiedRects(s));
  const entry = questionEntry(q, slot, now);
  s.questions.set(q.askId, entry);
  s.v++;
  return entry;
}

export function removeCardQuestion(file: string, askId: string): boolean {
  const s = stores.get(file);
  if (!s) return false;
  if (!s.questions.delete(askId)) return false;
  s.v++;
  return true;
}

export function removeChatCardQuestions(file: string, chat: string): boolean {
  const s = stores.get(file);
  if (!s) return false;
  let removed = false;
  for (const [askId, q] of s.questions) {
    if (q.chat === chat) { s.questions.delete(askId); removed = true; }
  }
  if (removed) s.v++;
  return removed;
}

export function syncCardQuestions(file: string, live: readonly QuestionInput[], now = Date.now()): { v: number; changed: boolean } {
  const s = load(file);
  let changed = pruneExpired(file, s, now);
  const liveIds = new Set(live.map((q) => q.askId));
  let qChanged = false;
  for (const askId of [...s.questions.keys()]) {
    if (!liveIds.has(askId)) { s.questions.delete(askId); qChanged = true; }
  }
  for (const q of live) {
    const existing = s.questions.get(q.askId);
    if (!existing) {
      const slot = findFreeSlot("3x1", occupiedRects(s));
      s.questions.set(q.askId, questionEntry(q, slot, now));
      qChanged = true;
    } else if (existing.chat !== q.chat) {
      s.questions.set(q.askId, { ...existing, chat: q.chat });
      qChanged = true;
    }
  }
  if (qChanged) { s.v++; changed = true; }
  return { v: s.v, changed };
}

export function listCards(file: string, liveQuestions: readonly QuestionInput[] = [], now = Date.now()): { cards: CardEntry[]; v: number } {
  syncCardQuestions(file, liveQuestions, now);
  const s = load(file);
  const cards: CardEntry[] = [...s.pinned, ...s.questions.values()].sort(compareSlots);
  return { cards, v: s.v };
}

export function cardsRenamed(file: string, fromChat: string, toChat: string): void {
  if (!fromChat || !toChat || fromChat === toChat) return;
  const s = load(file);
  let pinnedChanged = false;
  const nextPinned = s.pinned.map((c) => {
    if (c.chat !== fromChat) return c;
    pinnedChanged = true;
    return { ...c, chat: toChat };
  });
  let qChanged = false;
  for (const [askId, q] of s.questions) {
    if (q.chat === fromChat) { s.questions.set(askId, { ...q, chat: toChat }); qChanged = true; }
  }
  if (pinnedChanged) {
    const nextV = s.v + 1;
    save(file, nextV, nextPinned);
    s.pinned = nextPinned;
    s.v = nextV;
  } else if (qChanged) {
    s.v++;
  }
}

export function touchCardsForChat(file: string, chat: string): void {
  const s = stores.get(file);
  if (!s) return;
  if (s.pinned.some((c) => c.chat === chat) || [...s.questions.values()].some((q) => q.chat === chat)) s.v++;
}

export function resetCardsCache(file?: string): void {
  if (file) stores.delete(file);
  else stores.clear();
}
// #endregion

// #region process-wide default cards file (set by server.ts and appRoutes)
let currentFile: string | null = null;
export const initCards = (file: string): void => { currentFile = file; };
export const appCardsFile = (): string | null => currentFile;
export const dropCards = (): void => { currentFile = null; };
// #endregion
