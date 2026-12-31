// The one place that knows the kinds of the chat map: how each is drawn at each zoom level and what a tap
// on it does, and how each kind of link holds. Layout, zoom, folding, pulses, attention and dimming read this.
export type Level = "far" | "mid" | "near";
export type Shape = "node" | "hub" | "card" | "window" | "chip";
// w, h: the place the layout keeps for it. grow: the share of that place it is drawn at, from weight 0 to 1.
export type Look = { shape: Shape; w: number; h: number; grow: [number, number] };
export type Kind = {
  far?: Look; mid?: Look; near?: Look; // none: not drawn at that level
  tap: "open" | "info" | "zoom";
  dashed?: boolean;
  modelSub?: boolean;                  // `sub` is a model id
  compose?: (id: string) => string;    // a new chat can be started in it: the circle it goes to
};
export const CARD_W = 220, CARD_H = 160, MID_H = 72, CHIP_W = 170, CHIP_H = 26, HUB_W = 240, HUB_H = 90;

const node: Look = { shape: "node", w: 0, h: 0, grow: [0.44, 1] };
const hub: Look = { shape: "hub", w: HUB_W, h: HUB_H, grow: [1, 1] };
const chip: Look = { shape: "chip", w: CHIP_W, h: CHIP_H, grow: [0.75, 1] };
export const KINDS: Record<string, Kind> = {
  project: { far: node, mid: hub, near: hub, tap: "zoom", compose: (id) => id.slice(id.indexOf(":") + 1) },
  // a window holds text: it grows little, else a quiet chat could not be read
  chat: { mid: { shape: "card", w: CARD_W, h: MID_H, grow: [0.7, 1] }, near: { shape: "window", w: CARD_W, h: CARD_H, grow: [0.85, 1] }, tap: "open", modelSub: true },
  "past-chat": { near: chip, tap: "open" },
  note: { near: chip, tap: "info", dashed: true },
};
const OTHER: Kind = { mid: chip, near: chip, tap: "info" }; // a kind this page does not know yet
export const kindOf = (kind: string): Kind => KINDS[kind] ?? OTHER;

// rank: of the links into an object, the highest is the line drawn to it. folds: a tree of these deeper
// than one folds into its parent at the mid level.
export type LinkKind = { rank: number; folds?: boolean; faint?: boolean };
export const LINKS: Record<string, LinkKind> = { parent: { rank: 2, folds: true }, member: { rank: 1, faint: true } };
export const linkOf = (kind: string): LinkKind => LINKS[kind] ?? { rank: 0 };
