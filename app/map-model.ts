// The chat map's one data model, shared by the server (app-server.ts) and the page: objects, the links that
// hold them together and the events that travel between them. A new kind of thing on the map is a new
// `kind` from the server and an entry in app/map-kinds.ts; nothing else.
import type { Card } from "./map-card";
export type { Card };
export type MapStatus = "busy" | "waiting" | "ready" | "idle" | "off" | "held" | "free"; // held, free: a device
// One row of a stack's window: something not shown on its own. `open`: as on an object.
export type MapItem = { id: string; label: string; sub?: string; at?: number; open?: { chat: string; artifact?: string; spawned?: string } }; // a long list may come with its first few only
export type MapObject = {
  card?: Card;         // kind "card": what a chat pinned (map-card.ts)
  id: string; kind: string; label: string; sub?: string;
  icon?: string;           // over the kind's own glyph (map-icons.tsx)
  image?: string;          // custom monochrome icon image URL (e.g. a project's own icon)
  color?: string;          // custom project color (palette name or hue 0-359)
  group?: string;          // the hub object this one belongs to; a hub has none
  status?: MapStatus;
  load?: number;           // 0..1
  until?: number;          // a held device: when the hold ends, ms
  waiting?: number;        // a device: how many are queued for it
  dim?: boolean;           // over and done: drawn faint
  weight: number;          // 0..1: how much it matters now; drives size and glow, never position
  at?: number;             // last activity, ms
  direct?: boolean;        // a person writes to it: its result is "ready" until it is read
  inner?: boolean;         // a subagent running inside its parent chat: drawn as a chat, smaller; nothing is written to it
  open?: { chat: string; artifact?: string; spawned?: string }; // artifact: one the chat wrote, by its key. spawned: a subagent's transcript in it
  items?: MapItem[];      // a stack: what it holds, newest first
  detail?: { lines?: string[]; ops?: string[]; rows?: { label: string; value: string }[] };
};
export type MapLink = { from: string; to: string; kind: string };
export type MapEvent = { ts: number; from: string; to: string; kind: string };
export type MapData = { objects: MapObject[]; links: MapLink[]; events: MapEvent[]; now: number };

// The names in a stack object's window: the newest STACK_LINES, newest at the bottom, under a count of the others.
export const STACK_LINES = 8;
export function stackLines(newestFirst: readonly string[]): string[] {
  const more = newestFirst.length - STACK_LINES;
  return [...(more > 0 ? [`+${more}`] : []), ...newestFirst.slice(0, STACK_LINES).reverse()];
}

// #region weight — tune here
export const WEIGHTS = {
  floor: 0.1,       // an idle object
  direct: 0.45,     // a person writes to it; fades while it is idle
  halfLifeH: 8,     // hours until that share is half
  busy: 0.3,
  event: 0.04, eventMax: 0.3,    // per message on its wires in the last hour
  member: 0.03, memberMax: 0.6,  // per member of a hub
  ready: 0.95,      // a finished result nobody read
  waiting: 1,       // needs an answer
};
export type WeightIn = { status?: MapStatus; direct?: boolean; idleMs?: number; events?: number; members?: number };
export function weightOf(o: WeightIn): number {
  if (o.status === "waiting") return WEIGHTS.waiting;
  if (o.status === "ready") return WEIGHTS.ready;
  const fade = o.status === "busy" ? 1 : Math.pow(0.5, Math.max(0, o.idleMs ?? 0) / (WEIGHTS.halfLifeH * 3_600_000));
  const sum = WEIGHTS.floor + (o.direct ? WEIGHTS.direct * fade : 0) + (o.status === "busy" ? WEIGHTS.busy : 0)
    + Math.min(WEIGHTS.eventMax, (o.events ?? 0) * WEIGHTS.event) + Math.min(WEIGHTS.memberMax, (o.members ?? 0) * WEIGHTS.member);
  return Math.round(Math.min(1, sum) * 1000) / 1000;
}
// #endregion
