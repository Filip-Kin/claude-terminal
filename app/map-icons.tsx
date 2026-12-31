// The chat map's glyphs, by icon name (map-kinds.ts, or an object's own `icon`). An unknown name draws the
// generic one.
import React from "react";

const F = "currentColor";
const GLYPHS: Record<string, React.ReactNode> = {
  chat: <path fill={F} stroke="none" d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" />,
  project: <><path d="M12 7L6.5 16.5h11z" /><circle cx="12" cy="6" r="2.6" fill={F} /><circle cx="6" cy="17" r="2.6" fill={F} /><circle cx="18" cy="17" r="2.6" fill={F} /></>,
  "past-chat": <path d="M5 5h14v11H11l-4 4v-4H5z" />,
  note: <><path d="M6 3h8l4 4v14H6z" /><path d="M9 11h6M9 15h6" /></>,
  artifact: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M8 16v-3M12 16v-4M16 16v-2" /></>,
  branch: <><circle cx="7" cy="6" r="2.4" /><circle cx="7" cy="18" r="2.4" /><circle cx="17" cy="8" r="2.4" /><path d="M7 8.4v7.2M17 10.4c0 4-7 3-9 6" /></>,
  container: <><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /><path d="M4 7.5l8 4.5 8-4.5M12 12v9" /></>,
  process: <><circle cx="12" cy="12" r="3.5" /><path d="M12 3v4M12 17v4M3 12h4M17 12h4" /></>,
  network: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" /></>,
  server: <><rect x="6" y="3" width="12" height="18" rx="1.5" /><path d="M9 7h6M9 11h6M9 15h6M9 18h.5" /></>,
  laptop: <><rect x="5" y="5" width="14" height="10" rx="1.2" /><path d="M2.5 19h19l-2.5-4H5z" /></>,
  "framework-13": <><path d="M3 14l11 3.5L21 10l-11-3z" /><path d="M3 14v2.5l11 3.5 7-7.5V10" /><circle cx="12" cy="12" r="1.6" fill={F} /></>,
  phone: <><rect x="7" y="2.5" width="10" height="19" rx="2.5" /><path d="M11 18.5h2" /></>,
  printer: <><path d="M5 3h14v18H5zM5 8h14M12 8v4" /><path d="M10 12h4l-2 3zM8 18h8" /></>,
  cloud: <path d="M7 18a4 4 0 0 1-.5-8 5.5 5.5 0 0 1 10.8 1A3.5 3.5 0 0 1 17 18z" />,
  generic: <circle cx="12" cy="12" r="7" />,
};

export const hasGlyph = (name: string): boolean => Object.hasOwn(GLYPHS, name);
export const Glyph = ({ name }: { name: string }) => (
  <svg className="cm-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {GLYPHS[name] ?? GLYPHS.generic}
  </svg>
);
