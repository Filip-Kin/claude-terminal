// Project custom icon renderer (lazy load, decode-once URL cache, zero-flicker fallback to generic glyph)
// and drag-and-drop image upload onto project hubs.
import React, { useEffect, useRef, useState } from "react";
import { Glyph } from "./map-icons";

const MAX_ICON_BYTES = 1024 * 1024;
const CACHE_MAX = 250;
const ERROR_CLEAR_MS = 5000;
const ALLOWED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);
const ALLOWED_EXT = /\.(?:png|jpe?g|webp|svg|ico)$/i;

// #region decode-once URL cache
type Status = "loading" | "ready" | "error";
type Entry = { status: Status; img?: HTMLImageElement; listeners: Set<() => void> };
const imageCache = new Map<string, Entry>();

export function cachedIconStatus(url: string): Status | undefined {
  return imageCache.get(url)?.status;
}

export function clearIconCache(): void {
  imageCache.clear();
}

function loadIconImage(url: string): Entry {
  const existing = imageCache.get(url);
  if (existing) return existing;
  if (imageCache.size >= CACHE_MAX) {
    const oldest = imageCache.keys().next().value;
    if (oldest) imageCache.delete(oldest);
  }
  const entry: Entry = { status: "loading", listeners: new Set() };
  imageCache.set(url, entry);

  const finish = (ok: boolean) => {
    if (entry.status !== "loading") return;
    entry.status = ok ? "ready" : "error";
    if (!ok) {
      console.warn("[project-icons] image failed:", url);
      entry.img = undefined;
    }
    const pending = [...entry.listeners];
    entry.listeners.clear();
    for (const fn of pending) fn();
  };

  if (typeof Image === "undefined") return entry;
  const img = new Image();
  img.decoding = "async";
  entry.img = img;
  img.onload = () => {
    if (typeof img.decode === "function") {
      img.decode().then(() => finish(true), () => finish(img.naturalWidth > 0));
    } else {
      finish(true);
    }
  };
  img.onerror = () => finish(false);
  img.src = url;
  if (img.complete && img.naturalWidth > 0) {
    if (typeof img.decode === "function") {
      img.decode().then(() => finish(true), () => finish(true));
    } else {
      finish(true);
    }
  }
  return entry;
}
// #endregion

// #region ProjectIcon component
export function ProjectIcon({ image, emoji, fallback }: { image?: string; emoji?: string; fallback: string }) {
  const [status, setStatus] = useState<Status>(() => (image ? imageCache.get(image)?.status ?? "loading" : "loading"));
  const probeRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!image) return;
    const hit = imageCache.get(image);
    if (hit?.status === "ready" || hit?.status === "error") {
      setStatus(hit.status);
      return;
    }
    setStatus("loading");
    let dead = false;
    let entry: Entry | null = null;
    const onDone = () => {
      if (!dead && entry) setStatus(entry.status);
    };
    const begin = () => {
      if (dead || entry) return;
      entry = loadIconImage(image);
      if (entry.status !== "loading") {
        setStatus(entry.status);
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

  if (image) {
    if (status === "ready") {
      return (
        <span className="cm-icon-plate">
          <img className="cm-icon-img" src={image} alt="" draggable={false} decoding="async" />
        </span>
      );
    }
    return (
      <span ref={probeRef} className="cm-icon-probe">
        <Glyph name={fallback} />
      </span>
    );
  }
  if (emoji) {
    return <span className="cm-emoji" aria-hidden="true">{emoji}</span>;
  }
  return <Glyph name={fallback} />;
}
// #endregion

// #region drag-and-drop project icon upload
export function validateDroppedIcon(file: Pick<File, "name" | "size" | "type">): string | null {
  if (file.size === 0) return "Icon not saved: empty file";
  if (file.size > MAX_ICON_BYTES) return "Icon not saved: file over 1 MB";
  const mime = (file.type || "").toLowerCase();
  if (mime && ALLOWED_MIME.has(mime)) return null;
  if (!mime && ALLOWED_EXT.test(file.name || "")) return null;
  if (ALLOWED_EXT.test(file.name || "")) return null;
  return "Icon not saved: unsupported image type";
}

function projectSlotUnder(target: EventTarget | null): { slot: Element; projectId: string } | null {
  const el = target instanceof Element ? target : null;
  if (!el || el.closest(".cm-composer")) return null;
  const slot = el.closest(".cm-slot");
  if (!slot || slot.querySelector("[data-chat]") || !slot.querySelector(".cm-hub")) return null;
  const id = slot.getAttribute("data-id") ?? "";
  if (!id.startsWith("project:")) return null;
  return { slot, projectId: id.slice("project:".length) };
}

export function useProjectIconDrop(
  stageRef: React.RefObject<HTMLElement | null>,
  onUploaded: () => void,
): string | null {
  const [error, setError] = useState<string | null>(null);
  const uploadedRef = useRef(onUploaded);
  uploadedRef.current = onUploaded;
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const showError = (msg: string) => {
    setError(msg);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setError(null), ERROR_CLEAR_MS);
  };

  useEffect(() => () => clearTimeout(timerRef.current), []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let lit: Element | null = null;
    const light = (el: Element | null) => {
      if (el === lit) return;
      lit?.classList.remove("cm-icon-drop");
      el?.classList.add("cm-icon-drop");
      lit = el;
    };
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) { light(null); return; }
      const hit = projectSlotUnder(e.target);
      light(hit?.slot ?? null);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };

    const onDrop = (e: DragEvent) => {
      const hit = hasFiles(e) ? projectSlotUnder(e.target) : null;
      light(null);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      const err = validateDroppedIcon(file);
      if (err) { showError(err); return; }
      void (async () => {
        try {
          const r = await fetch(`/app/api/project-icon?project=${encodeURIComponent(hit.projectId)}`, {
            method: "POST",
            headers: file.type ? { "Content-Type": file.type } : undefined,
            body: file,
          });
          if (!r.ok) {
            let msg = "Icon not saved";
            try {
              const j = (await r.json()) as { error?: unknown };
              if (typeof j?.error === "string" && j.error) msg = j.error;
            } catch { /* non-JSON error */ }
            console.error("[project-icons] upload failed:", hit.projectId, r.status, msg);
            showError(msg);
            return;
          }
          setError(null);
          uploadedRef.current();
        } catch (ex) {
          console.error("[project-icons] upload failed:", hit.projectId, ex);
          showError("Icon not saved");
        }
      })();
    };

    const onLeave = (e: DragEvent) => {
      if (!e.relatedTarget || (e.relatedTarget instanceof Node && !stage.contains(e.relatedTarget))) light(null);
    };

    stage.addEventListener("dragover", onOver);
    stage.addEventListener("drop", onDrop);
    stage.addEventListener("dragleave", onLeave);
    return () => {
      light(null);
      stage.removeEventListener("dragover", onOver);
      stage.removeEventListener("drop", onDrop);
      stage.removeEventListener("dragleave", onLeave);
    };
  }, [stageRef]);

  return error;
}
// #endregion
