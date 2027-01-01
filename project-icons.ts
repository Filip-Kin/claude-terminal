// Custom and automatic project icons for the chat map.
// Automatic finder: checks ordered well-known paths (max depth 3, bounded, never walks the whole tree),
// caches per project root in memory and rescans in the background at most every 10 minutes.
// Overrides: one JSON file per user beside claude-app-map-places.json, with stored image copies beside it.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { dirname, extname, isAbsolute, join, normalize, resolve, sep } from "path";
import { homedir } from "os";
import { limiter } from "./map-run.ts";

export const MIN_ICON_BYTES = 100;
export const MAX_ICON_BYTES = 1024 * 1024; // 1 MB
export const RESCAN_MS = 10 * 60_000;
const UNUSED_MS = 30 * 60_000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const SCAN_CONCURRENCY = 4;
const MAX_DEPTH = 3;
const MAX_WALK_DIRS = 64;
const PROJECT_ID_MAX = 300;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".venv", "target"]);

export const MIME_BY_EXT: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
};

export type FoundIcon = {
  path: string;
  mtimeMs: number;
  size: number;
  ext: string;
  mime: string;
  hash: string;
};

export type IconOverride = {
  file?: string;
  emoji?: string;
};

export type OverridesMap = Record<string, IconOverride>;

export class IconError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// #region image sniffing and validation
export function sniffImage(bytes: Uint8Array): { ext: string; mime: string } | null {
  if (bytes.byteLength < 4) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return { ext: ".png", mime: "image/png" };
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: ".jpg", mime: "image/jpeg" };
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return { ext: ".webp", mime: "image/webp" };
  // ICO: 00 00 01 00
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return { ext: ".ico", mime: "image/x-icon" };
  }
  // SVG: text XML containing root <svg ...>
  const headLen = Math.min(bytes.byteLength, 4096);
  for (let i = 0; i < headLen; i++) if (bytes[i] === 0) return null;
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, headLen));
  const stripped = head
    .replace(/^\uFEFF/, "")
    .replace(/^(?:\s|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>)+/i, "");
  if (/^<svg(?:\s|>|\/)/i.test(stripped)) return { ext: ".svg", mime: "image/svg+xml" };
  return null;
}

export function normalizeProjectId(raw: string): string {
  const s = raw.trim();
  const id = s.startsWith("project:") ? s.slice("project:".length) : s;
  if (!id || id.length > PROJECT_ID_MAX || id.includes("\0") || /[\r\n]/.test(id)) {
    throw new IconError(400, "Bad project id");
  }
  return id;
}

export function projectIconUrl(circleId: string, v: string): string {
  return `/app/api/project-icon?project=${encodeURIComponent(circleId)}&v=${encodeURIComponent(v)}`;
}
// #endregion

// #region automatic project icon finder
const ASSET_DIRS = ["public", "static", "assets", "app", "src/assets", "web/public", "frontend/public", "app/public", "apps/web/public", "pwa", "img/favicon"] as const;
const WEB_NAMES = [
  "favicon.svg",
  "icon-512.png",
  "icon-192.png",
  "apple-touch-icon.png",
  "favicon.png",
  "favicon.ico",
  "icon.svg",
  "icon.png",
  "logo.svg",
  "logo.png",
] as const;
const MANIFEST_NAMES = ["manifest.json", "site.webmanifest", "manifest.webmanifest"] as const;
const ANDROID_DIRECT = [
  "res/mipmap-xxxhdpi/ic_launcher.png",
  "src/main/res/mipmap-xxxhdpi/ic_launcher.png",
  "app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
  "android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
] as const;

function insideRoot(realRoot: string, realTarget: string): boolean {
  return realTarget === realRoot || realTarget.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
}

function hashIcon(realPath: string, mtimeMs: number, size: number): string {
  return Bun.hash(`${realPath}\0${mtimeMs}\0${size}`).toString(16).slice(0, 12);
}

