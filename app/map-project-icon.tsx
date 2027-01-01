// Monochrome project icon renderer: loads the project's icon lazily, builds a 128px alpha silhouette
// mask once per URL (cached in memory), and tints it with `currentColor` (`var(--tint)`).
// While loading, on error, or when the mask is unusable (< 3% or > 85% covered), draws the generic glyph.
import React, { useEffect, useRef, useState } from "react";
import { Glyph } from "./map-icons";
import { buildMonochromeMask, MASK_SIZE } from "./map-icon-mask";

const CACHE_MAX = 250;

// #region decode-and-mask-once URL cache
type Status = "loading" | "ready" | "unusable";
type Entry = { status: Status; maskUrl?: string; listeners: Set<() => void> };
const maskCache = new Map<string, Entry>();

export function cachedIconStatus(url: string): Status | undefined {
  return maskCache.get(url)?.status;
}

export function clearIconCache(): void {
  maskCache.clear();
}

function rasterizeToMaskUrl(img: HTMLImageElement): string | null {
  const nw = img.naturalWidth || MASK_SIZE;
  const nh = img.naturalHeight || MASK_SIZE;
  if (nw <= 0 || nh <= 0) return null;

  const canvas = document.createElement("canvas");
  canvas.width = MASK_SIZE;
  canvas.height = MASK_SIZE;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  // Aspect-preserving contain draw centered in MASK_SIZE x MASK_SIZE
  const scale = Math.min(MASK_SIZE / nw, MASK_SIZE / nh);
  const dw = nw * scale;
  const dh = nh * scale;
  const dx = (MASK_SIZE - dw) / 2;
  const dy = (MASK_SIZE - dh) / 2;
  ctx.clearRect(0, 0, MASK_SIZE, MASK_SIZE);
  ctx.drawImage(img, dx, dy, dw, dh);

  let data: ImageData;
  try {
    data = ctx.getImageData(0, 0, MASK_SIZE, MASK_SIZE);
  } catch (e) {
    console.warn("[project-icons] canvas read failed:", e);
    return null;
  }

  const masked = buildMonochromeMask(data.data, MASK_SIZE, MASK_SIZE);
  if (!masked) return null;

  const out = new ImageData(masked.rgba, masked.width, masked.height);
  ctx.putImageData(out, 0, 0);
  return canvas.toDataURL("image/png");
}

function loadIconMask(url: string): Entry {
  const existing = maskCache.get(url);
  if (existing) return existing;
  if (maskCache.size >= CACHE_MAX) {
    const oldest = maskCache.keys().next().value;
    if (oldest) maskCache.delete(oldest);
  }
  const entry: Entry = { status: "loading", listeners: new Set() };
  maskCache.set(url, entry);

  const finish = (maskUrl: string | null) => {
    if (entry.status !== "loading") return;
    if (maskUrl) {
      entry.status = "ready";
      entry.maskUrl = maskUrl;
    } else {
      entry.status = "unusable";
    }
    const pending = [...entry.listeners];
    entry.listeners.clear();
    for (const fn of pending) fn();
  };

  if (typeof Image === "undefined" || typeof document === "undefined") return entry;
  const img = new Image();
  img.decoding = "async";
  const process = () => {
    try {
      finish(rasterizeToMaskUrl(img));
    } catch (e) {
      console.warn("[project-icons] mask failed:", url, e);
      finish(null);
    }
  };
  img.onload = () => {
    if (typeof img.decode === "function") {
      img.decode().then(process, process);
    } else {
      process();
    }
  };
  img.onerror = () => {
    console.warn("[project-icons] image failed:", url);
    finish(null);
  };
  img.src = url;
  if (img.complete && img.naturalWidth > 0) {
    if (typeof img.decode === "function") {
      img.decode().then(process, process);
    } else {
      process();
    }
  }
  return entry;
}
// #endregion

// #region ProjectIcon component
export function ProjectIcon({ image, fallback }: { image?: string; fallback: string }) {
  const hit0 = image ? maskCache.get(image) : undefined;
  const [state, setState] = useState<{ status: Status; maskUrl?: string }>(() => ({
    status: hit0?.status ?? "loading",
    maskUrl: hit0?.maskUrl,
  }));
  const probeRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!image) return;
    const hit = maskCache.get(image);
    if (hit && hit.status !== "loading") {
      setState({ status: hit.status, maskUrl: hit.maskUrl });
      return;
    }
    setState({ status: "loading" });
    let dead = false;
    let entry: Entry | null = null;
    const onDone = () => {
      if (!dead && entry) setState({ status: entry.status, maskUrl: entry.maskUrl });
    };
    const begin = () => {
      if (dead || entry) return;
      entry = loadIconMask(image);
      if (entry.status !== "loading") {
        setState({ status: entry.status, maskUrl: entry.maskUrl });
      } else {
        entry.listeners.add(onDone);
      }
    };

    const el = probeRef.current;
    if (typeof IntersectionObserver !== "undefined" && el) {
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            io.disconnect();
            begin();
          }
        },
        { rootMargin: "160px" },
      );
      io.observe(el);
      return () => {
        dead = true;
        io.disconnect();
        entry?.listeners.delete(onDone);
      };
    }
    if (typeof Image !== "undefined") begin();
    return () => {
      dead = true;
      entry?.listeners.delete(onDone);
    };
  }, [image]);

  if (image && state.status === "ready" && state.maskUrl) {
    return (
      <span
        className="cm-icon-mask"
        style={{ WebkitMaskImage: `url("${state.maskUrl}")`, maskImage: `url("${state.maskUrl}")` }}
        aria-hidden="true"
      />
    );
  }
  if (image && state.status === "loading") {
    return (
      <span ref={probeRef} className="cm-icon-probe">
        <Glyph name={fallback} />
      </span>
    );
  }
  return <Glyph name={fallback} />;
}
// #endregion
