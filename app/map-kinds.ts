// The one place that knows the kinds of the chat map: how each is drawn, as a node and fully open, what a tap
// on it does, and how each kind of link holds. Layout, zoom, pulses, attention and dimming read this.
import type { Layer } from "./map-layers";
import { CARD_SLOT } from "./map-card";

export type Shape = "node" | "window";
// One anatomy for every object: a round node (glyph, name, kind label, rings), or a window with its lines.
// w, h: the place the layout keeps for it. disc: the node's width. grow: the share of its size it is drawn
// at, from weight 0 to 1.
export type Look = { shape: Shape; w: number; h: number; disc: number; grow: [number, number]; gap?: number; always?: boolean; circle?: boolean }; // circle: a ring that what it holds appears in // gap: room kept around it. always: a window also while idle
export type Kind = {
  node?: Look; full?: Look;            // zoomed out and fully open; a node alone stays one, a full alone comes later
  satellite?: boolean;                 // surroundings: comes out of its project after the chats do
  tap: "open" | "view" | "info" | "zoom"; // view: the artifact viewer
  icon: string;                        // map-icons.tsx; an object's own `icon` wins
  bySub?: Record<string, string>;      // the glyph by the object's `sub`, where that names its type
  layer?: Layer;                       // map-layers.ts: the toggle that hides it; none: always drawn
  rows?: boolean;                      // a hub: its detail.rows under its name
  of?: string;                         // a stack: the kind of what it holds
  title?: string;                      // the small label under the name where `sub` is none
  compose?: (id: string) => string;    // a new chat can be started in it: the circle it goes to
};
export const CARD_W = 220, CARD_H = 160, HUB_W = 190, HUB_H = 150;
// A machine is its dials (map-gauge.ts): the room they take among what runs on it, and the world radius of the
// two main ones.
export const MACHINE_BOX = 370, DIAL_R = 150;
export const AGENT_W = 170, AGENT_H = 116, LEAF_W = 130, LEAF_H = 92;