function checkCandidate(realRoot: string, candidatePath: string): FoundIcon | null {
  const ext = extname(candidatePath).toLowerCase();
  const mime = MIME_BY_EXT[ext];
  if (!mime) return null;
  let st;
  try { st = statSync(candidatePath); } catch { return null; }
  if (!st.isFile() || st.size < MIN_ICON_BYTES || st.size > MAX_ICON_BYTES) return null;
  let real: string;
  try { real = realpathSync(candidatePath); } catch { return null; }
  if (!insideRoot(realRoot, real)) return null;
  const realExt = extname(real).toLowerCase();
  const realMime = MIME_BY_EXT[realExt] ?? mime;
  return { path: real, mtimeMs: st.mtimeMs, size: st.size, ext: realExt || ext, mime: realMime, hash: hashIcon(real, st.mtimeMs, st.size) };
}

function safeDir(realRoot: string, dirPath: string): string | null {
  try { if (!statSync(dirPath).isDirectory()) return null; } catch { return null; }
  let real: string;
  try { real = realpathSync(dirPath); } catch { return null; }
  return insideRoot(realRoot, real) ? real : null;
}

function parseManifestSize(sizes: unknown, src: string): number {
  if (typeof sizes === "string") {
    if (/\bany\b/i.test(sizes)) return 1_000_000;
    let best = 0;
    for (const m of sizes.matchAll(/(\d+)\s*[xX×]\s*(\d+)/g)) {
      const area = Number(m[1]) * Number(m[2]);
      if (area > best) best = area;
    }
    if (best > 0) return best;
  }
  return src.toLowerCase().endsWith(".svg") ? 1_000_000 : 1;
}

// Safely resolve a manifest icon `src` strictly inside `realRoot`.
// Refuses URLs, absolute filesystem paths, `..` escapes, and symlinks leaving `realRoot`.
function resolveManifestIcon(realRoot: string, manifestDir: string, rawSrc: string): FoundIcon | null {
  const clean = rawSrc.trim().split(/[?#]/)[0];
  if (!clean || clean.includes("\0")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean) || clean.startsWith("//")) return null;
  // Absolute filesystem paths (e.g. /etc/passwd, /tmp/x.png, or /root/...) are refused;
  // web-root-relative paths (e.g. /icon-512.png, /icons/app.png) are resolved ONLY inside manifestDir / realRoot,
  // never against the OS filesystem root, and any path matching the project's own absolute root is refused.
  if (clean.startsWith("/")) {
    if (clean === realRoot || clean.startsWith(realRoot + "/")) return null;
    const rel = clean.replace(/^\/+/, "");
    const norm = normalize(rel);
    if (!norm || norm === "." || norm.startsWith("..") || isAbsolute(norm)) return null;
    // Try manifestDir first (typical for public/manifest.json with "/icon-512.png"), then realRoot.
    const fromManifest = resolve(manifestDir, norm);
    if (insideRoot(realRoot, fromManifest)) {
      const a = checkCandidate(realRoot, fromManifest);
      if (a) return a;
    }
    if (manifestDir !== realRoot) {
      const fromRoot = resolve(realRoot, norm);
      if (insideRoot(realRoot, fromRoot)) return checkCandidate(realRoot, fromRoot);
    }
    return null;
  }
  const resolved = resolve(manifestDir, clean);
  if (!insideRoot(realRoot, resolved)) return null;
  return checkCandidate(realRoot, resolved);
}

function findInManifest(realRoot: string, manifestPath: string): FoundIcon | null {
  let st;
  try { st = statSync(manifestPath); } catch { return null; }
  if (!st.isFile() || st.size === 0 || st.size > MAX_MANIFEST_BYTES) return null;
  let real: string;
  try { real = realpathSync(manifestPath); } catch { return null; }
  if (!insideRoot(realRoot, real)) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(real, "utf8")); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { icons?: unknown }).icons)) return null;
  const manifestDir = dirname(real);
  const icons = (parsed as { icons: unknown[] }).icons
    .filter((i): i is { src: string; sizes?: string } => !!i && typeof i === "object" && typeof (i as { src?: unknown }).src === "string")
    .map((i) => ({ src: i.src, score: parseManifestSize(i.sizes, i.src) }))
    .sort((a, b) => b.score - a.score);
  for (const entry of icons) {
    const found = resolveManifestIcon(realRoot, manifestDir, entry.src);
    if (found) return found;
  }
  return null;
}

