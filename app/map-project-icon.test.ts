import { test, expect } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectIcon, validateDroppedIcon, clearIconCache } from "./map-project-icon";

test("ProjectIcon renders fallback glyph while image is loading (no broken img, no flicker)", () => {
  clearIconCache();
  const html = renderToStaticMarkup(React.createElement(ProjectIcon, { image: "/app/api/project-icon?project=demo&v=abc", fallback: "project" }));
  expect(html).toContain('data-glyph="project"');
  expect(html).not.toContain("<img");
});

test("ProjectIcon renders emoji when set without image", () => {
  const html = renderToStaticMarkup(React.createElement(ProjectIcon, { emoji: "🚗", fallback: "project" }));
  expect(html).toContain("cm-emoji");
  expect(html).toContain("🚗");
  expect(html).not.toContain('data-glyph="project"');
});

test("validateDroppedIcon checks size and supported image types", () => {
  expect(validateDroppedIcon({ name: "logo.png", size: 1024, type: "image/png" })).toBeNull();
  expect(validateDroppedIcon({ name: "icon.svg", size: 512, type: "image/svg+xml" })).toBeNull();
  expect(validateDroppedIcon({ name: "fav.ico", size: 512, type: "" })).toBeNull();
  expect(validateDroppedIcon({ name: "empty.png", size: 0, type: "image/png" })).toBe("Icon not saved: empty file");
  expect(validateDroppedIcon({ name: "huge.png", size: 1024 * 1024 + 1, type: "image/png" })).toBe("Icon not saved: file over 1 MB");
  expect(validateDroppedIcon({ name: "notes.txt", size: 200, type: "text/plain" })).toBe("Icon not saved: unsupported image type");
});
