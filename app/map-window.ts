// A window's type as it is zoomed into: it grows with the window only up to a readable size on screen, and
// past that the window holds more of it. map-paint.ts writes the scale as --tz, styles.css lays the inside
// out that much larger and draws it that much smaller.

// #region the scale of the type
export const LINE_PX = 11, ROW_PX = 14; // the face of a window's lines and its line height, unscaled (styles.css)
export const TEXT_MOST = 14; // px on screen
export const NAME_PX = 9; // a stack member's name
const STEP = 1.1; // the inside is laid out again only when the zoom has gone this much further
// `zoom`: screen px per px of the element. At 1 or more of the result nothing is changed.
export function textScale(zoom: number, face = LINE_PX): number {
  const most = TEXT_MOST / (face * zoom);
  return most >= 1 ? 1 : STEP ** -Math.ceil(-Math.log(most) / Math.log(STEP) - 1e-9);
}
// #endregion

// #region how many lines
export const CHROME_PX = 28 + 17 + 30 + 2; // the head, the state line, the message box and the border
// Rows of text a window `h` high holds at this scale.
export const windowRows = (h: number, tz: number): number => Math.max(0, Math.floor((h / tz - CHROME_PX) / ROW_PX));
// #endregion