function largestAppIconPng(realRoot: string, appiconsetDir: string): FoundIcon | null {
  const realDir = safeDir(realRoot, appiconsetDir);
  if (!realDir) return null;
  let entries: string[];
  try { entries = readdirSync(realDir); } catch { return null; }
  // Prefer pixel size declared in Contents.json when present; fall back to file byte size.
  const declared = new Map<string, number>();
  try {
    const cPath = join(realDir, "Contents.json");
    const cReal = realpathSync(cPath);
    if (insideRoot(realRoot, cReal) && statSync(cReal).size <= MAX_MANIFEST_BYTES) {
      const json = JSON.parse(readFileSync(cReal, "utf8")) as { images?: { filename?: string; size?: string; scale?: string }[] };
      for (const img of json.images ?? []) {
        if (!img.filename) continue;
        const m = /^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/.exec(img.size ?? "");
        const scale = Number((img.scale ?? "1x").replace(/x$/i, "")) || 1;
        if (m) declared.set(img.filename, Number(m[1]) * Number(m[2]) * scale * scale);
      }
    }
  } catch { /* optional Contents.json */ }
  let best: { icon: FoundIcon; score: number } | null = null;
  for (const name of entries) {
    if (!name.toLowerCase().endsWith(".png")) continue;
    const icon = checkCandidate(realRoot, join(realDir, name));
    if (!icon) continue;
    const score = declared.get(name) ?? icon.size;
    if (!best || score > best.score) best = { icon, score };
  }
  return best?.icon ?? null;
}

// Shallow bounded walk (max depth 3, max MAX_WALK_DIRS dirs) looking only for Android mipmap-xxxhdpi and iOS AppIcon.appiconset.
function walkMobileIcons(realRoot: string): { android: FoundIcon | null; ios: FoundIcon | null } {
  let android: FoundIcon | null = null;
  let ios: FoundIcon | null = null;
  let visited = 0;

  const visit = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || visited >= MAX_WALK_DIRS || (android && ios)) return;
    visited++;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (visited >= MAX_WALK_DIRS || (android && ios)) return;
      if (!ent.isDirectory()) continue;
      const name = ent.name;
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
      const child = join(dir, name);
      if (name === "mipmap-xxxhdpi" && !android) {
        android = checkCandidate(realRoot, join(child, "ic_launcher.png"));
        continue;
      }
      if (name === "AppIcon.appiconset" && !ios) {
        ios = largestAppIconPng(realRoot, child);
        continue;
      }
      if (depth < MAX_DEPTH) visit(child, depth + 1);
    }
  };
  visit(realRoot, 1);
  return { android, ios };
}

