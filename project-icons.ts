// Custom and automatic project icons + project colors for the chat map.
// Automatic finder: checks ordered well-known paths (max depth 3, bounded, never walks the whole tree),
// async, one project at a time with a time limit, cached per root and rescanned at most every 10 minutes.
// A scan that ran out of time or failed changes nothing: the last good answer stays (also on disk, over a restart)
// and the scan is tried again with a longer limit.
// Looks: per user, beside claude-app-map-places.json: overrides (with stored image copies) and what the map
// made of each image (mask result). Loaded once, then answered from memory.
// Writers: the chat MCP tool `set_project_look` and the map's mask result report.
import { mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "fs/promises";
import { dirname, extname, isAbsolute, join, normalize, resolve, sep } from "path";
import { homedir } from "os";
import { createHash } from "crypto";
import { limiter } from "./map-run.ts";
import { MAX_INLINE_SVG_BYTES, rebuildSvg, SvgError } from "./project-icon-svg.ts";
import { normalizeProjectColor, PROJECT_COLORS } from "./app/map-icon-mask.ts";

export { MAX_INLINE_SVG_BYTES, normalizeProjectColor, PROJECT_COLORS };

export const MIN_ICON_BYTES = 100;
export const MAX_ICON_BYTES = 1024 * 1024; // 1 MB
export const RESCAN_MS = 10 * 60_000;
export const SCAN_TIMEOUT_MS = 2000;
export const SCAN_LIMITS_MS = [SCAN_TIMEOUT_MS, 8000, 30_000] as const; // one step longer after each timeout
export const RETRY_MS = 60_000; // after a timeout or failure, before the next try (the longest limit: RESCAN_MS)
const LOG_EVERY_MS = 60 * 60_000;
const KEPT_MAX = 500; // projects in one saved file
const UNUSED_MS = 30 * 60_000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_HUNG = 2; // scans that never came back; each holds a file thread
const MAX_CANDIDATES = 8;
const MAX_DEPTH = 3;
const MAX_WALK_DIRS = 64;
const MAX_RESULTS = 12;
const SNIFF_BYTES = 4096;
const PROJECT_ID_MAX = 300;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".venv", "target"]);

// #region framework default icons: a template's picture says nothing about the project
const DEFAULT_NAMES = new Set(["vite.svg", "react.svg", "next.svg", "vercel.svg", "astro.svg", "svelte.svg", "typescript.svg", "solid.svg", "preact.svg", "qwik.svg", "lit.svg", "vue.svg"]);
// sha256 of the files in create-vite 2/4/5/9, create-next-app 13/16, cra-template 1.3, sv 1.13, create-svelte 7, astro's examples
const DEFAULT_HASHES = new Set([
  "2d7a310283d6f9cc753210d83224cd6db6348cb82a5536348884e5831d46203f", // astro-favicon.svg astro-favicon.svg
  "09d2ac08d8cca9b6e1f90221f345a8c4dd0371c64a0dc52b6f96fc589b1e3d67", // astro-minimal.ico astro-minimal.ico
  "3d10f7da6c603178340081668c4ac5b3ae9743ca9a262ab0fcd312fbb9f48bdd", // cra favicon.ico
  "c386396ec70db3608075b5fbfaac4ab1ccaa86ba05a68ab393ec551eb66c3e00", // cra logo192.png
  "9ea4f4da7050c0cc408926f6a39c253624e9babb1d43c7977cd821445a60b461", // cra logo512.png
  "6000b0e9b0b05b3f112de04f0d039768a1db63588ff9b6ef7099dbd71632f383", // cra logo.svg
  "2b8ad2d33455a8f736fc3a8ebf8f0bdea8848ad4c0db48a2833bd0f9cd775932", // next13 favicon.ico
  "55995dfad6ecb4945a1e856ddca03c5e16aa5bf13fd21b4df6a74ae79357bcfc", // next13 next.svg
  "3fa5cd757b418e18afc68ddebad55f443206e410327921ddb2bf1be731658880", // next13 vercel.svg
  "c28fdd2a4f31e2dc64f653962286da5c82a4cdfc518b242d32812c624e9a19a4", // next favicon.ico
  "f081337b2fee635b455b63275406a3e7f39d6a014e25ad90dab5a67e62a12ac4", // next vercel.svg
  "d7d9227f0fe5bfb4189fb6ba4dd9e2d524f6a1dfd02bd901c65330987675c0b3", // sv favicon.svg
  "87df40b8fbb4afb4d720b517c369f7e5f23fb818efc62ad581cb734765c54e1a", // sv svelte-logo.svg
  "61bc9a161de58248288e6905425d7180f0624c2865007b97d763fdac12043a66", // sv favicon.svg
  "a39f39b75032527099aa1ede54ff2a507065e32e7329a1460a35a3a4d6ea88fe", // sv svelte.svg
  "5be21acd42eb7b896e517f4e0f0f11eb5c5d9e54fbbcebe9453f033008fcca6f", // sv vite.svg
  "17e50649ce0babbf448e8a728d4475192b60b4d096a7d9414df727128435519e", // vite2 favicon.svg
  "ecc203fbd1d0b912e7653108ff7d6e4f98da8a17b94d9f7045d06eccfad93a85", // vite2 logo.svg
  "83618713e523a5efce0bd5c393126ee1b214d3f52c8e9821eec2de18b480e338", // vite2 favicon.ico
  "db74ab0b78338c1f778f8398c45f4103c99aea0e845a3118a7750b4eeafd3445", // vite2 favicon.ico
  "4a748afd443918bb16591c834c401dae33e87861ab5dbad0811c3a3b4a9214fb", // vite4 vite.svg
  "c8dae599cd2c134aff51503c0f77f6f486b59372f44afdfbd12490daee6c34c2", // vite4 lit.svg
  "48177e6fc4ded13c83c10fc748f80fc7e83efc6ef7b7eb9ebc095386d67f9bc7", // vite4 preact.svg
  "840bed5cc87031158ddde1bb1ca0d9b6f9475c35b31a8efec8f1185c9560e47f", // vite4 qwik.svg
  "35ef61ed53b323ae94a16a8ec659b3d0af3880698791133f23b084085ab1c2e5", // vite4 react.svg
  "123b04bc6a1241b3115f86de09908c019f25d4f0d88916ab49c2487121d3dfb5", // vite4 solid.svg
  "f6ead1af17acc3f55ad857f3bc936df8754281e2932c1b472dbb9b36ab873f1c", // vite4 typescript.svg
  "5532db34f1c52841881bab8aeca6c3e8d092bd21a689a65f4d8f8cf8041eef9d", // vite4 vue.svg
  "ceeac38434be7a3b4d0f68b8cd8aa2b9ae78c260d6343087c6e095f8031ce4ff", // vite favicon.svg
  "e45b2f008f0a40c1011b0fd460081f8bb00df063a41240449159da164724d96c", // vite typescript.svg
]);
// #endregion

