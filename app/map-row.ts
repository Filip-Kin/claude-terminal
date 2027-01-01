// A chat picked in the sidebar while the map is shown: the map flies to it, and the panel beside it, if one is
// open, turns to it. The map is never left for it; the chat view is reached from the panel's head.
export const rowPick = (mapShown: boolean, panelOpen: boolean): { fly: boolean; panel: boolean; view: boolean } => ({ fly: mapShown, panel: mapShown && panelOpen, view: !mapShown });