export function findProjectIcon(root: string): FoundIcon | null {
  const realRoot = realpathSync(root);
  if (!statSync(realRoot).isDirectory()) return null;

  // 1. Explicit project dotfile override at root
  for (const name of [".claude-icon.svg", ".claude-icon.png", ".claude-icon.webp", ".claude-icon.jpg"]) {
    const hit = checkCandidate(realRoot, join(realRoot, name));
    if (hit) return hit;
  }

  // 2. Root icon / logo
  for (const name of ["icon.svg", "icon.png", "logo.svg", "logo.png"]) {
    const hit = checkCandidate(realRoot, join(realRoot, name));
    if (hit) return hit;
  }

  // 3 & 4. public/, static/, assets/, app/, src/assets/, web/public/, frontend/public/
  const existingAssetDirs: string[] = [];
  for (const relDir of ASSET_DIRS) {
    const dir = safeDir(realRoot, join(realRoot, relDir));
    if (!dir) continue;
    existingAssetDirs.push(dir);
    for (const name of WEB_NAMES) {
      const hit = checkCandidate(realRoot, join(dir, name));
      if (hit) return hit;
    }
  }

  // 5. Web manifest's largest icon (root + existing asset dirs)
  for (const dir of [realRoot, ...existingAssetDirs]) {
    for (const mName of MANIFEST_NAMES) {
      const hit = findInManifest(realRoot, join(dir, mName));
      if (hit) return hit;
    }
  }

  // 6. Android mipmap-xxxhdpi/ic_launcher.png (direct standard paths + bounded depth-3 scan)
  for (const rel of ANDROID_DIRECT) {
    const hit = checkCandidate(realRoot, join(realRoot, rel));
    if (hit) return hit;
  }
  const mobile = walkMobileIcons(realRoot);
  if (mobile.android) return mobile.android;

  // 7. iOS AppIcon.appiconset largest png (depth-3 scan + standard ios/<App>/*.xcassets)
  if (mobile.ios) return mobile.ios;
  const iosDir = safeDir(realRoot, join(realRoot, "ios"));
  if (iosDir) {
    try {
      for (const ent of readdirSync(iosDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
        for (const xc of ["Assets.xcassets", "Images.xcassets"]) {
          const hit = largestAppIconPng(realRoot, join(iosDir, ent.name, xc, "AppIcon.appiconset"));
          if (hit) return hit;
        }
      }
    } catch { /* unreadable ios dir */ }
  }

  return null;
}
// #endregion

// #region background cache store (mirrors map-git.ts repoStore)
type CacheEntry = {
  at: number;
  used: number;
  icon: FoundIcon | null | undefined;
  busy: Promise<void> | null;
  loggedErr: boolean;
};

export function projectIconStore(clock: () => number = Date.now, finder: (root: string) => FoundIcon | null = findProjectIcon) {
  const pool = limiter(SCAN_CONCURRENCY);
  const cache = new Map<string, CacheEntry>();

  const scan = async (root: string, entry: CacheEntry) => {
    try {
      entry.icon = await pool(async () => finder(root));
      entry.loggedErr = false;
    } catch (e) {
      entry.icon = null;
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && !entry.loggedErr) {
        entry.loggedErr = true;
        console.error("[project-icons]", root, e instanceof Error ? e.message : String(e));
      }
    } finally {
      entry.at = clock();
      entry.busy = null;
    }
  };

  // Non-blocking read for chat-map polls: returns whatever is cached and schedules a background scan when stale.
  const read = (root: string): FoundIcon | null | undefined => {
    const now = clock();
    for (const [k, old] of cache) if (!old.busy && now - old.used > UNUSED_MS) cache.delete(k);
    let entry = cache.get(root);
    if (!entry) {
      entry = { at: -Infinity, used: now, icon: undefined, busy: null, loggedErr: false };
      cache.set(root, entry);
    }
    entry.used = now;
    if (!entry.busy && now - entry.at >= RESCAN_MS) {
      entry.busy = new Promise<void>((go) => setTimeout(go, 0)).then(() => scan(root, entry!));
    }
    return entry.icon;
  };

  // Synchronous/awaited resolution for serving GET /app/api/project-icon when cache is cold.
  const resolveNow = async (root: string): Promise<FoundIcon | null> => {
    const hit = read(root);
    const entry = cache.get(root);
    if (hit !== undefined) return hit;
    if (entry?.busy) await entry.busy;
    return cache.get(root)?.icon ?? null;
  };

  return {
    read,
    peek: (root: string): FoundIcon | null | undefined => cache.get(root)?.icon,
    resolveNow,
    settled: (root: string): Promise<void> => cache.get(root)?.busy ?? Promise.resolve(),
    invalidate: (root: string): void => { cache.delete(root); },
  };
}
export type ProjectIconStore = ReturnType<typeof projectIconStore>;
// #endregion

// #region per-user overrides store (atomic JSON + stored image copies)
export const projectIconsFile = (readsOrMcpFile: string): string =>
  join(dirname(readsOrMcpFile), "claude-app-project-icons.json");

export const projectIconsDir = (file: string): string =>
  join(dirname(file), "claude-app-project-icons");

const overrideCache = new Map<string, { key: string; data: OverridesMap }>();

export function readOverrides(file: string): OverridesMap {
  if (!file) return {};
  try {
    const st = statSync(file);
    const key = `${st.mtimeMs} ${st.size}`;
    const hit = overrideCache.get(file);
    if (hit?.key === key) return hit.data;
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    const data: OverridesMap = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const o = v as Record<string, unknown>;
        const entry: IconOverride = {};
        if (typeof o.file === "string" && o.file && !o.file.includes("/") && !o.file.includes("\\") && !o.file.includes("..")) {
          entry.file = o.file;
        }
        if (typeof o.emoji === "string" && o.emoji.trim()) entry.emoji = o.emoji.trim();
        if (entry.file || entry.emoji) data[k] = entry;
      }
    }
    overrideCache.set(file, { key, data });
    return data;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[project-icons] overrides not read:", file, e instanceof Error ? e.message : String(e));
    }
    overrideCache.delete(file);
    return {};
  }
}

