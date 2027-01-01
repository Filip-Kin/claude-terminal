// A pan moves one element, the world. Nothing on it is placed again until the view has gone PAN_STEP screen
// pixels from where it was placed: what comes into sight within that is shown already (map-paint.ts `seen`).
import type { View } from "./chatmap-layout";
import type { Box } from "./map-labels";

export const PAN_STEP = 64;
// `follows`: something on the map stands against the screen's edge and so moves with every step of a pan
export const onlyPan = (placed: View | null, v: View, follows: boolean): boolean =>
  !!placed && !follows && v.k === placed.k && Math.abs(v.x - placed.x) * v.k < PAN_STEP && Math.abs(v.y - placed.y) * v.k < PAN_STEP;

// what was taken on the screen when the map was placed, moved with the pan since
export const panned = (boxes: readonly Box[], from: View, v: View): Box[] => {
  const dx = (from.x - v.x) * v.k, dy = (from.y - v.y) * v.k;
  return boxes.map((b) => ({ ...b, x0: b.x0 + dx, x1: b.x1 + dx, y0: b.y0 + dy, y1: b.y1 + dy }));
};
