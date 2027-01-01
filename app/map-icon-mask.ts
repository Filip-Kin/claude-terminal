// Pure pixel-processing for monochrome project icon masks and project color palette mapping.
// Shared between the browser (app/map-project-icon.tsx) and unit tests / contact-sheet checks.

export const MASK_SIZE = 128;
export const MIN_COVERAGE = 0.03;
export const MAX_COVERAGE = 0.85;
export const MAX_ASPECT_RATIO = 3.5;

// 12 named colors derived from the map's warm dark/light palette (--cm-p0..--cm-p6 plus 5 intermediates).
export const PROJECT_COLORS = [
  "red",
  "coral",
  "orange",
  "amber",
  "lime",
  "green",
  "teal",
  "cyan",
  "blue",
  "indigo",
  "violet",
  "pink",
] as const;

export type ProjectColorName = (typeof PROJECT_COLORS)[number];
const COLOR_SET = new Set<string>(PROJECT_COLORS);

// Accepts a named palette color (case-insensitive) or an integer hue 0..359. Rejects free hex and unknown names.
export function normalizeProjectColor(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (COLOR_SET.has(s)) return s;
  if (/^\d{1,3}$/.test(s)) {
    const n = Number(s);
    if (n >= 0 && n <= 359) return String(n);
  }
  return null;
}

// CSS value for `--tint` on DOM elements (hub, members, stacks, pinned title).
export function projectCssTint(hubId: string, color: string | undefined, defaultTintIndex: (id: string) => number): string {
  if (color) {
    if (COLOR_SET.has(color)) return `var(--cm-c-${color})`;
    if (/^\d{1,3}$/.test(color)) return `hsl(${color} var(--cm-s) var(--cm-l))`;
  }
  return `var(--cm-p${defaultTintIndex(hubId)})`;
}

// Tint token for map-paint.ts / map-fx.ts (CSS variable name or concrete CSS color string).
export function projectFxTint(hubId: string, color: string | undefined, defaultTintIndex: (id: string) => number): string {
  if (color) {
    if (COLOR_SET.has(color)) return `--cm-c-${color}`;
    if (/^\d{1,3}$/.test(color)) return `hsl(${color}, 58%, 68%)`;
  }
  return `--cm-p${defaultTintIndex(hubId)}`;
}

// #region monochrome mask builder
export type MaskResult = {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  coverage: number;
  mode: "alpha" | "opaque-bg" | "badge-inner";
};

