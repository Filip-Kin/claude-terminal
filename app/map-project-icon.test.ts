import { test, expect } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectIcon, RETRY_MS, clearIconCache, iconState, loadIcon, retryIcons, setIconIo, type Verdict } from "./map-project-icon";
import { paint, type Elements, type PaintHub, type PaintItem } from "./map-paint";
import { createEase } from "./map-ease";
import { BARE, HUB_DISC, bareness } from "./map-zoom";
import { readFileSync } from "fs";
import { join } from "path";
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

// #region the far view: the silhouette is the mark
const element = () => {
  const vars = new Map<string, string>();
  return { style: { getPropertyValue: (n: string) => vars.get(n) ?? "", setProperty: (n: string, v: string) => { vars.set(n, v); } } as Record<string, unknown>, classList: { toggle() {} } } as unknown as HTMLElement;
};
const drawn = (k: number, mark: boolean, view = { x: -2000, y: -1500 }) => {
  const h: PaintHub = { id: "project:a", x: 0, y: 0, r: 500, chars: 6, top: 0, count: 2, weight: 0.5, status: "idle", lively: false, ring: false, dials: false, mark };
  const child: PaintItem = { id: "c", hub: h.id, from: null, role: "member", x: 200, y: 0, chars: 4, w: 240, h: 180, window: false, morph: true, disc: 44, ring: false, grow: 1, weight: 0.3, dim: false, status: "idle" };
  const parts = { slot: element(), face: element(), label: element(), lines: [], members: [] };
  const els = new Map([[h.id, parts]]) as unknown as Elements;
  const v = { ...view, k };
  paint({ hubs: [h], items: [child], links: [], sparks: [], marked: new Set(), active: new Set(), size: { w: 1440, h: 900 }, narrow: false, now: 0, held: 1, at: 0, rest: true, ease: createEase() }, v, els, new Map());
  const across = Number(/scale\(([\d.]+)\)/.exec(String(parts.face.style.transform))![1]) * HUB_DISC * k;
  return { across, bare: parts.face.style.getPropertyValue("--bare"), open: parts.label.style.getPropertyValue("--open") };
};
// what shows of the silhouette, px: .cm-disc > .cm-icon-mask of the disc's inside, less the mask's margin
const shows = (across: number) => across * ((HUB_DISC - 7) / HUB_DISC) * (0.6 + 0.52 * bareness(across)) * 0.875;

test("a small project's silhouette fills its disc; it moves into the ring as the disc grows, never shrinking", () => {
  const far = drawn(0.06, true);
  expect(far.across).toBeLessThan(BARE[0]);
  expect(far.bare).toBe("1.00");
  expect(shows(far.across) / far.across).toBeGreaterThan(0.87);
  expect(shows(far.across) / far.across).toBeLessThanOrEqual(0.92);
  expect(bareness(BARE[1])).toBe(0); // today's look
  expect(shows(BARE[1]) / BARE[1]).toBeCloseTo(0.48, 2); // 60 % of the inside of the ring, less the margin
  for (let d = 8, was = 0; d <= 100; d += 1) { expect(shows(d)).toBeGreaterThan(was - 0.5); was = shows(d); }
  expect(drawn(0.06, false).bare).toBe(""); // a project with no icon is left as it was
});

test("an open project keeps its silhouette beside its name; a closed one has none there", () => {
  expect(drawn(0.06, true).open).toBe("0.00");
  expect(drawn(0.8, true, { x: -900, y: -560 }).open).toBe("1.00");
  const css = readFileSync(join(import.meta.dir, "styles.css"), "utf8"), map = readFileSync(join(import.meta.dir, "chatmap.tsx"), "utf8");
  expect(css).toContain(".cm-disc > .cm-icon-mask { width: calc(60% + var(--bare, 0) * 52%)");
  expect(css).toContain(".cm-name-mark { display: inline-block; width: calc(var(--open, 0) * 1.17em)");
  expect(map).toContain('<span className="cm-name"><ProjectMark image={h.image} />{h.label}</span>');
});
// #endregion

// #region a load that fails is asked again
test("a failed image is asked again after 30 s, then at a data change; one verdict is reported once", async () => {
  clearIconCache();
  let now = 0, fail = true;
  const asked: string[] = [], said: Verdict[] = [], timers: (() => void)[] = [];
  setIconIo({
    load: async (url) => { asked.push(url); if (fail) throw new Error("HTTP 502"); return { maskUrl: "data:mask" }; },
    report: async (v) => { said.push(v); }, now: () => now, later: (run, ms) => { expect(ms).toBe(RETRY_MS); timers.push(run); },
  });
  const url = "/app/api/project-icon?project=demo&v=abc", warn = console.warn;
  console.warn = () => {};
  try {
    await loadIcon(url);
    expect([iconState(url).status, asked.length, timers.length, said.length]).toEqual(["failed", 1, 1, 0]);
    retryIcons(); // its own retry comes first
    expect(asked.length).toBe(1);
    now += RETRY_MS;
    timers[0]();
    await Bun.sleep(0);
    expect([asked.length, timers.length]).toEqual([2, 1]);
    fail = false;
    retryIcons();
    await Bun.sleep(0);
    expect(iconState(url)).toEqual({ status: "ready", maskUrl: "data:mask" });
    retryIcons();
    await loadIcon(url);
    expect(asked.length).toBe(3);
    expect(said).toEqual([{ project: "demo", v: "abc", ok: true }]);
  } finally { console.warn = warn; setIconIo(null); }
});
// #endregion

// #region a silhouette keeps its proportions
// The glyph goes image -> 128 px square (contain) -> mask (crop, one scale) -> a square element with
// `mask-size: contain`, in the disc it fills, in the ringed disc and beside an open project's name.
const boxRatio = (rgba: Uint8ClampedArray, w: number) => {
  let a = w, b = w, x = -1, y = -1;
  for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) if (rgba[(j * w + i) * 4 + 3]! > 127) { a = Math.min(a, i); x = Math.max(x, i); b = Math.min(b, j); y = Math.max(y, j); }
  return (x - a + 1) / (y - b + 1);
};
test.each([[16, 20], [20, 10], [20, 20]])("a %ix%i glyph is masked at its own ratio, within 2%%", (gw, gh) => {
  const size = 128, s = 4, buf = blank(size, size), x = (size - gw * s) / 2, y = (size - gh * s) / 2;
  fillRect(buf, size, x, y, x + gw * s, y + gh * s, 0, 0, 0, 255);
  const res = buildMonochromeMask(buf, size, size)!;
  expect(Math.abs(boxRatio(res.rgba, size) / (gw / gh) - 1)).toBeLessThan(0.02);
});
test("the mask is drawn contained and centred in a square, in all three places", () => {
  const css = readFileSync(join(import.meta.dir, "styles.css"), "utf8");
  const rules = (selector: string) => css.split("\n").filter((l) => l.startsWith(selector + " {")).join();
  for (const selector of [".cm-icon-mask", ".cm-name-mark"]) {
    expect(rules(selector)).toContain(" mask-size: contain;");
    expect(rules(selector)).toContain(" mask-position: center;");
    expect(css).not.toMatch(new RegExp(`\\${selector}[^{]*\\{[^}]*mask-size: (?!contain)`));
  }
  // in the disc, ringed (--bare 0) and filling it (--bare 1): one expression for both sides of the element
  const disc = /\.cm-disc > \.cm-icon-mask \{ width: (.*?); height: (.*?); \}/.exec(css)!;
  expect(disc[1]).toBe(disc[2]!);
});
// #endregion