function saveOverrides(file: string, data: OverridesMap): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
  try {
    const st = statSync(file);
    overrideCache.set(file, { key: `${st.mtimeMs} ${st.size}`, data });
  } catch {
    overrideCache.delete(file);
  }
}

function removeStoredFileIfUnused(file: string, data: OverridesMap, oldName: string | undefined): void {
  if (!oldName) return;
  if (Object.values(data).some((v) => v.file === oldName)) return;
  try { unlinkSync(join(projectIconsDir(file), oldName)); } catch { /* already gone */ }
}

function versionOfStoredFile(name: string, absPath: string): string | null {
  let st;
  try { st = statSync(absPath); } catch { return null; }
  if (!st.isFile() || st.size === 0 || st.size > MAX_ICON_BYTES) return null;
  const m = /-([0-9a-f]{8,16})\.[a-z]+$/i.exec(name);
  return m ? m[1] : Bun.hash(`${absPath}\0${st.mtimeMs}\0${st.size}`).toString(16).slice(0, 12);
}

export function setProjectIconImage(
  file: string,
  project: string,
  bytes: Uint8Array,
): { project: string; image: string; v: string; mime: string } {
  const circleId = normalizeProjectId(project);
  if (bytes.byteLength === 0) throw new IconError(400, "Icon not saved: empty file");
  if (bytes.byteLength > MAX_ICON_BYTES) throw new IconError(413, "Icon not saved: file over 1 MB");
  const kind = sniffImage(bytes);
  if (!kind) throw new IconError(400, "Icon not saved: unsupported image type");

  const dir = projectIconsDir(file);
  mkdirSync(dir, { recursive: true });
  const v = Bun.hash(bytes).toString(16).slice(0, 12);
  const name = `${Bun.hash(circleId).toString(16).slice(0, 8)}-${v}${kind.ext}`;
  const dest = join(dir, name);
  const tmp = dest + ".tmp";
  writeFileSync(tmp, bytes, { mode: 0o600 });
  renameSync(tmp, dest);

  const data = { ...readOverrides(file) };
  const prev = data[circleId]?.file;
  data[circleId] = { file: name };
  saveOverrides(file, data);
  if (prev && prev !== name) removeStoredFileIfUnused(file, data, prev);
  return { project: circleId, image: projectIconUrl(circleId, v), v, mime: kind.mime };
}

export function setProjectIconEmoji(file: string, project: string, rawEmoji: string): { project: string; emoji: string } {
  const circleId = normalizeProjectId(project);
  const emoji = rawEmoji.trim();
  if (!emoji || emoji.length > 16 || /[\x00-\x1f\x7f<>]/.test(emoji)) {
    throw new IconError(400, "Icon not saved: not an emoji");
  }
  const data = { ...readOverrides(file) };
  const prev = data[circleId]?.file;
  data[circleId] = { emoji };
  saveOverrides(file, data);
  removeStoredFileIfUnused(file, data, prev);
  return { project: circleId, emoji };
}

export function clearProjectIcon(file: string, project: string): { project: string; cleared: boolean } {
  const circleId = normalizeProjectId(project);
  const data = { ...readOverrides(file) };
  const had = Object.hasOwn(data, circleId);
  const prev = data[circleId]?.file;
  if (had) {
    delete data[circleId];
    saveOverrides(file, data);
    removeStoredFileIfUnused(file, data, prev);
  }
  return { project: circleId, cleared: had };
}