function colorDist(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

// Median RGB of a list of [r, g, b] samples (robust against one noisy corner).
function medianRgb(samples: [number, number, number][]): [number, number, number] {
  const med = (vals: number[]) => {
    const s = [...vals].sort((a, b) => a - b);
    return s[s.length >> 1];
  };
  return [
    med(samples.map((p) => p[0])),
    med(samples.map((p) => p[1])),
    med(samples.map((p) => p[2])),
  ];
}

// Smoothly map a color distance into 0..255 alpha (soft anti-aliased edge).
function distToAlpha(dist: number, low: number, high: number): number {
  if (dist <= low) return 0;
  if (dist >= high) return 255;
  const t = (dist - low) / (high - low);
  return Math.round(t * t * (3 - 2 * t) * 255);
}

// Normalize a raw 0..255 alpha buffer: crop to its non-empty bounding box and center-fit into w x h
// with a clean ~8% margin so extracted logos sit at consistent visual weight.
function normalizeAndPack(alpha: Uint8Array, w: number, h: number): { rgba: Uint8ClampedArray; coverage: number } | null {
  let minX = w, minY = h, maxX = -1, maxY = -1;
  let sumAlpha = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = alpha[y * w + x];
      sumAlpha += a;
      if (a > 24) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  const rawCoverage = sumAlpha / (w * h * 255);
  if (rawCoverage < MIN_COVERAGE || rawCoverage > MAX_COVERAGE) return null;

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  if (Math.max(bw / bh, bh / bw) > MAX_ASPECT_RATIO) return null;
  const pad = Math.max(2, Math.round(Math.min(w, h) * 0.06));
  const availW = w - pad * 2;
  const availH = h - pad * 2;
  const scale = Math.min(availW / bw, availH / bh);
  const drawW = bw * scale;
  const drawH = bh * scale;
  const ox = (w - drawW) / 2;
  const oy = (h - drawH) / 2;

  const out = new Uint8ClampedArray(w * h * 4);
  let outSum = 0;
  for (let dy = 0; dy < h; dy++) {
    const sy = (dy - oy) / scale + minY;
    if (sy < minY - 0.5 || sy > maxY + 0.5) continue;
    const y0 = Math.max(0, Math.min(h - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(h - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let dx = 0; dx < w; dx++) {
      const sx = (dx - ox) / scale + minX;
      if (sx < minX - 0.5 || sx > maxX + 0.5) continue;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(w - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));
      const a00 = alpha[y0 * w + x0], a10 = alpha[y0 * w + x1];
      const a01 = alpha[y1 * w + x0], a11 = alpha[y1 * w + x1];
      const a = Math.round(
        (a00 * (1 - fx) + a10 * fx) * (1 - fy) +
        (a01 * (1 - fx) + a11 * fx) * fy,
      );
      if (a <= 0) continue;
      const idx = (dy * w + dx) * 4;
      out[idx] = 255;
      out[idx + 1] = 255;
      out[idx + 2] = 255;
      out[idx + 3] = a;
      outSum += a;
    }
  }
  const finalCoverage = outSum / (w * h * 255);
  if (finalCoverage < MIN_COVERAGE || finalCoverage > MAX_COVERAGE) return null;
  return { rgba: out, coverage: finalCoverage };
}

// Convert decoded RGBA pixels (w x h) into a white-plus-alpha monochrome mask.
// Returns null if the resulting mask is nearly empty (< 3%) or nearly solid (> 85%).
export function buildMonochromeMask(rgba: Uint8ClampedArray, w: number, h: number): MaskResult | null {
  const n = w * h;
  if (n === 0 || rgba.length < n * 4) return null;

  let transparentCount = 0;
  let alphaSum = 0;
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    alphaSum += a;
    if (a < 235) transparentCount++;
  }

  // Sample the 4 corners (3x3 patches inset by 1px)
  const cornerPatches: [number, number][] = [
    [1, 1],
    [Math.max(0, w - 2), 1],
    [1, Math.max(0, h - 2)],
    [Math.max(0, w - 2), Math.max(0, h - 2)],
  ];
  const opaqueCornerColors: [number, number, number][] = [];
  for (const [cx, cy] of cornerPatches) {
    const idx = (cy * w + cx) * 4;
    if (rgba[idx + 3] >= 200) {
      opaqueCornerColors.push([rgba[idx], rgba[idx + 1], rgba[idx + 2]]);
    }
  }

  const hasTransparency = transparentCount / n >= 0.04 && opaqueCornerColors.length < 3;

  // Case 1: Image with real transparency (SVGs, transparent PNGs/WebPs/ICOs)
  if (hasTransparency) {
    const rawCoverage = alphaSum / (n * 255);
    // If alpha alone covers > 60% of the canvas (typical for a rounded-square or circular app badge
    // that has transparent corners and a colored plate holding a contrasting inner logo), try extracting
    // the inner logo shape by sampling the badge's outer ring fill color.
    if (rawCoverage > 0.60) {
      const ringSamples: [number, number, number][] = [];
      const steps = 32;
      const rx = w * 0.38, ry = h * 0.38, mx = w / 2, my = h / 2;
      for (let s = 0; s < steps; s++) {
        const ang = (s / steps) * Math.PI * 2;
        const px = Math.max(0, Math.min(w - 1, Math.round(mx + Math.cos(ang) * rx)));
        const py = Math.max(0, Math.min(h - 1, Math.round(my + Math.sin(ang) * ry)));
        const idx = (py * w + px) * 4;
        if (rgba[idx + 3] >= 220) ringSamples.push([rgba[idx], rgba[idx + 1], rgba[idx + 2]]);
      }
      if (ringSamples.length >= 16) {
        const [br, bg, bb] = medianRgb(ringSamples);
        // Verify ring is actually a fairly uniform plate color (at least 60% of ring samples near median)
        const uniformRing = ringSamples.filter(([r, g, b]) => colorDist(r, g, b, br, bg, bb) < 42).length;
        if (uniformRing / ringSamples.length >= 0.6) {
          const inner = new Uint8Array(n);
          for (let i = 0; i < n; i++) {
            const a = rgba[i * 4 + 3];
            if (a < 128) continue;
            const d = colorDist(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], br, bg, bb);
            inner[i] = Math.round((distToAlpha(d, 34, 72) * a) / 255);
          }
          const packed = normalizeAndPack(inner, w, h);
          if (packed) return { ...packed, width: w, height: h, mode: "badge-inner" };
        }
      }
    }

    // Standard transparent silhouette: alpha channel IS the mask
    const alpha = new Uint8Array(n);
    for (let i = 0; i < n; i++) alpha[i] = rgba[i * 4 + 3];
    const packed = normalizeAndPack(alpha, w, h);
    return packed ? { ...packed, width: w, height: h, mode: "alpha" } : null;
  }

  // Case 2: Opaque image (e.g. square favicon / apple-touch-icon): sample corners as background color.
  // Reject photos/landscapes whose corners do not share a uniform background color.
  const cornerAvgs: [number, number, number][] = [];
  for (const [cx, cy] of cornerPatches) {
    let rs = 0, gs = 0, bs = 0, cnt = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const x = Math.max(0, Math.min(w - 1, cx + dx));
        const y = Math.max(0, Math.min(h - 1, cy + dy));
        const idx = (y * w + x) * 4;
        if (rgba[idx + 3] >= 128) {
          rs += rgba[idx]; gs += rgba[idx + 1]; bs += rgba[idx + 2]; cnt++;
        }
      }
    }
    if (cnt > 0) cornerAvgs.push([Math.round(rs / cnt), Math.round(gs / cnt), Math.round(bs / cnt)]);
  }
  if (cornerAvgs.length < 3) return null;
  const [br, bg, bb] = medianRgb(cornerAvgs);
  const matchingCorners = cornerAvgs.filter(([r, g, b]) => colorDist(r, g, b, br, bg, bb) < 48).length;
  if (matchingCorners < 3) return null;
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    if (a < 16) continue;
    const d = colorDist(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], br, bg, bb);
    mask[i] = Math.round((distToAlpha(d, 28, 66) * a) / 255);
  }
  const packed = normalizeAndPack(mask, w, h);
  return packed ? { ...packed, width: w, height: h, mode: "opaque-bg" } : null;
}
// #endregion
