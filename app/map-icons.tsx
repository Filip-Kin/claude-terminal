// The chat map's glyphs, by icon name (map-kinds.ts, or an object's own `icon`). An object's `icon` may also
// be an image (svg, png) served somewhere: `/path/x.svg` or a URL. An unknown name draws the generic one.
// Each glyph is read by its outline at 16 px. `fine` strokes are thin: they show when the object is large.
import React, { useState } from "react";

const F = "currentColor";
type Art = { base: React.ReactNode; fine?: React.ReactNode };

// #region shapes
const body = (d: string) => <path d={d} fill={F} fillOpacity={0.22} />; // an outline with some mass
const solid = (d: string) => <path d={d} fill={F} stroke="none" fillRule="evenodd" />;
const line = (d: string) => <path d={d} />;
const box = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}z`;
const dot = (x: number, y: number, r: number) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
// A toothed wheel with a hole, `squash` flattens it onto a surface seen at an angle.
function cog(cx: number, cy: number, r: number, teeth: number, squash = 1): string {
  const steps = teeth * 4, p = (i: number) => {
    const a = (i - 0.5) / steps * Math.PI * 2, q = i % 4 < 2 ? r : r * 0.74;
    return `${+(cx + Math.cos(a) * q).toFixed(2)} ${+(cy + Math.sin(a) * q * squash).toFixed(2)}`;
  };
  const hole = r * 0.34;
  return `M${Array.from({ length: steps }, (_, i) => p(i)).join("L")}zM${cx - hole} ${cy}a${hole} ${hole * squash} 0 1 0 ${2 * hole} 0a${hole} ${hole * squash} 0 1 0 ${-2 * hole} 0z`;
}
// #endregion

const GLYPHS: Record<string, Art> = {
  // #region agents and work
  // an agent: a head with an antenna and two eyes. No vendor's mark.
  chat: {
    base: <>{body(box(3.5, 7, 17, 13.5, 4.5))}{line("M12 7V4")}{solid(dot(12, 3.2, 1.7))}{solid(dot(8.6, 12.8, 1.9) + dot(15.4, 12.8, 1.9))}</>,
    fine: <>{line("M9 17q3 1.8 6 0")}{line("M1.5 12v4M22.5 12v4")}</>,
  },
  // three things joined
  project: {
    base: <>{line("M12 6L5.5 17.5h13z")}{solid(dot(12, 5.5, 3.2) + dot(5.5, 17.5, 3.2) + dot(18.5, 17.5, 3.2))}</>,
    fine: line(dot(12, 13.6, 2)),
  },
  // a speech bubble holding a clock
  "past-chat": {
    base: <>{body("M12 3c5.2 0 9 3.400 9 8s-3.8 8-9 8c-1.2 0-2.400-.2-3.400-.5L4 21l1.200-4.200C3.800 15.400 3 13.300 3 11c0-4.600 3.8-8 9-8z")}{line("M12 7v4.500h3.500")}</>,
    fine: line("M12 5.2v.6M17.8 11h-.6M6.2 11h.6"),
  },
  // a sticky note, its corner turned up
  note: {
    base: <>{body("M4 4h16v10.500L14.500 20H4z")}{line("M20 14.500h-5.500V20")}{line("M8 9h8M8 13h4")}</>,
    fine: line("M10 4V2.500h4V4"),
  },
  // a window with something made in it
  artifact: {
    base: <>{body(box(3, 4, 18, 16, 2.5))}{line("M3 9h18")}{solid("M12 11.500l3.500 6h-7z")}</>,
    fine: line(dot(6, 6.5, 0.5) + dot(8.800, 6.5, 0.5) + "M6 17h.5M17.500 17h.5"),
  },
  "artifact-html": {
    base: <>{body(box(2.5, 4, 19, 16, 2.5))}{line("M2.500 8h19")}{line("M9 11.500L6 14l3 2.500M15 11.500l3 2.500-3 2.500")}</>,
    fine: line("M13 11.500l-2 5.500M5 6h.5M7.500 6h.5M10 6h.5"),
  },
  "artifact-chart": {
    base: <>{line("M3.500 3v17.500H21")}{solid("M6.500 12h3.200v6H6.500zM11.400 7h3.200v11h-3.200zM16.300 10h3.200v8h-3.200z")}</>,
    fine: line("M6.500 8.500l6.500-5 5 3 3-2.500"),
  },
  "artifact-image": {
    base: <>{body(box(3, 4, 18, 16, 2))}{solid("M4 19l5.500-8 4 5.500 2.500-3 4 5.500z" + dot(16, 8.5, 1.9))}</>,
    fine: line("M5.500 6.500h4"),
  },
  "artifact-file": {
    base: <>{body("M5 2.500h9.500L19 7v14.500H5z")}{line("M14 2.500V7.500h5")}</>,
    fine: line("M8 11h8M8 14h8M8 17h5"),
  },
  branch: {
    base: <>{line("M7 8v8M17 10.500c0 4.500-7 3-9.500 6")}{body(dot(7, 5.5, 2.8))}{body(dot(7, 18.5, 2.8))}{body(dot(17, 7.5, 2.8))}</>,
    fine: solid(dot(7, 5.5, 0.9) + dot(7, 18.5, 0.9) + dot(17, 7.5, 0.9)),
  },
  // a checkout of its own: a trunk with two folders hanging from it
  worktree: {
    base: <>{line("M5 3v15.500h6M5 9h6")}{solid("M11 5.500h3.500l1.500 1.500h5v5.500H11zM11 15h3.500l1.500 1.500h5V22H11z")}</>,
    fine: line("M2.500 3h5"),
  },
  // folded things: sheets on top of each other
  stack: {
    base: <>{body("M12 3l9.500 4.500L12 12 2.500 7.500z")}{line("M2.500 12L12 16.500l9.500-4.500M2.500 16.500L12 21l9.500-4.500")}</>,
    fine: line("M8.500 7.500l3.500-1.700 3.500 1.700"),
  },
  // #endregion

  // #region software
  // a box of its own: a crate seen from a corner, ribbed like a shipping container
  container: {
    base: <>{body("M12 2l9.500 5v10L12 22l-9.500-5V7z")}{line("M2.500 7L12 12l9.500-5M12 12v10")}</>,
    fine: line("M5.700 10.700v6M8.800 12.400v6M18.300 10.700v6M15.200 12.400v6"),
  },
  // a cog: something running
  process: {
    base: solid(cog(12, 12, 10.5, 8)),
    fine: line(dot(12, 12, 5.6)),
  },
  // #endregion

  // #region networks
  network: {
    base: <>{line(dot(12, 12, 9))}{line("M3 12h18M12 3c3.500 3.500 3.500 14.500 0 18M12 3c-3.500 3.500-3.500 14.500 0 18")}</>,
    fine: line("M4.800 7q7.200 3 14.400 0M4.800 17q7.200-3 14.400 0"),
  },
  // a wired network: the socket
  "network-lan": {
    base: <>{body(box(3, 3, 18, 18, 3))}{solid("M7 7.500h10V14h-2.500v3h-5v-3H7z")}</>,
    fine: line("M9.500 5v2.500M12 5v2.500M14.500 5v2.500M6 19h1.500M16.500 19H18"),
  },
  // a private mesh: every node wired to every other
  "network-mesh": {
    base: <>{line("M5 5h14v14H5zM5 5l14 14M19 5L5 19")}{solid(dot(5, 5, 3) + dot(19, 5, 3) + dot(5, 19, 3) + dot(19, 19, 3))}</>,
    fine: line(dot(12, 12, 2.2)),
  },
  // #endregion

  // #region machines
  // a tower on its feet, solid, the drive bays cut out of it
  server: {
    base: <>{solid(box(5, 1.500, 14, 19.500, 1.800) + "M7.500 4.500v2.200h9V4.500zM7.500 8.700v2.200h9V8.700zM7.500 12.900v2.200h9v-2.200z" + dot(12, 18, 1.300))}{line("M7 22.500h1.500M15.500 22.500H17")}</>,
    fine: line("M9 5.600h3M9 9.800h3M9 14h3"),
  },
  // a squat box with its bays side by side
  nas: {
    base: <>{body(box(2.5, 5, 19, 15, 2.5))}{solid("M5 8h2.300v7.500H5zM8.900 8h2.300v7.500H8.900zM12.800 8h2.300v7.500h-2.300zM16.700 8H19v7.500h-2.300z")}</>,
    fine: line("M5.500 17.800h1M9.400 17.800h1M13.300 17.800h1M17.200 17.800h1M6 21.500h2M16 21.500h2"),
  },
  // any laptop: open, from the front
  laptop: {
    base: <>{body(box(5, 4, 14, 11.500, 1.500))}{solid("M4 17h16l3 3.500H1zM10 17.800h4v.9h-4z")}</>,
    fine: line("M7 6h10v7.500H7z"),
  },
  // Framework 13, closed, from a front corner: the flat lid with its cog, expansion cards in the sides
  "framework-13": {
    base: <>
      {body("M1.500 12.500L8 4l14.500 3L16 15.500z")}
      {line("M1.500 12.500v4.500L16 20.500l6.500-8.500V7M16 15.500v5")}
      {solid(cog(12, 9.800, 3.9, 6, 0.66))}
      {solid("M3.600 14.400l3.600.9v2.100l-3.600-.9zM10 15.900l3.600.9v2.100l-3.600-.9z")}
    </>,
    fine: <>
      {line("M17.300 16.200l1.600-2.100v1.900l-1.600 2.100zM19.800 13l1.600-2.100v1.900l-1.600 2.100z")}
      {line("M7.800 5.700l13.200 2.700M1.500 14.600L16 18l6.500-8.500")}
    </>,
  },
  phone: {
    base: <>{body(box(6.500, 2, 11, 20, 2.800))}{line("M10.500 19h3")}</>,
    fine: line("M10.500 4.500h3M8.500 7h7v9.500h-7z"),
  },
  // Pixel from the back: the camera bar right across
  pixel: {
    base: <>{body(box(6, 2, 12, 20, 3.200))}{solid(box(4.500, 5.500, 15, 5.400, 2.700) + dot(9, 8.200, 1.400) + dot(13, 8.200, 1.400))}</>,
    fine: <>{line(dot(16.500, 8.200, 0.500))}{line(dot(12, 15.500, 1.600))}</>,
  },
  // a CoreXY cube: gantry and toolhead high up, the bed and a print below, the electronics skirt
  printer: {
    base: <>{line(box(3, 2.500, 18, 19, 1.500))}{line("M3 7.500h18M6.500 15.500h11")}{solid("M7.500 5.500h5v5h-1.200L10 12.500 8.700 10.500H7.500z")}{solid("M3 17.500h18v4H3z")}</>,
    fine: <>
      {line("M10.500 15.500v-2h4v2M5 2.500v15M19 2.500v15")}
      {line("M12.500 6.500c4 0 2-3 5-4M5 23h2M17 23h2")}
    </>,
  },
  // a rented machine somewhere else
  cloud: {
    base: body("M6.500 19a4.800 4.800 0 0 1-.6-9.500 6.300 6.300 0 0 1 12.100 1A4.300 4.300 0 0 1 17.500 19z"),
    fine: line("M8.500 13h7v3.500h-7zM10 14.700h.5M12.500 14.700h1.500"),
  },
  // a graphics card: bracket, two fans, the edge connector
  gpu: {
    base: <>{line("M2 3.500v17")}{body("M2 6h20v11H2z")}{line(dot(8.500, 11.500, 3.300))}{line(dot(16.500, 11.500, 3.300))}{solid("M5 17h8v2.500H5z")}</>,
    fine: line("M8.500 8.500v6M5.500 11.500h6M16.500 8.500v6M13.500 11.500h6"),
  },
  router: {
    base: <>{line("M7 14L4 4M17 14l3-10")}{body(box(2.500, 13.500, 19, 7, 2))}{solid(dot(7, 17, 1.200) + dot(11, 17, 1.200))}</>,
    fine: line("M14 17h5M9.500 8.500q2.500-2 5 0M8 6q4-3.500 8 0"),
  },
  // some other hardware: a chip
  device: {
    base: <>{body(box(6, 6, 12, 12, 2))}{line("M9.500 6V2.500M14.500 6V2.500M9.500 18v3.500M14.500 18v3.500M6 9.500H2.500M6 14.500H2.500M18 9.500h3.500M18 14.500h3.500")}</>,
    fine: line("M9.500 9.500h5v5h-5z"),
  },
  generic: {
    base: <>{line(dot(12, 12, 8))}{solid(dot(12, 12, 2.8))}</>,
  },
  // #endregion
};

// Other words for the same drawing.
const ALIASES: Record<string, string> = {
  "branch-stack": "stack", "past-stack": "stack", "container-stack": "stack", lan: "network-lan", tailscale: "network-mesh",
  mesh: "network-mesh", tower: "server", vps: "cloud", voron: "printer", agent: "chat",
};

export const GLYPH_NAMES: readonly string[] = Object.keys(GLYPHS);
const nameOf = (name: string): string | null => (Object.hasOwn(GLYPHS, name) ? name : Object.hasOwn(ALIASES, name) ? ALIASES[name] : null);

export type IconSource = { glyph: string } | { src: string };
// A path on this site, an http(s) URL or an inline image; anything else is a glyph name.
const IMAGE = /^(?:(?:https?:\/\/|\/)[^\s?#]+\.(?:svg|png|webp)(?:[?#]\S*)?|data:image\/(?:svg\+xml|png|webp)[;,][\s\S]+)$/i;
export function iconSource(icon: string | undefined, fallback = "generic"): IconSource {
  if (icon && IMAGE.test(icon)) return { src: icon };
  return { glyph: (icon ? nameOf(icon) : null) ?? nameOf(fallback) ?? "generic" };
}
export const hasGlyph = (name: string): boolean => nameOf(name) !== null || IMAGE.test(name);

const Drawn = ({ name, detail }: { name: string; detail: boolean }) => (
  <svg className="cm-glyph" data-glyph={name} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {GLYPHS[name].base}
    {detail && GLYPHS[name].fine && <g className="cm-fine" strokeWidth="0.8" opacity="0.7">{GLYPHS[name].fine}</g>}
  </svg>
);
// `name`: a glyph, or an image. An image that does not load draws the generic glyph. detail false: outline only.
export const Glyph = ({ name, detail = true }: { name: string; detail?: boolean }) => {
  const [broken, setBroken] = useState<string | null>(null);
  const source = iconSource(name);
  if ("glyph" in source) return <Drawn name={source.glyph} detail={detail} />;
  if (broken === source.src) return <Drawn name="generic" detail={detail} />;
  return <img className="cm-glyph" src={source.src} alt="" draggable={false} style={{ objectFit: "contain" }}
    onError={() => { console.warn("[map-icons] image failed", source.src); setBroken(source.src); }} />;
};
