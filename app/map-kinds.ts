// The one place that knows the kinds of the chat map: how each is drawn at each zoom level and what a tap
// on it does, and how each kind of link holds. Layout, zoom, folding, pulses, attention and dimming read this.
import type { Layer } from "./map-layers";

export type Level = "far" | "mid" | "near";
export type Shape = "node" | "window";
// One anatomy for every object: a round node (glyph, name, kind label, rings), or a window with its lines.
// w, h: the place the layout keeps for it. disc: the node's width. grow: the share of its size it is drawn
// at, from weight 0 to 1.
export type Look = { shape: Shape; w: number; h: number; disc: number; grow: [number, number]; gap?: number; always?: boolean }; // gap: room kept around it. always: a window also while idle
export type Kind = {
  far?: Look; mid?: Look; near?: Look; // none: not drawn at that level
  tap: "open" | "view" | "info" | "zoom"; // view: the artifact viewer
  icon: string;                        // map-icons.tsx; an object's own `icon` wins
  bySub?: Record<string, string>;      // the glyph by the object's `sub`, where that names its type
  layer?: Layer;                       // map-layers.ts: the toggle that hides it; none: always drawn
  rows?: boolean;                      // a hub: its detail.rows under its name
  churns?: boolean;                    // comes and goes all the time: where not drawn, it re-settles nothing
  title?: string;                      // the small label under the name at the near level, where `sub` is none
  compose?: (id: string) => string;    // a new chat can be started in it: the circle it goes to
};
export const CARD_W = 220, CARD_H = 160, HUB_W = 190, HUB_H = 150;
export const PANEL_W = 250, PANEL_H = 250; // a hub with meters under its name
export const AGENT_W = 170, AGENT_H = 116, LEAF_W = 130, LEAF_H = 92;

// A window is only for what matters now (chatmap-layout.ts lookAt): else the object keeps its mid look.
const star: Look = { shape: "node", w: 0, h: 0, disc: 0, grow: [0.5, 1] }; // its size comes from its members
const hub: Look = { shape: "node", w: HUB_W, h: HUB_H, disc: 84, grow: [0.85, 1] };
const leaf: Look = { shape: "node", w: LEAF_W, h: LEAF_H, disc: 44, grow: [0.7, 1] };
export const KINDS: Record<string, Kind> = {
  project: { far: star, mid: hub, near: hub, tap: "zoom", icon: "project", compose: (id) => id.slice(id.indexOf(":") + 1) },
  // a window holds text: it grows little, else a quiet chat could not be read
  chat: { layer: "agents", mid: { shape: "node", w: AGENT_W, h: AGENT_H, disc: 72, grow: [0.6, 1] }, near: { shape: "window", w: CARD_W, h: CARD_H, disc: 0, grow: [0.85, 1], gap: 40 }, tap: "open", icon: "chat", title: "Chat" },
  "past-chat": { layer: "agents", near: leaf, tap: "open", icon: "past-chat", title: "Past chat" },
  artifact: { layer: "files", near: { ...leaf, disc: 36 }, tap: "view", icon: "artifact",
    bySub: { Page: "artifact-html", Component: "artifact-html", Script: "artifact-html", Image: "artifact-image", Diagram: "artifact-chart", Document: "artifact-file" }, title: "Artifact" },
  branch: { layer: "files", mid: { ...leaf, disc: 40 }, near: { ...leaf, disc: 40 }, tap: "info", icon: "branch", bySub: { Worktree: "worktree" } },
  // the branches not shown on their own: a count, and their names once there is room
  "branch-stack": { layer: "files", mid: { ...leaf, disc: 40 }, near: { shape: "window", w: CARD_W, h: CARD_H + 40, disc: 0, grow: [1, 1], gap: 40, always: true }, tap: "zoom", icon: "stack" },
  "past-stack": { layer: "agents", near: { shape: "window", w: CARD_W, h: CARD_H + 40, disc: 0, grow: [1, 1], gap: 40, always: true }, tap: "zoom", icon: "stack" },
  machine: { layer: "machines", far: star, mid: hub, near: hub, tap: "zoom", icon: "generic", rows: true },
  network: { layer: "machines", far: star, mid: hub, near: hub, tap: "zoom", icon: "network" },
  container: { layer: "machines", near: { ...leaf, disc: 36 }, tap: "info", icon: "container", title: "Container" },
  "container-stack": { layer: "machines", near: { shape: "window", w: CARD_W, h: CARD_H + 40, disc: 0, grow: [1, 1], gap: 40, always: true }, tap: "zoom", icon: "stack" },
  process: { layer: "machines", near: { ...leaf, disc: 32 }, tap: "info", icon: "process", title: "Process", churns: true },
  device: { layer: "machines", mid: { ...leaf, disc: 40 }, near: { ...leaf, disc: 40 }, tap: "info", icon: "device", title: "Device" },
  note: { layer: "files", near: leaf, tap: "info", icon: "note", title: "Note" },
};
const OTHER: Kind = { mid: leaf, near: leaf, tap: "info", icon: "generic" }; // a kind this page does not know yet
export const kindOf = (kind: string): Kind => KINDS[kind] ?? OTHER;

// A project's colour, the same on every screen: its glow, its wires and the rings in it.
export const TINTS = 7;
export function tintOf(hub: string): number {
  let h = 0;
  for (let i = 0; i < hub.length; i++) h = (Math.imul(h, 31) + hub.charCodeAt(i)) >>> 0;
  return h % TINTS;
}

// rank: of the links into an object, the highest is the line drawn to it. folds: a tree of these deeper
// than one folds into its parent at the mid level.
export type LinkKind = { rank: number; folds?: boolean; faint?: boolean };
export const LINKS: Record<string, LinkKind> = { parent: { rank: 2, folds: true }, made: { rank: 2 }, on: { rank: 1.5 }, runs: { rank: 2 }, holds: { rank: 2 }, net: { rank: 1 }, member: { rank: 1, faint: true } };
// Events that are a chat's own work on a thing, not a message between chats.
export const WORK_EVENTS: ReadonlySet<string> = new Set(["write", "read", "merge"]);
export const linkOf = (kind: string): LinkKind => LINKS[kind] ?? { rank: 0 };