export type FoundIcon = {
  path: string;
  mtimeMs: number;
  size: number;
  mime: string;
  hash: string;
};

export type LookOverride = {
  file?: string;
  color?: string;
};

export type OverridesMap = Record<string, LookOverride>;
export type MaskVerdict = { ok: boolean; reason?: string; at: number };
export type Looks = {
  overrides: OverridesMap;
  results: Record<string, Record<string, MaskVerdict>>; // circle -> image version -> what the map made of it
  broken: Set<string>; // stored override files that are gone or no image
};

export class IconError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// #region the disk, as the finder sees it (a test gives its own)
export type IconStat = { isFile(): boolean; isDirectory(): boolean; size: number; mtimeMs: number };
export type IconDirent = { name: string; isDirectory(): boolean };
export interface IconFs {
  stat(path: string): Promise<IconStat>;
  realpath(path: string): Promise<string>;
  readdir(path: string): Promise<IconDirent[]>;
  readFile(path: string): Promise<Uint8Array>;
  readHead(path: string, bytes: number): Promise<Uint8Array>;
}
export const diskFs: IconFs = {
  stat: (p) => stat(p),
  realpath: (p) => realpath(p),
  readdir: (p) => readdir(p, { withFileTypes: true }),
  readFile: async (p) => new Uint8Array(await readFile(p)),
  readHead: async (p, n) => {
    const file = await open(p, "r");
    try {
      const out = new Uint8Array(n);
      const { bytesRead } = await file.read(out, 0, n, 0);
      return out.subarray(0, bytesRead);
    } finally { await file.close(); }
  },
};
// #endregion

// #region image sniffing, SVG rebuild, and validation
// What the bytes are, whatever the file is called. null: not an image.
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
  // SVG: starts with <svg, or with <?xml and then has <svg as its root
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, SNIFF_BYTES));
  if (head.includes("\0")) return null;
  let text = head.replace(/^\uFEFF/, "").trimStart();
  if (text.startsWith("<?xml")) text = text.replace(/^(?:\s|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>\[]*(?:\[[\s\S]*?\])?\s*>)+/, "");
  return /^<svg(?:\s|>|\/)/.test(text) ? { ext: ".svg", mime: "image/svg+xml" } : null;
}

