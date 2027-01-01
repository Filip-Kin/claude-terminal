// The width of the panel docked beside the map: 420px up to a 1440 screen, wider on a wider one, or what it
// was dragged to. The map always keeps room of its own.
export const WIDTH_KEY = "ct-mc-width";
const BASE = 420, MOST_BY_ITSELF = 720, MOST = 900, LEAST = 360, MAP_LEAST = 480, SHARE = 0.29;

export const panelWidth = (dragged: number | null, screen: number): number => {
  const want = dragged ?? Math.min(MOST_BY_ITSELF, Math.max(BASE, screen * SHARE));
  return Math.round(Math.max(LEAST, Math.min(want, MOST, screen - MAP_LEAST)));
};
export const readWidth = (text: string | null): number | null => (text && Number(text) > 0 ? Number(text) : null);