// A window is only for what matters now (chatmap-layout.ts lookAt): else the object stays a node.
const hub: Look = { shape: "node", w: HUB_W, h: HUB_H, disc: 84, grow: [0.85, 1] };
const leaf: Look = { shape: "node", w: LEAF_W, h: LEAF_H, disc: 44, grow: [0.7, 1] };
// A stack is a smaller circle in its project. How big goes by how many it holds (`stackLook`).
const stack: Look = { shape: "node", circle: true, w: 300, h: 300, disc: 44, grow: [1, 1], gap: 30 };
export const STACK_MOST = 96, STACK_STEP = 58; // members drawn at most, and how far apart they stand
export const stackRadius = (n: number): number => Math.round(Math.max(130, STACK_STEP * 0.62 * Math.sqrt(Math.min(n, STACK_MOST) + 0.7) + 60));
// A stack's ring at this zoom (`ke`): a small mark until it is gone into, then all of it.
export const STACK_MARK = 56;
export const stackDrawn = (full: number, ke: number): number => { const t = Math.min(1, Math.max(0, (ke - 0.1) / 0.2)); return STACK_MARK + (full - STACK_MARK) * t * t * (3 - 2 * t); };
// How much wider than their places the `n` that show stand, to fill a ring of radius `r`.
export const stackSpread = (r: number, n: number): number => (n > 1 ? Math.min(2.6, Math.max(0.3, (r - 38) / (STACK_STEP * 0.62 * Math.sqrt(n - 0.7)))) : 1);
// Where member `i` of a stack stands, from its centre: a sunflower, the first in the middle.
export const stackPlace = (i: number): { x: number; y: number } => {
  const r = STACK_STEP * 0.62 * Math.sqrt(i + 0.3), t = i * 2.399963;
  return { x: Math.cos(t) * r, y: Math.sin(t) * r };
};
export const KINDS: Record<string, Kind> = {
  project: { node: hub, full: hub, tap: "zoom", icon: "project", compose: (id) => id.slice(id.indexOf(":") + 1) },
  // a window holds text: it grows little, else a quiet chat could not be read
  chat: { layer: "agents", node: { shape: "node", w: AGENT_W, h: AGENT_H, disc: 72, grow: [0.6, 1] }, full: { shape: "window", w: CARD_W, h: CARD_H, disc: 0, grow: [0.85, 1], gap: 40 }, tap: "open", icon: "chat", title: "Chat" },
  "past-chat": { satellite: true, layer: "agents", full: leaf, tap: "open", icon: "past-chat", title: "Past chat" },
  artifact: { satellite: true, layer: "files", full: { ...leaf, disc: 36 }, tap: "view", icon: "artifact",
    bySub: { Page: "artifact-html", Component: "artifact-html", Script: "artifact-html", Image: "artifact-image", Diagram: "artifact-chart", Document: "artifact-file" }, title: "Artifact" },
  branch: { satellite: true, layer: "files", node: { ...leaf, disc: 40 }, full: { ...leaf, disc: 40 }, tap: "info", icon: "branch", bySub: { Worktree: "worktree" } },
  // the branches not shown on their own: a count, and their names once there is room
  "branch-stack": { of: "branch", satellite: true, layer: "files", node: { ...leaf, disc: 40 }, full: stack, tap: "zoom", icon: "stack" },
  "past-stack": { of: "past-chat", satellite: true, layer: "agents", full: stack, tap: "zoom", icon: "stack" },
  machine: { layer: "machines", node: hub, full: hub, tap: "zoom", icon: "generic", rows: true },
  network: { layer: "machines", node: hub, full: hub, tap: "zoom", icon: "network" },
  container: { satellite: true, layer: "machines", full: { ...leaf, disc: 36 }, tap: "info", icon: "container", title: "Container" },
  "container-stack": { of: "container", satellite: true, layer: "machines", full: stack, tap: "zoom", icon: "stack" },
  process: { satellite: true, layer: "machines", full: { ...leaf, disc: 32 }, tap: "info", icon: "process", title: "Process" },
  "process-stack": { satellite: true, layer: "machines", full: { ...leaf, disc: 32 }, tap: "info", icon: "stack", title: "Processes" },
  "note-stack": { of: "note", satellite: true, layer: "files", full: stack, tap: "zoom", icon: "stack" },
  device: { layer: "machines", node: { ...leaf, disc: 52 }, full: { ...leaf, disc: 52 }, tap: "info", icon: "pixel", title: "Device" },
  note: { satellite: true, layer: "files", full: leaf, tap: "info", icon: "note", title: "Note" },
  // pinned by a chat: in no layer, drawn by map-pinned.tsx at a size of its own; a tap on it is one on its chat
  card: { full: { shape: "node", ...CARD_SLOT, disc: 0, grow: [1, 1], gap: 14 }, tap: "open", icon: "note" },
};
const OTHER: Kind = { node: leaf, full: leaf, tap: "info", icon: "generic" }; // a kind this page does not know yet
export const kindOf = (kind: string): Kind => KINDS[kind] ?? OTHER;

// A project's colour, the same on every screen: its glow, its wires and the rings in it.
export const TINTS = 7;
export function tintOf(hub: string): number {
  let h = 0;
  for (let i = 0; i < hub.length; i++) h = (Math.imul(h, 31) + hub.charCodeAt(i)) >>> 0;
  return h % TINTS;
}

// rank: of the links into an object, the highest is the line drawn to it. folds: a tree of these deeper
// than one comes out of its parent after it.
export type LinkKind = { rank: number; folds?: boolean; faint?: boolean };
export const LINKS: Record<string, LinkKind> = { parent: { rank: 2, folds: true }, made: { rank: 2 }, on: { rank: 1.5 }, runs: { rank: 2 }, holds: { rank: 2 }, net: { rank: 1 }, member: { rank: 1, faint: true } };
export const linkOf = (kind: string): LinkKind => LINKS[kind] ?? { rank: 0 };