export function sanitizeInlineSvg(raw: string): Uint8Array {
  try { return new TextEncoder().encode(rebuildSvg(raw)); }
  catch (e) {
    if (!(e instanceof SvgError)) throw e;
    throw new IconError(e.message === "SVG over 20 KB" ? 413 : 400, `Icon not saved: ${e.message}`);
  }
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

function insideRoot(realRoot: string, realTarget: string): boolean {
  return realTarget === realRoot || realTarget.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
}

const hashIcon = (realPath: string, mtimeMs: number, size: number): string =>
  Bun.hash(`${realPath}\0${mtimeMs}\0${size}`).toString(16).slice(0, 12);
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export type ScanSignal = { aborted: boolean };

// "Not there" or "not for us": an answer. Anything else (too many open files, a mount that broke) is not one,
// and fails the scan.
const ABSENT = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG", "EISDIR"]);
function absent<T>(e: unknown, none: T): T {
  if (ABSENT.has((e as NodeJS.ErrnoException).code ?? "")) return none;
  throw e;
}

// The icons a project folder has, best first. The first is shown; the map moves on when it cannot use one.
export async function findProjectIcons(root: string, fs: IconFs = diskFs, signal: ScanSignal = { aborted: false }): Promise<FoundIcon[]> {
  const live = () => { if (signal.aborted) throw new Error("scan abandoned"); };
  const realRoot = await fs.realpath(root);
  if (!(await fs.stat(realRoot)).isDirectory()) return [];

  const found: FoundIcon[] = [];
  const paths = new Set<string>(), contents = new Set<string>();
  const templates = new Set(DEFAULT_HASHES);
  const full = () => found.length >= MAX_CANDIDATES;

  // A file that resolves inside the root, within the size limits.
  const inside = async (path: string, min: number, max: number): Promise<{ real: string; st: IconStat } | null> => {
    live();
    try {
      const st = await fs.stat(path);
      if (!st.isFile() || st.size < min || st.size > max) return null;
      const real = await fs.realpath(path);
      return insideRoot(realRoot, real) ? { real, st } : null;
    } catch (e) { return absent(e, null); }
  };
  const safeDir = async (path: string): Promise<string | null> => {
    live();
    try {
      if (!(await fs.stat(path)).isDirectory()) return null;
      const real = await fs.realpath(path);
      return insideRoot(realRoot, real) ? real : null;
    } catch (e) { return absent(e, null); }
  };
  const list = async (path: string): Promise<IconDirent[]> => {
    live();
    try { return await fs.readdir(path); } catch (e) { return absent(e, []); }
  };
  const text = async (path: string): Promise<unknown> => {
    const hit = await inside(path, 1, MAX_MANIFEST_BYTES);
    if (!hit) return null;
    let raw: Uint8Array;
    try { raw = await fs.readFile(hit.real); } catch (e) { return absent(e, null); }
    try { return JSON.parse(new TextDecoder().decode(raw)); } catch { return null; } // not JSON: it names no icon
  };

  // true: taken as a candidate
  const take = async (path: string): Promise<boolean> => {
    if (full() || DEFAULT_NAMES.has(path.slice(path.lastIndexOf("/") + 1).toLowerCase())) return false;
    const hit = await inside(path, MIN_ICON_BYTES, MAX_ICON_BYTES);
    if (!hit || paths.has(hit.real)) return false;
    paths.add(hit.real);
    const linked = hit.real.slice(hit.real.lastIndexOf("/") + 1).toLowerCase();
    if (DEFAULT_NAMES.has(linked)) return false;
    let bytes: Uint8Array;
    try { bytes = await fs.readFile(hit.real); } catch (e) { return absent(e, false); }
    const kind = sniffImage(bytes), sum = sha256(bytes);
    if (!kind || templates.has(sum) || contents.has(sum)) return false;
    contents.add(sum);
    found.push({ path: hit.real, mtimeMs: hit.st.mtimeMs, size: hit.st.size, mime: kind.mime, hash: hashIcon(hit.real, hit.st.mtimeMs, hit.st.size) });
    return true;
  };

  const assetDirs: string[] = [];
  for (const rel of ASSET_DIRS) {
    const dir = await safeDir(join(realRoot, rel));
    if (dir) assetDirs.push(dir);
  }
  // the template files the project still carries, under any other name too
  for (const dir of assetDirs) {
    for (const ent of await list(dir)) {
      if (!DEFAULT_NAMES.has(ent.name.toLowerCase())) continue;
      const hit = await inside(join(dir, ent.name), 1, MAX_ICON_BYTES);
      if (hit) try { templates.add(sha256(await fs.readFile(hit.real))); } catch (e) { absent(e, null); }
    }
  }

  // 1. Explicit project dotfile override at root; 2. root icon / logo
  for (const name of [".claude-icon.svg", ".claude-icon.png", ".claude-icon.webp", ".claude-icon.jpg", "icon.svg", "icon.png", "logo.svg", "logo.png"]) {
    await take(join(realRoot, name));
  }

  // 3 & 4. public/, static/, assets/, app/, src/assets/, web/public/, frontend/public/, etc.
  for (const dir of assetDirs) for (const name of WEB_NAMES) if (!full()) await take(join(dir, name));

  // 5. Web manifest's icons, largest first (root + existing asset dirs). `src` stays strictly inside the root:
  // URLs, `..` escapes and symlinks out are refused; an absolute one is read from the manifest's folder, then the root.
  for (const dir of [realRoot, ...assetDirs]) {
    for (const mName of MANIFEST_NAMES) {
      if (full()) break;
      const parsed = await text(join(dir, mName));
      const icons = (parsed as { icons?: unknown } | null)?.icons;
      if (!Array.isArray(icons)) continue;
      const ranked = icons
        .filter((i): i is { src: string; sizes?: unknown } => !!i && typeof i === "object" && typeof (i as { src?: unknown }).src === "string")
        .map((i) => ({ src: i.src, score: parseManifestSize(i.sizes, i.src) }))
        .sort((a, b) => b.score - a.score);
      for (const { src } of ranked) {
        const clean = src.trim().split(/[?#]/)[0];
        if (!clean || clean.includes("\0") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean) || clean.startsWith("//")) continue;
        if (!clean.startsWith("/")) { const at = resolve(dir, clean); if (insideRoot(realRoot, at)) await take(at); continue; }
        if (insideRoot(realRoot, clean)) continue;
        const rel = normalize(clean.replace(/^\/+/, ""));
        if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) continue;
        if (!(await take(resolve(dir, rel))) && dir !== realRoot) await take(resolve(realRoot, rel));
      }
    }
  }

  // 6. Android mipmap-xxxhdpi/ic_launcher.png (standard paths, then a bounded depth-3 walk)
  for (const rel of ANDROID_DIRECT) if (!full()) await take(join(realRoot, rel));

  const appIcon = async (appiconset: string): Promise<void> => {
    const dir = await safeDir(appiconset);
    if (!dir) return;
    const declared = new Map<string, number>();
    const json = (await text(join(dir, "Contents.json"))) as { images?: { filename?: string; size?: string; scale?: string }[] } | null;
    for (const img of json?.images ?? []) {
      const m = /^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/.exec(img.size ?? "");
      const scale = Number((img.scale ?? "1x").replace(/x$/i, "")) || 1;
      if (img.filename && m) declared.set(img.filename, Number(m[1]) * Number(m[2]) * scale * scale);
    }
    const pngs: { name: string; score: number }[] = [];
    for (const ent of await list(dir)) {
      if (!ent.name.toLowerCase().endsWith(".png")) continue;
      const hit = await inside(join(dir, ent.name), MIN_ICON_BYTES, MAX_ICON_BYTES);
      if (hit) pngs.push({ name: ent.name, score: declared.get(ent.name) ?? hit.st.size });
    }
    const best = pngs.sort((a, b) => b.score - a.score)[0];
    if (best) await take(join(dir, best.name));
  };

  // 7. iOS AppIcon.appiconset largest png: after any Android icon
  const ios: string[] = [];
  let visited = 0;
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || visited >= MAX_WALK_DIRS || full()) return;
    visited++;
    for (const ent of await list(dir)) {
      if (visited >= MAX_WALK_DIRS || full()) return;
      if (!ent.isDirectory() || ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
      const child = join(dir, ent.name);
      if (ent.name === "mipmap-xxxhdpi") await take(join(child, "ic_launcher.png"));
      else if (ent.name === "AppIcon.appiconset") ios.push(child);
      else if (depth < MAX_DEPTH) await visit(child, depth + 1);
    }
  };
  await visit(realRoot, 1);
  for (const dir of ios) await appIcon(dir);
  const iosDir = await safeDir(join(realRoot, "ios"));
  if (iosDir && !full()) {
    for (const ent of await list(iosDir)) {
      if (!ent.isDirectory() || ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
      for (const xc of ["Assets.xcassets", "Images.xcassets"]) await appIcon(join(iosDir, ent.name, xc, "AppIcon.appiconset"));
    }
  }
  return found;
}
// #endregion

// #region background cache store
// What each scan found, beside the other per-user icon state: served from at once after a restart.
export const projectIconsFoundFile = (overridesFile: string): string => join(dirname(overridesFile), "claude-app-project-icons-found.json");

type CacheEntry = {
  due: number; // when the next scan may start
  used: number;
  level: number; // index into the limits
  icons: FoundIcon[] | undefined; // the last good answer; undefined: none yet
  scanned: boolean; // `icons` is from a scan of this run
  busy: Promise<void> | null;
  keeps: Set<string>; // the saved files this root belongs in
};
export type IconStoreOpts = { clock?: () => number; fs?: IconFs; timeoutMs?: number; limits?: readonly number[]; finder?: (root: string, signal: ScanSignal) => Promise<FoundIcon[]> };

const isFound = (v: unknown): v is FoundIcon => {
  const o = v as Partial<FoundIcon> | null;
  return !!o && typeof o.path === "string" && typeof o.mtimeMs === "number" && typeof o.size === "number" && typeof o.mime === "string" && typeof o.hash === "string";
};

export function projectIconStore(opts: IconStoreOpts = {}) {
  const clock = opts.clock ?? Date.now, fs = opts.fs ?? diskFs;
  const limits = opts.limits ?? (opts.timeoutMs === undefined ? SCAN_LIMITS_MS : [opts.timeoutMs]);
  const finder = opts.finder ?? ((root: string, signal: ScanSignal) => findProjectIcons(root, fs, signal));
  const pool = limiter(1); // one project at a time
  const cache = new Map<string, CacheEntry>();
  const hung = new Set<string>(); // roots whose abandoned scan has not come back
  const logged = new Map<string, number>();
  const kept = new Map<string, Map<string, FoundIcon[]>>(); // saved file -> root -> what was found
  const restoring = new Map<string, Promise<void>>();
  let writes: Promise<void> = Promise.resolve();

  const log = (root: string, why: string) => {
    const now = clock();
    if (now - (logged.get(root) ?? -Infinity) < LOG_EVERY_MS) return;
    logged.set(root, now);
    console.error("[project-icons]", root, why);
  };
  const save = (file: string, root: string, icons: FoundIcon[]) => {
    const all = kept.get(file) ?? new Map<string, FoundIcon[]>();
    kept.set(file, all);
    if (JSON.stringify(all.get(root)) === JSON.stringify(icons)) return;
    all.delete(root);
    all.set(root, icons);
    for (const old of all.keys()) { if (all.size <= KEPT_MAX) break; all.delete(old); }
    const write = saveJson(file, () => Object.fromEntries(all)).catch((e) => console.error("[project-icons] not saved:", file, e instanceof Error ? e.message : String(e)));
    writes = Promise.all([writes, write]).then(() => {});
  };
  // Reads a saved file once; what it holds is served until a scan says otherwise.
  const restore = (file: string): Promise<void> => {
    let busy = restoring.get(file);
    if (!busy) {
      busy = readJson(file).then((raw) => {
        const all = kept.get(file) ?? new Map<string, FoundIcon[]>();
        kept.set(file, all);
        for (const [root, icons] of Object.entries(raw)) if (!all.has(root) && Array.isArray(icons)) all.set(root, icons.filter(isFound));
        for (const [root, entry] of cache) if (entry.keeps.has(file)) entry.icons ??= all.get(root);
      });
      restoring.set(file, busy);
    }
    return busy;
  };

  // No usable answer: what was there stays, and the next try has a longer limit.
  const missed = (root: string, entry: CacheEntry, why: string) => {
    entry.due = clock() + (entry.level < limits.length - 1 ? RETRY_MS : RESCAN_MS);
    log(root, why);
  };
  const scan = (root: string, entry: CacheEntry) => pool(async () => {
    if (hung.has(root) || hung.size >= MAX_HUNG) { entry.due = clock() + RETRY_MS; return; }
    const signal: ScanSignal = { aborted: false }, limit = limits[entry.level];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = finder(root, signal);
    try {
      const got = await Promise.race([run, new Promise<null>((go) => { timer = setTimeout(() => go(null), limit); })]);
      if (got) {
        entry.icons = got; entry.scanned = true; entry.level = 0; entry.due = clock() + RESCAN_MS;
        for (const file of entry.keeps) save(file, root, got);
        return;
      }
      signal.aborted = true;
      hung.add(root);
      const back = () => { hung.delete(root); };
      run.then(back, back);
      missed(root, entry, `scan over ${limit} ms`);
      entry.level = Math.min(entry.level + 1, limits.length - 1);
    } catch (e) {
      missed(root, entry, e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(timer);
    }
  }).finally(() => { entry.busy = null; });

  // Non-blocking read for chat-map polls: returns what is cached and schedules a background scan when due.
  // `keep`: the saved file this root's answer belongs in.
  const read = (root: string, keep?: string): FoundIcon[] | undefined => {
    const now = clock();
    for (const [k, old] of cache) if (!old.busy && now - old.used > UNUSED_MS) cache.delete(k);
    let entry = cache.get(root);
    if (!entry) {
      entry = { due: -Infinity, used: now, level: 0, icons: undefined, scanned: false, busy: null, keeps: new Set() };
      cache.set(root, entry);
    }
    entry.used = now;
    if (keep && !entry.keeps.has(keep)) {
      entry.keeps.add(keep);
      if (entry.scanned) save(keep, root, entry.icons!);
    }
    if (entry.icons === undefined) for (const file of entry.keeps) entry.icons ??= kept.get(file)?.get(root);
    if (!entry.busy && now >= entry.due) {
      const mine = entry;
      mine.busy = new Promise<void>((go) => setTimeout(go, 0)).then(() => scan(root, mine));
    }
    return entry.icons;
  };

  return {
    read,
    restore,
    peek: (root: string): FoundIcon[] | undefined => cache.get(root)?.icons,
    // for the chat tool, which may wait; never for a route
    resolveNow: async (root: string): Promise<FoundIcon[]> => {
      const hit = read(root);
      if (hit !== undefined) return hit;
      await cache.get(root)?.busy;
      return cache.get(root)?.icons ?? [];
    },
    settled: (root: string): Promise<void> => cache.get(root)?.busy ?? Promise.resolve(),
    flushed: (): Promise<void> => writes,
    // a file of it was gone or no image: scanned again at the next read, served from until then
    invalidate: (root: string): void => { const entry = cache.get(root); if (entry) entry.due = -Infinity; },
  };
}
export type ProjectIconStore = ReturnType<typeof projectIconStore>;
// #endregion

// #region per-user looks (atomic JSON + stored image copies), held in memory
export const projectIconsFile = (readsOrMcpFile: string): string =>
  join(dirname(readsOrMcpFile), "claude-app-project-icons.json");
export const projectIconsDir = (file: string): string =>
  join(dirname(file), "claude-app-project-icons");
const resultsFile = (file: string): string => join(dirname(file), "claude-app-project-icon-results.json");

const loaded = new Map<string, Promise<Looks>>();
export const noLooks = (): Looks => ({ overrides: {}, results: {}, broken: new Set() });
export const forgetLooks = (file: string): void => { loaded.delete(file); };

async function readJson(file: string): Promise<Record<string, unknown>> {
  try {
    const raw: unknown = JSON.parse(await readFile(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[project-icons] not read:", file, e instanceof Error ? e.message : String(e));
    return {};
  }
}
const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

async function load(file: string): Promise<Looks> {
  const looks = noLooks();
  for (const [k, v] of Object.entries(await readJson(file))) {
    const o = record(v);
    if (!o) continue;
    const entry: LookOverride = {};
    if (typeof o.file === "string" && o.file && !o.file.includes("/") && !o.file.includes("\\") && !o.file.includes("..")) entry.file = o.file;
    const color = typeof o.color === "string" ? normalizeProjectColor(o.color) : null;
    if (color) entry.color = color;
    if (entry.file || entry.color) looks.overrides[k] = entry;
  }
  for (const [k, v] of Object.entries(await readJson(resultsFile(file)))) {
    for (const [version, r] of Object.entries(record(v) ?? {})) {
      const o = record(r);
      if (!o || typeof o.ok !== "boolean") continue;
      (looks.results[k] ??= {})[version] = { ok: o.ok, at: Number(o.at) || 0, ...(typeof o.reason === "string" ? { reason: o.reason } : {}) };
    }
  }
  for (const { file: name } of Object.values(looks.overrides)) {
    if (!name) continue;
    try { if (!sniffImage(await diskFs.readHead(join(projectIconsDir(file), name), SNIFF_BYTES))) looks.broken.add(name); }
    catch { looks.broken.add(name); }
  }
  return looks;
}
// Read once per file; every later ask is answered from memory. "": no store.
export function loadLooks(file: string): Promise<Looks> {
  if (!file) return Promise.resolve(noLooks());
  let hit = loaded.get(file);
  if (!hit) loaded.set(file, (hit = load(file)));
  return hit;
}
export const readOverrides = async (file: string): Promise<OverridesMap> => (await loadLooks(file)).overrides;

const writing = new Map<string, Promise<void>>();
let tmpCount = 0;
// one write of a file at a time, each of what is in memory when it starts
function saveJson(file: string, data: () => unknown): Promise<void> {
  const next = (writing.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${++tmpCount}.tmp`;
    await writeFile(tmp, JSON.stringify(data(), null, 2), { mode: 0o600 });
    await rename(tmp, file);
  });
  writing.set(file, next);
  return next;
}

const storedVersion = (name: string): string => /-([0-9a-f]{8,16})\.[a-z]+$/i.exec(name)?.[1] ?? Bun.hash(name).toString(16).slice(0, 12);

async function removeStoredFileIfUnused(file: string, looks: Looks, oldName: string | undefined): Promise<void> {
  if (!oldName || Object.values(looks.overrides).some((v) => v.file === oldName)) return;
  try { await unlink(join(projectIconsDir(file), oldName)); } catch { /* already gone */ }
}

async function storeIcon(file: string, circleId: string, bytes: Uint8Array, ext: string): Promise<string> {
  const looks = await loadLooks(file), dir = projectIconsDir(file);
  await mkdir(dir, { recursive: true });
  const v = Bun.hash(bytes).toString(16).slice(0, 12);
  const name = `${Bun.hash(circleId).toString(16).slice(0, 8)}-${v}${ext}`;
  const tmp = join(dir, `${name}.${process.pid}.${++tmpCount}.tmp`);
  await writeFile(tmp, bytes, { mode: 0o600 });
  await rename(tmp, join(dir, name));
  const prev = looks.overrides[circleId]?.file;
  looks.overrides[circleId] = { ...looks.overrides[circleId], file: name };
  looks.broken.delete(name);
  await saveJson(file, () => looks.overrides);
  if (prev !== name) await removeStoredFileIfUnused(file, looks, prev);
  return v;
}

export async function setProjectIconImage(file: string, project: string, bytes: Uint8Array): Promise<{ project: string; image: string; v: string; mime: string }> {
  const circleId = normalizeProjectId(project);
  if (bytes.byteLength === 0) throw new IconError(400, "Icon not saved: empty file");
  if (bytes.byteLength > MAX_ICON_BYTES) throw new IconError(413, "Icon not saved: file over 1 MB");
  const kind = sniffImage(bytes);
  if (!kind) throw new IconError(400, "Icon not saved: unsupported image type");
  const v = await storeIcon(file, circleId, bytes, kind.ext);
  return { project: circleId, image: projectIconUrl(circleId, v), v, mime: kind.mime };
}

export async function setProjectIconSvg(file: string, project: string, rawSvg: string): Promise<{ project: string; image: string; v: string; mime: string }> {
  const circleId = normalizeProjectId(project);
  const v = await storeIcon(file, circleId, sanitizeInlineSvg(rawSvg), ".svg");
  return { project: circleId, image: projectIconUrl(circleId, v), v, mime: "image/svg+xml" };
}

export function requireColor(rawColor: string): string {
  const color = normalizeProjectColor(rawColor);
  if (!color) throw new IconError(400, `Color not saved: use a hue 0-359 or one of ${PROJECT_COLORS.join(", ")}`);
  return color;
}

export async function setProjectColor(file: string, project: string, rawColor: string): Promise<{ project: string; color: string }> {
  const circleId = normalizeProjectId(project), color = requireColor(rawColor);
  const looks = await loadLooks(file);
  looks.overrides[circleId] = { ...looks.overrides[circleId], color };
  await saveJson(file, () => looks.overrides);
  return { project: circleId, color };
}

export async function clearProjectLook(file: string, project: string): Promise<{ project: string; cleared: boolean }> {
  const circleId = normalizeProjectId(project);
  const looks = await loadLooks(file);
  if (!Object.hasOwn(looks.overrides, circleId)) return { project: circleId, cleared: false };
  const prev = looks.overrides[circleId]?.file;
  delete looks.overrides[circleId];
  await saveJson(file, () => looks.overrides);
  await removeStoredFileIfUnused(file, looks, prev);
  return { project: circleId, cleared: true };
}

export async function setProjectIconFromPath(file: string, project: string, rawPath: string, cwd: string): Promise<{ project: string; image: string; v: string; mime: string }> {
  const expanded = /^~(\/|$)/.test(rawPath.trim())
    ? join(process.env.HOME || homedir(), rawPath.trim().slice(1))
    : rawPath.trim();
  if (!expanded || expanded.includes("\0")) throw new IconError(400, "Icon not saved: path missing");
  const abs = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  let st;
  try { st = await stat(abs); } catch { throw new IconError(404, "Icon not saved: file not found"); }
  if (!st.isFile()) throw new IconError(400, "Icon not saved: not a file");
  if (st.size === 0) throw new IconError(400, "Icon not saved: empty file");
  if (st.size > MAX_ICON_BYTES) throw new IconError(413, "Icon not saved: file over 1 MB");
  return setProjectIconImage(file, project, new Uint8Array(await readFile(abs)));
}
// #endregion

// #region which image a project shows
export type ChosenIcon = { source: "override" | "auto"; v: string; path: string };
const rejected = (looks: Looks, circleId: string, v: string): boolean => looks.results[circleId]?.[v]?.ok === false;

const overrideOf = (looks: Looks, overridesFile: string, circleId: string): ChosenIcon | null => {
  const name = looks.overrides[circleId]?.file;
  if (!name || looks.broken.has(name)) return null;
  return { source: "override", v: storedVersion(name), path: join(projectIconsDir(overridesFile), name) };
};

// The override, unless the map could not use it; then the best automatic icon it can use.
export function chooseIcon(looks: Looks, overridesFile: string, circleId: string, candidates: readonly FoundIcon[]): ChosenIcon | null {
  const over = overrideOf(looks, overridesFile, circleId);
  if (over && !rejected(looks, circleId, over.v)) return over;
  const auto = candidates.find((c) => !rejected(looks, circleId, c.hash));
  return auto ? { source: "auto", v: auto.hash, path: auto.path } : null;
}

// Fields added to each `kind: "project"` MapObject in chatMap(). Touches no disk and never waits.
export function projectIconFields(
  store: ProjectIconStore,
  looks: Looks,
  overridesFile: string,
  circleId: string,
  root: string | null,
): { image?: string; color?: string } {
  const color = looks.overrides[circleId]?.color;
  const keep = overridesFile ? projectIconsFoundFile(overridesFile) : undefined;
  const chosen = chooseIcon(looks, overridesFile, circleId, (root ? store.read(root, keep) : undefined) ?? []);
  return { ...(chosen ? { image: projectIconUrl(circleId, chosen.v) } : {}), ...(color ? { color } : {}) };
}

// What the map made of one image. false: not one of this project's images.
export async function recordMaskResult(
  store: ProjectIconStore, overridesFile: string, circleId: string, root: string | null, v: string, ok: boolean, reason?: string,
): Promise<boolean> {
  const looks = await loadLooks(overridesFile);
  const known = overrideOf(looks, overridesFile, circleId)?.v === v || !!(root && store.peek(root)?.some((c) => c.hash === v));
  if (!known) return false;
  const mine = (looks.results[circleId] ??= {});
  if (mine[v]?.ok || mine[v]?.ok === ok) return true; // one page that could draw it is enough
  mine[v] = { ok, at: Date.now(), ...(!ok && reason ? { reason: reason.replace(/[^\w .:%()-]/g, "").slice(0, 100) } : {}) };
  for (const old of Object.keys(mine).sort((a, b) => mine[b].at - mine[a].at).slice(MAX_RESULTS)) delete mine[old];
  await saveJson(resultsFile(overridesFile), () => looks.results);
  return true;
}

// The current look in words, for the chat tool.
export async function describeLook(store: ProjectIconStore, overridesFile: string, circleId: string, root: string | null): Promise<string> {
  const looks = await loadLooks(overridesFile), candidates = root ? await store.resolveNow(root) : [];
  const chosen = chooseIcon(looks, overridesFile, circleId, candidates), over = overrideOf(looks, overridesFile, circleId);
  const said = (v: string) => { const r = looks.results[circleId]?.[v]; return !r ? "not checked yet" : r.ok ? "ok" : `rejected: ${r.reason ?? "no usable silhouette"}`; };
  const icon = !chosen ? "none" : chosen.source === "override" ? "override" : `automatic ${chosen.path}`;
  const lines = [`colour: ${looks.overrides[circleId]?.color ?? "default"}`, `icon: ${icon}`, `mask: ${chosen ? said(chosen.v) : "none"}`];
  if (over && chosen?.source !== "override") lines.push(`override: ${said(over.v)}`);
  const refused = candidates.filter((c) => rejected(looks, circleId, c.hash));
  for (const c of refused) lines.push(`${c.path}: ${said(c.hash)}`);
  return lines.join("\n");
}
// #endregion

// #region project names
export type KnownProject = { id: string; label: string; folders: string[] };
// A circle by its id, label or folder name, in any case. null: no such project.
export function resolveProject(raw: string, known: readonly KnownProject[]): string | null {
  const wanted = raw.trim().replace(/^project:/, "").toLowerCase();
  if (!wanted) return null;
  const by = (names: (p: KnownProject) => string[]) => known.find((p) => names(p).some((n) => n.toLowerCase() === wanted))?.id;
  return by((p) => [p.id]) ?? by((p) => [p.label]) ?? by((p) => p.folders) ?? null;
}
export const projectNotFound = (raw: string, known: readonly KnownProject[]): string =>
  `Project not found: ${raw.trim().slice(0, 80)}. Known: ${[...new Set(known.map((p) => p.label))].slice(0, 12).join(", ")}`;
// #endregion

// #region HTTP routes
const NOT_FOUND = (cors: Record<string, string>) => new Response("Not Found", { status: 404, headers: { ...cors, "Cache-Control": "no-store" } });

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
  projects: ReadonlyMap<string, string | null>; // the circles on this user's map, with their roots
  cors: Record<string, string>;
  fs?: IconFs;
}

// The bytes of a chosen file, checked again now: still inside its folder, still small, still an image.
async function iconBytes(fs: IconFs, folder: string, path: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
  try {
    const realFolder = await fs.realpath(folder), real = await fs.realpath(path);
    if (!insideRoot(realFolder, real)) return null;
    const st = await fs.stat(real);
    if (!st.isFile() || st.size === 0 || st.size > MAX_ICON_BYTES) return null;
    const bytes = await fs.readFile(real), kind = sniffImage(bytes);
    return kind ? { bytes, mime: kind.mime } : null;
  } catch { return null; }
}

// GET one image. It starts no scan: only what the map's own read has found.
export async function handleProjectIconRoute(req: Request, path: string, opts: ProjectIconRouteOpts): Promise<Response | null> {
  if (req.method !== "GET" || path !== "/app/api/project-icon") return null;
  const q = new URL(req.url).searchParams;
  const circleId = (q.get("project") ?? "").replace(/^project:/, "");
  const root = opts.projects.get(circleId);
  if (root === undefined) return NOT_FOUND(opts.cors);

  const looks = await loadLooks(opts.overridesFile);
  const candidates = (root ? opts.store.peek(root) : undefined) ?? [];
  const v = q.get("v"), over = overrideOf(looks, opts.overridesFile, circleId);
  const auto = candidates.find((c) => c.hash === v);
  const chosen: ChosenIcon | null = !v ? chooseIcon(looks, opts.overridesFile, circleId, candidates)
    : over?.v === v ? over : auto ? { source: "auto", v, path: auto.path } : null;
  if (!chosen) return NOT_FOUND(opts.cors);

  const folder = chosen.source === "override" ? projectIconsDir(opts.overridesFile) : root!;
  const got = await iconBytes(opts.fs ?? diskFs, folder, chosen.path);
  if (got) return serveIconBytes(got.bytes, got.mime, opts.cors);
  if (chosen.source === "auto") opts.store.invalidate(root!);
  return NOT_FOUND(opts.cors);
}
// #endregion

// #region MCP tool host bridge (wired by app-server.ts, called by app-runner.ts app-ui)
export type SetProjectLookArgs = {
  project?: string;
  path?: string;
  svg?: string;
  color?: string;
  clear?: boolean;
};

export interface ProjectIconsHost {
  setLook: (
    conversationId: string,
    cwd: string,
    args: SetProjectLookArgs,
  ) => Promise<{ ok: true; text: string } | { error: string }>;
}

let host: ProjectIconsHost | null = null;
export const setProjectIconsHost = (h: ProjectIconsHost): void => { host = h; };
export const projectIconsHost = (): ProjectIconsHost | null => host;
export const dropProjectIconsHost = (): void => { host = null; };
// #endregion
