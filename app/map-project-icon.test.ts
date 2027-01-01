import { test, expect } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectIcon, clearIconCache } from "./map-project-icon";
import { buildMonochromeMask, normalizeProjectColor, projectCssTint, projectFxTint } from "./map-icon-mask";

function blank(w: number, h: number): Uint8ClampedArray {
  return new Uint8ClampedArray(w * h * 4);
}
function fillRect(buf: Uint8ClampedArray, w: number, x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a: number) {
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
    }
  }
}

test("ProjectIcon renders fallback glyph while mask is loading (no img, no flicker)", () => {
  clearIconCache();
  const html = renderToStaticMarkup(React.createElement(ProjectIcon, { image: "/app/api/project-icon?project=demo&v=abc", fallback: "project" }));
  expect(html).toContain('data-glyph="project"');
  expect(html).not.toContain("<img");
});

test("buildMonochromeMask: transparent silhouette uses alpha channel", () => {
  const w = 64, h = 64, buf = blank(w, h);
  fillRect(buf, w, 16, 16, 48, 48, 220, 40, 40, 255);
  const res = buildMonochromeMask(buf, w, h);
  expect(res).not.toBeNull();
  expect(res!.mode).toBe("alpha");
  expect(res!.coverage).toBeGreaterThan(0.03);
  expect(res!.coverage).toBeLessThan(0.85);
});

test("buildMonochromeMask: opaque square favicon strips corner background and keeps inner shape", () => {
  const w = 64, h = 64, buf = blank(w, h);
  fillRect(buf, w, 0, 0, 64, 64, 30, 80, 200, 255); // solid blue plate
  fillRect(buf, w, 20, 14, 44, 50, 255, 255, 255, 255); // white inner mark
  // cut hole inside mark so coverage stays well under 85% after normalization
  fillRect(buf, w, 26, 22, 38, 42, 30, 80, 200, 255);
  const res = buildMonochromeMask(buf, w, h);
  expect(res).not.toBeNull();
  expect(res!.mode).toBe("opaque-bg");
  expect(res!.rgba[3]).toBe(0); // corner is transparent
});

test("buildMonochromeMask: rounded badge extracts inner contrasting logo instead of solid circle blob", () => {
  const w = 64, h = 64, buf = blank(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x - 32, y - 32);
      if (d <= 29) {
        const i = (y * w + x) * 4;
        const inner = Math.abs(x - 32) < 5 || Math.abs(y - 32) < 5;
        buf[i] = inner ? 255 : 20;
        buf[i + 1] = inner ? 255 : 120;
        buf[i + 2] = inner ? 255 : 60;
        buf[i + 3] = 255;
      }
    }
  }
  const res = buildMonochromeMask(buf, w, h);
  expect(res).not.toBeNull();
  expect(res!.mode).toBe("badge-inner");
  expect(res!.coverage).toBeLessThan(0.5);
});

test("buildMonochromeMask rejects empty (<3%), nearly full (>85%), landscape photos, and wide banners", () => {
  const w = 64, h = 64;
  // Empty
  expect(buildMonochromeMask(blank(w, h), w, h)).toBeNull();
  // Tiny 2x2 dot (< 3%)
  const tiny = blank(w, h);
  fillRect(tiny, w, 30, 30, 32, 32, 255, 255, 255, 255);
  expect(buildMonochromeMask(tiny, w, h)).toBeNull();
  // Solid opaque block (> 85% / zero foreground)
  const solid = blank(w, h);
  fillRect(solid, w, 0, 0, 64, 64, 120, 120, 120, 255);
  expect(buildMonochromeMask(solid, w, h)).toBeNull();
  // Photo with 4 different corners
  const photo = blank(w, h);
  fillRect(photo, w, 0, 0, 32, 32, 200, 220, 250, 255);
  fillRect(photo, w, 32, 0, 64, 32, 40, 60, 180, 255);
  fillRect(photo, w, 0, 32, 32, 64, 30, 120, 30, 255);
  fillRect(photo, w, 32, 32, 64, 64, 140, 70, 30, 255);
  expect(buildMonochromeMask(photo, w, h)).toBeNull();
  // Wide banner (> 3.5:1)
  const banner = blank(w, h);
  fillRect(banner, w, 2, 28, 62, 36, 255, 255, 255, 255);
  expect(buildMonochromeMask(banner, w, h)).toBeNull();
});

test("project tint helpers resolve named colors, numeric hues, and default hash fallback", () => {
  expect(normalizeProjectColor("teal")).toBe("teal");
  expect(normalizeProjectColor("180")).toBe("180");
  expect(projectCssTint("project:x", "teal", () => 0)).toBe("var(--cm-c-teal)");
  expect(projectCssTint("project:x", "180", () => 0)).toBe("hsl(180 var(--cm-s) var(--cm-l))");
  expect(projectCssTint("project:x", undefined, () => 3)).toBe("var(--cm-p3)");
  expect(projectFxTint("project:x", "teal", () => 0)).toBe("--cm-c-teal");
  expect(projectFxTint("project:x", "180", () => 0)).toBe("hsl(180, 58%, 68%)");
  expect(projectFxTint("project:x", undefined, () => 3)).toBe("--cm-p3");
});
