// Selecting: a first tap on an object selects it (it and its wires are shown, its wires named), a tap on the
// selected one does what it does, a tap on nothing lets go.
export type Tapped = { selected: string | null; act: boolean };
export function tapObject(selected: string | null, id: string): Tapped {
  return selected === id ? { selected, act: true } : { selected: id, act: false };
}
// A tap on empty space: with something selected it only lets go; the next one is the empty space's own.
export const tapEmpty = (selected: string | null): Tapped => ({ selected: null, act: selected === null });
// The objects on the selected side of a wire: the selected one, and for a project everything in it.
export function sideOf(selected: string | null, objects: readonly { id: string; group?: string }[]): Set<string> {
  return new Set(selected === null ? [] : [selected, ...objects.filter((o) => o.group === selected).map((o) => o.id)]);
}