export function setProjectIconFromPath(
  file: string,
  project: string,
  rawPath: string,
  cwd: string,
): { project: string; image: string; v: string; mime: string } {
  const expanded = /^~(\/|$)/.test(rawPath.trim())
    ? join(process.env.HOME || homedir(), rawPath.trim().slice(1))
    : rawPath.trim();
  if (!expanded || expanded.includes("\0")) throw new IconError(400, "Icon not saved: path missing");
  const abs = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  let st;
  try { st = statSync(abs); } catch { throw new IconError(404, "Icon not saved: file not found"); }
  if (!st.isFile()) throw new IconError(400, "Icon not saved: not a file");
  if (st.size === 0) throw new IconError(400, "Icon not saved: empty file");
  if (st.size > MAX_ICON_BYTES) throw new IconError(413, "Icon not saved: file over 1 MB");
  const bytes = new Uint8Array(readFileSync(abs));
  return setProjectIconImage(file, project, bytes);
}

// Fields added to each `kind: "project"` MapObject in chatMap(). Never blocks.
export function projectIconFields(
  store: ProjectIconStore,
  overridesFile: string,
  circleId: string,
  root: string | null,
): { image?: string; emoji?: string } {
  const over = readOverrides(overridesFile)[circleId];
  if (over?.emoji) return { emoji: over.emoji };
  if (over?.file) {
    const abs = join(projectIconsDir(overridesFile), over.file);
    const v = versionOfStoredFile(over.file, abs);
    if (v) return { image: projectIconUrl(circleId, v) };
  }
  if (!root) return {};
  const auto = store.read(root);
  if (auto) return { image: projectIconUrl(circleId, auto.hash) };
  return {};
}
// #endregion

// #region HTTP routes
async function readBoundedBody(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) throw new IconError(413, "Icon not saved: file over 1 MB");
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

function serveIconBytes(bytes: Uint8Array, mime: string, cors: Record<string, string>): Response {
  const headers: Record<string, string> = {
    ...cors,
    "Content-Type": mime,
    "Cache-Control": "private, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
  };
  if (mime === "image/svg+xml") headers["Content-Security-Policy"] = "sandbox";
  return new Response(bytes, { status: 200, headers });
}

export interface ProjectIconRouteOpts {
  store: ProjectIconStore;
  overridesFile: string;
  resolveRoot: (circleId: string) => string | null;
  cors: Record<string, string>;
  onChange?: () => void;
}

