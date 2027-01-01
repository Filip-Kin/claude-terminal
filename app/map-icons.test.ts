import { test, expect } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Glyph, GLYPH_NAMES, hasGlyph, iconSource } from "./map-icons";
import { KINDS } from "./map-kinds";

const draw = (name: string, detail?: boolean) => renderToStaticMarkup(React.createElement(Glyph, { name, detail }));
const paths = (markup: string) => [...markup.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]).join("|");

test("every name renders its own drawing, with and without detail", () => {
  for (const name of GLYPH_NAMES) {
    expect(draw(name)).toContain(`data-glyph="${name}"`);
    expect(paths(draw(name, false)).length).toBeGreaterThan(0);
    expect(draw(name, false)).not.toContain("cm-fine");
    expect(draw(name)).not.toContain("NaN");
  }
});

test("every kind of the map has a glyph", () => {
  for (const kind of Object.values(KINDS)) expect(hasGlyph(kind.icon)).toBe(true);
});

test("unknown names draw the generic glyph", () => {
  expect(draw("toaster")).toBe(draw("generic"));
  expect(draw("toString")).toBe(draw("generic"));
  expect(hasGlyph("toaster")).toBe(false);
});

test("no two glyphs share path data", () => {
  expect(new Set(GLYPH_NAMES.map((n) => paths(draw(n, false)))).size).toBe(GLYPH_NAMES.length);
  const each = GLYPH_NAMES.flatMap((n) => [...draw(n).matchAll(/ d="([^"]+)"/g)].map((m) => m[1]));
  expect(new Set(each).size).toBe(each.length);
});

test("iconSource: names, aliases, images, fallback", () => {
  expect(iconSource("server")).toEqual({ glyph: "server" });
  expect(iconSource("tailscale")).toEqual({ glyph: "network-mesh" });
  expect(iconSource(undefined)).toEqual({ glyph: "generic" });
  expect(iconSource("toaster", "container")).toEqual({ glyph: "container" });
  for (const src of ["/_ct/icons/fw.svg", "https://example.com/a/b.PNG?v=2", "data:image/svg+xml,<svg/>"]) {
    expect(iconSource(src)).toEqual({ src });
    expect(hasGlyph(src)).toBe(true);
    expect(draw(src)).toContain("<img");
  }
  for (const bad of ["javascript:alert(1)//a.svg", "data:text/html,x", "fw.svg", "/notes.txt"]) expect(iconSource(bad)).toEqual({ glyph: "generic" });
});