export async function handleProjectIconRoute(
  req: Request,
  path: string,
  opts: ProjectIconRouteOpts,
): Promise<Response | null> {
  const json = (o: unknown, status = 200) =>
    new Response(JSON.stringify(o), { status, headers: { ...opts.cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

  if (req.method === "GET" && path === "/app/api/project-icon") {
    const q = new URL(req.url).searchParams;
    const rawProject = q.get("project") ?? "";
    let circleId: string;
    try { circleId = normalizeProjectId(rawProject); }
    catch (e) { return json({ error: (e as Error).message }, e instanceof IconError ? e.status : 400); }

    const over = readOverrides(opts.overridesFile)[circleId];
    if (over?.emoji) return new Response("Not Found", { status: 404, headers: opts.cors });
    if (over?.file) {
      const dir = projectIconsDir(opts.overridesFile);
      const target = join(dir, over.file);
      try {
        const realDir = realpathSync(dir);
        const realFile = realpathSync(target);
        if (!insideRoot(realDir, realFile)) return new Response("Not Found", { status: 404, headers: opts.cors });
        const st = statSync(realFile);
        if (!st.isFile() || st.size === 0 || st.size > MAX_ICON_BYTES) return new Response("Not Found", { status: 404, headers: opts.cors });
        const bytes = new Uint8Array(readFileSync(realFile));
        const mime = MIME_BY_EXT[extname(realFile).toLowerCase()] ?? sniffImage(bytes)?.mime ?? "application/octet-stream";
        return serveIconBytes(bytes, mime, opts.cors);
      } catch {
        return new Response("Not Found", { status: 404, headers: opts.cors });
      }
    }

    const root = opts.resolveRoot(circleId);
    if (!root) return new Response("Not Found", { status: 404, headers: opts.cors });
    const found = await opts.store.resolveNow(root);
    if (!found) return new Response("Not Found", { status: 404, headers: opts.cors });
    try {
      const realRoot = realpathSync(root);
      const realFile = realpathSync(found.path);
      if (!insideRoot(realRoot, realFile)) return new Response("Not Found", { status: 404, headers: opts.cors });
      const st = statSync(realFile);
      if (!st.isFile() || st.size < MIN_ICON_BYTES || st.size > MAX_ICON_BYTES) {
        opts.store.invalidate(root);
        return new Response("Not Found", { status: 404, headers: opts.cors });
      }
      const bytes = new Uint8Array(readFileSync(realFile));
      return serveIconBytes(bytes, found.mime, opts.cors);
    } catch {
      opts.store.invalidate(root);
      return new Response("Not Found", { status: 404, headers: opts.cors });
    }
  }

  if (req.method === "POST" && path === "/app/api/project-icon/clear") {
    try {
      const q = new URL(req.url).searchParams;
      let rawProject = q.get("project") ?? "";
      if (!rawProject) {
        const body = await req.json().catch(() => null) as { project?: unknown } | null;
        if (typeof body?.project === "string") rawProject = body.project;
      }
      const res = clearProjectIcon(opts.overridesFile, rawProject);
      opts.onChange?.();
      return json({ ok: true, ...res });
    } catch (e) {
      const status = e instanceof IconError ? e.status : 400;
      return json({ error: e instanceof Error ? e.message : "Icon not cleared" }, status);
    }
  }

  if (req.method === "POST" && path === "/app/api/project-icon") {
    try {
      const q = new URL(req.url).searchParams;
      const ct = (req.headers.get("content-type") ?? "").toLowerCase();
      const len = req.headers.get("content-length");

      if (ct.includes("application/json")) {
        const body = await req.json().catch(() => null) as { project?: unknown; emoji?: unknown } | null;
        const rawProject = q.get("project") ?? (typeof body?.project === "string" ? body.project : "");
        if (typeof body?.emoji !== "string") throw new IconError(400, "Icon not saved: emoji missing");
        const res = setProjectIconEmoji(opts.overridesFile, rawProject, body.emoji);
        opts.onChange?.();
        return json({ ok: true, ...res });
      }

      if (ct.startsWith("multipart/form-data")) {
        if (len !== null && Number(len) > MAX_ICON_BYTES + 65_536) {
          throw new IconError(413, "Icon not saved: file over 1 MB");
        }
        const form = await req.formData();
        const formProject = form.get("project");
        const rawProject = q.get("project") ?? (typeof formProject === "string" ? formProject : "");
        let blob: Blob | null = null;
        const named = form.get("file");
        if (named instanceof Blob) blob = named;
        else {
          for (const v of form.values()) if (v instanceof Blob) { blob = v; break; }
        }
        if (!blob) throw new IconError(400, "Icon not saved: file missing");
        if (blob.size > MAX_ICON_BYTES) throw new IconError(413, "Icon not saved: file over 1 MB");
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const res = setProjectIconImage(opts.overridesFile, rawProject, bytes);
        opts.onChange?.();
        return json({ ok: true, ...res });
      }

      // Raw body upload (same style as /app/api/upload)
      if (len !== null && Number(len) > MAX_ICON_BYTES) {
        throw new IconError(413, "Icon not saved: file over 1 MB");
      }
      const rawProject = q.get("project") ?? "";
      normalizeProjectId(rawProject); // validate before reading body
      const bytes = await readBoundedBody(req.body, MAX_ICON_BYTES);
      const res = setProjectIconImage(opts.overridesFile, rawProject, bytes);
      opts.onChange?.();
      return json({ ok: true, ...res });
    } catch (e) {
      if (e instanceof IconError) return json({ error: e.message }, e.status);
      console.error("[project-icons] upload failed:", e);
      return json({ error: "Icon not saved" }, 500);
    }
  }

  return null;
}
// #endregion

// #region MCP tool host bridge (wired by app-server.ts, called by app-runner.ts app-ui)
export type SetProjectIconArgs = {
  project?: string;
  path?: string;
  emoji?: string;
  clear?: boolean;
};

export interface ProjectIconsHost {
  setIcon: (
    conversationId: string,
    cwd: string,
    args: SetProjectIconArgs,
  ) => Promise<{ ok: true; text: string } | { error: string }>;
}

let host: ProjectIconsHost | null = null;
export const setProjectIconsHost = (h: ProjectIconsHost): void => { host = h; };
export const projectIconsHost = (): ProjectIconsHost | null => host;
export const dropProjectIconsHost = (): void => { host = null; };
// #endregion
