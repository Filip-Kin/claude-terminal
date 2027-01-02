// Unit tests for project-icons.ts: candidate order, size limits, path safety (manifest traversal,
// absolute paths, symlinks out of project), cache & non-blocking background scan, inline SVG sanitizer,
// color validation, overrides, read-only GET route (auth 403, SVG CSP sandbox, no POST upload routes),
// chat-map fields, and set_project_look MCP tool.
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import {
  findProjectIcons,
  chooseIcon,
  diskFs,
  forgetLooks,
  handleProjectIconRoute,
  loadLooks,
  noLooks,
  projectIconFields,
  recordMaskResult,
  resolveProject,
  projectNotFound,
  projectIconStore,
  projectIconsFoundFile,
  RETRY_MS,
  setProjectIconImage,
  setProjectIconSvg,
  setProjectColor,
  clearProjectLook,
  readOverrides,
  sniffImage,
  sanitizeInlineSvg,
  normalizeProjectColor,
  PROJECT_COLORS,
  MAX_ICON_BYTES,
  MAX_INLINE_SVG_BYTES,
  MIN_ICON_BYTES,
  RESCAN_MS,
} from "./project-icons";

const tmp = tmpTracker();
afterAll(tmp.clean);

function makePng(extraBytes = 120): Uint8Array {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const out = new Uint8Array(sig.length + extraBytes);
  out.set(sig);
  return out;
}
function makeJpg(extraBytes = 120): Uint8Array {
  const out = new Uint8Array(3 + extraBytes);
  out[0] = 0xff; out[1] = 0xd8; out[2] = 0xff;
  return out;
}
function makeWebp(extraBytes = 120): Uint8Array {
  const out = new Uint8Array(12 + extraBytes);
  out.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  return out;
}
function makeIco(extraBytes = 120): Uint8Array {
  const out = new Uint8Array(4 + extraBytes);
  out.set([0x00, 0x00, 0x01, 0x00]);
  return out;
}
function makeSvg(pad = 80): Uint8Array {
  return new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><!-- ${"a".repeat(pad)} --></svg>`);
}

// files of one size must differ: the finder takes the same picture once
let made = 0;
const png = (n = 120): Uint8Array => { const out = makePng(n); out[out.length - 1] = ++made; return out; };
const first = async (dir: string) => (await findProjectIcons(dir))[0];

function writeRel(root: string, rel: string, data: Uint8Array | string): string {
  const p = join(root, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, data);
  return p;
}

test("sniffImage identifies png, jpg, webp, ico, svg and rejects non-images", () => {
  expect(sniffImage(makePng())).toEqual({ ext: ".png", mime: "image/png" });
  expect(sniffImage(makeJpg())).toEqual({ ext: ".jpg", mime: "image/jpeg" });
  expect(sniffImage(makeWebp())).toEqual({ ext: ".webp", mime: "image/webp" });
  expect(sniffImage(makeIco())).toEqual({ ext: ".ico", mime: "image/x-icon" });
  expect(sniffImage(makeSvg())).toEqual({ ext: ".svg", mime: "image/svg+xml" });
  expect(sniffImage(new TextEncoder().encode("<html><script>alert(1)</script></html>"))).toBeNull();
  expect(sniffImage(new TextEncoder().encode("plain text file"))).toBeNull();
  expect(sniffImage(new Uint8Array([1, 2]))).toBeNull();
});

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const text = (b: Uint8Array) => new TextDecoder().decode(b);

test("inline SVG is rebuilt from an allow-list", () => {
  const good = `<svg ${NS} viewBox="0 0 24 24"><title>a &amp; b</title><defs><clipPath id="c"><circle cx="12" cy="12" r="10"/></clipPath></defs><path d="M4 12h16" clip-path="url(#c)" fill="currentColor" stroke-width="2"/></svg>`;
  expect(text(sanitizeInlineSvg(good))).toBe(good);
  expect(text(sanitizeInlineSvg("<svg  viewBox='0 0 4 4' >\n  <rect width = '4' height='4' />\n</svg >"))).toBe(`<svg ${NS} viewBox="0 0 4 4"><rect width="4" height="4"/></svg>`);
  for (const [svg, why] of [
    // the four that got through the deny-list
    [`<svg ${NS} xmlns:x="http://www.w3.org/2000/svg"><x:script>alert(1)</x:script></svg>`, /not allowed/],
    [`<svg ${NS}><style>rect{fill:u\\72l(http://evil/x)}</style></svg>`, /element not allowed: style/],
    [`<svg ${NS}><rect fill="u\\72l(http://evil/x)"/></svg>`, /value not allowed/],
    [`<svg ${NS}><a href="#a"><animate attributeName="href" to="https://evil"/></a></svg>`, /element not allowed: a/],
    [`<svg ${NS}><rect style="fill:&#117;rl(http://evil/x)"/></svg>`, /entity not allowed/],
    [`<svg ${NS}><rect fill="&#117;rl(http://evil/x)"/></svg>`, /entity not allowed/],
    ['<svg><script>alert(1)</script></svg>', /element not allowed: script/],
    ['<svg><SCRIPT>1</SCRIPT></svg>', /element not allowed/],
    ['<svg onload="alert(1)"/>', /attribute not allowed: onload/],
    ['<svg><use href="#c"/></svg>', /element not allowed: use/],
    ['<svg><path fill="url(#g)"/></svg>', /value not allowed/],
    ['<svg><path mask="url(https://evil/x)"/></svg>', /must be url\(#id\)/],
    ['<svg><!-- x --></svg>', /comment/],
    ['<svg><![CDATA[x]]></svg>', /comment|CDATA/],
    ['<?xml version="1.0"?><svg/>', /instruction/],
    ['<!DOCTYPE svg><svg/>', /doctype/],
    ['<svg>&nbsp;</svg>', /entity not allowed/],
    ['<svg/><svg/>', /after its root/],
    ['<svg><g></svg></g>', /not well formed/],
    ['<div>not svg</div>', /not allowed|not an SVG/],
  ] as const) expect(() => sanitizeInlineSvg(svg)).toThrow(why);
  expect(() => sanitizeInlineSvg("<svg>" + " ".repeat(MAX_INLINE_SVG_BYTES) + "</svg>")).toThrow(/over 20 KB/);
});

test("normalizeProjectColor accepts 12 named colors and hues 0-359, rejects free hex and unknown names", () => {
  expect(PROJECT_COLORS.length).toBe(12);
  for (const name of PROJECT_COLORS) {
    expect(normalizeProjectColor(name)).toBe(name);
    expect(normalizeProjectColor(name.toUpperCase())).toBe(name);
  }
  expect(normalizeProjectColor("0")).toBe("0");
  expect(normalizeProjectColor("215")).toBe("215");
  expect(normalizeProjectColor("359")).toBe("359");
  expect(normalizeProjectColor("#ff0000")).toBeNull();
  expect(normalizeProjectColor("#abc")).toBeNull();
  expect(normalizeProjectColor("360")).toBeNull();
  expect(normalizeProjectColor("-5")).toBeNull();
  expect(normalizeProjectColor("rgb(1,2,3)")).toBeNull();
  expect(normalizeProjectColor("chartreuse")).toBeNull();
});

test("candidate priority order: .claude-icon > root icon/logo > public/* > other asset dirs > manifest > android > ios", async () => {
  const dir = tmp.dir("ct-ico-order-");
  const iosLarge = writeRel(dir, "Assets.xcassets/AppIcon.appiconset/icon-1024.png", png(500));
  writeRel(dir, "Assets.xcassets/AppIcon.appiconset/icon-60.png", png(150));
  expect((await first(dir))?.path).toBe(iosLarge);

  const android = writeRel(dir, "res/mipmap-xxxhdpi/ic_launcher.png", png(200));
  expect((await first(dir))?.path).toBe(android);

  const manSmall = writeRel(dir, "custom/s64.png", png(150));
  const manBig = writeRel(dir, "custom/s512.png", png(150));
  writeRel(dir, "manifest.json", JSON.stringify({
    icons: [
      { src: "custom/s64.png", sizes: "64x64" },
      { src: "custom/s512.png", sizes: "512x512" },
    ],
  }));
  expect((await first(dir))?.path).toBe(manBig);
  expect(manSmall).not.toBe(manBig);

  const assetsFav = writeRel(dir, "assets/favicon.png", png(200));
  expect((await first(dir))?.path).toBe(assetsFav);

  const staticFav = writeRel(dir, "static/favicon.svg", makeSvg(++made + 80));
  expect((await first(dir))?.path).toBe(staticFav);

  const pubIco = writeRel(dir, "public/favicon.ico", makeIco(121));
  expect((await first(dir))?.path).toBe(pubIco);

  const pubPng = writeRel(dir, "public/favicon.png", png());
  expect((await first(dir))?.path).toBe(pubPng);

  const pubApple = writeRel(dir, "public/apple-touch-icon.png", png());
  expect((await first(dir))?.path).toBe(pubApple);

  const pub192 = writeRel(dir, "public/icon-192.png", png());
  expect((await first(dir))?.path).toBe(pub192);

  const pub512 = writeRel(dir, "public/icon-512.png", png());
  expect((await first(dir))?.path).toBe(pub512);

  const pubSvg = writeRel(dir, "public/favicon.svg", makeSvg(++made + 80));
  expect((await first(dir))?.path).toBe(pubSvg);

  const rootLogo = writeRel(dir, "logo.png", png());
  expect((await first(dir))?.path).toBe(rootLogo);

  const rootIcon = writeRel(dir, "icon.svg", makeSvg(++made + 80));
  expect((await first(dir))?.path).toBe(rootIcon);

  const claudeJpg = writeRel(dir, ".claude-icon.jpg", makeJpg(121));
  expect((await first(dir))?.path).toBe(claudeJpg);

  const claudeSvg = writeRel(dir, ".claude-icon.svg", makeSvg(++made + 80));
  expect((await first(dir))?.path).toBe(claudeSvg);
});

test("skips node_modules, .git, dist, build, .venv, target and respects max depth 3", async () => {
  const dir = tmp.dir("ct-ico-skip-");
  writeRel(dir, "node_modules/pkg/mipmap-xxxhdpi/ic_launcher.png", makePng());
  writeRel(dir, "dist/mipmap-xxxhdpi/ic_launcher.png", makePng());
  writeRel(dir, "build/AppIcon.appiconset/a.png", makePng());
  writeRel(dir, ".git/mipmap-xxxhdpi/ic_launcher.png", makePng());
  writeRel(dir, ".venv/mipmap-xxxhdpi/ic_launcher.png", makePng());
  writeRel(dir, "target/mipmap-xxxhdpi/ic_launcher.png", makePng());
  writeRel(dir, "a/b/c/mipmap-xxxhdpi/ic_launcher.png", makePng());
  expect(await findProjectIcons(dir)).toEqual([]);
});

test("size limits: ignores files under 100 bytes and over 1 MB", async () => {
  const dir = tmp.dir("ct-ico-size-");
  writeRel(dir, ".claude-icon.png", makePng(MIN_ICON_BYTES - 20));
  writeRel(dir, "icon.png", makePng(MAX_ICON_BYTES + 10));
  expect(await findProjectIcons(dir)).toEqual([]);
  const good = writeRel(dir, "logo.png", makePng(200));
  expect((await first(dir))?.path).toBe(good);
});

test("path safety: manifest traversal (../../etc/passwd), absolute path, and symlink outside project are refused", async () => {
  const outside = tmp.dir("ct-ico-outside-");
  const outsideIcon = writeRel(outside, "secret.png", makePng(200));
  const dir = tmp.dir("ct-ico-safe-");

  symlinkSync(outsideIcon, join(dir, ".claude-icon.png"));
  expect(await findProjectIcons(dir)).toEqual([]);

  symlinkSync(outsideIcon, join(dir, "escape-link.png"));
  writeRel(dir, "manifest.json", JSON.stringify({
    icons: [
      { src: "../../etc/passwd", sizes: "512x512" },
      { src: outsideIcon, sizes: "512x512" },
      { src: "escape-link.png", sizes: "512x512" },
      { src: "https://evil.example/icon.png", sizes: "512x512" },
    ],
  }));
  expect(await findProjectIcons(dir)).toEqual([]);

  const safeIcon = writeRel(dir, "public/imgs/brand.png", makePng(200));
  writeRel(dir, "public/manifest.json", JSON.stringify({
    icons: [{ src: "/imgs/brand.png", sizes: "256x256" }],
  }));
  expect((await first(dir))?.path).toBe(safeIcon);
});

test("cache: read() is non-blocking, caches for 10 min, rescans after RESCAN_MS, and logs unreadable folders once", async () => {
  const dir = tmp.dir("ct-ico-cache-");
  writeRel(dir, "icon.png", makePng(200));
  let now = 1_000_000;
  let calls = 0;
  const store = projectIconStore({ clock: () => now, finder: (root) => { calls++; return findProjectIcons(root); } });

  expect(store.read(dir)).toBeUndefined();
  expect(calls).toBe(0);
  await store.settled(dir);
  expect(calls).toBe(1);
  const got = store.read(dir)?.[0];
  expect(got?.path).toBe(join(dir, "icon.png"));

  now += RESCAN_MS - 1000;
  expect(store.read(dir)?.[0].hash).toBe(got!.hash);
  await store.settled(dir);
  expect(calls).toBe(1);

  writeRel(dir, ".claude-icon.svg", makeSvg(120));
  now += 2000;
  expect(store.read(dir)?.[0].path).toBe(join(dir, "icon.png"));
  await store.settled(dir);
  expect(calls).toBe(2);
  expect(store.read(dir)?.[0].path).toBe(join(dir, ".claude-icon.svg"));

  const errs: unknown[][] = [];
  const origErr = console.error;
  console.error = (...a: unknown[]) => { errs.push(a); };
  try {
    const errStore = projectIconStore({ clock: () => now, finder: async () => {
      const e = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
      e.code = "EACCES";
      throw e;
    } });
    errStore.read("/unreadable/proj");
    await errStore.settled("/unreadable/proj");
    now += RESCAN_MS + 1000;
    errStore.read("/unreadable/proj");
    await errStore.settled("/unreadable/proj");
    expect(errs.filter((a) => a[0] === "[project-icons]").length).toBe(1);
  } finally {
    console.error = origErr;
  }
});

test("overrides: image, svg, and color persist atomically, merge independently, and clear cleans up", async () => {
  const dir = tmp.dir("ct-ico-over-");
  const file = join(dir, "claude-app-project-icons.json");
  const r1 = await setProjectIconImage(file, "project:my-app", makePng(200));
  expect(r1.project).toBe("my-app");
  const stored1 = (await readOverrides(file))["my-app"]?.file;
  expect(stored1).toBeTruthy();
  expect(existsSync(join(dir, "claude-app-project-icons", stored1!))).toBe(true);

  // Setting color keeps stored file
  const c1 = await setProjectColor(file, "my-app", "teal");
  expect(c1).toEqual({ project: "my-app", color: "teal" });
  expect((await readOverrides(file))["my-app"]).toEqual({ file: stored1, color: "teal" });

  // Setting inline SVG replaces stored file while keeping color
  const s1 = await setProjectIconSvg(file, "my-app", '<svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg>');
  expect(s1.mime).toBe("image/svg+xml");
  const stored2 = (await readOverrides(file))["my-app"]?.file;
  expect(stored2).not.toBe(stored1);
  expect((await readOverrides(file))["my-app"]?.color).toBe("teal");
  expect(existsSync(join(dir, "claude-app-project-icons", stored1!))).toBe(false);
  expect(existsSync(join(dir, "claude-app-project-icons", stored2!))).toBe(true);

  // and it is on the disk, not only in memory
  forgetLooks(file);
  expect((await readOverrides(file))["my-app"]).toEqual({ file: stored2, color: "teal" });

  // Clear removes both file and color
  const r3 = await clearProjectLook(file, "project:my-app");
  expect(r3).toEqual({ project: "my-app", cleared: true });
  expect((await readOverrides(file))["my-app"]).toBeUndefined();
  expect(existsSync(join(dir, "claude-app-project-icons", stored2!))).toBe(false);
});

const ask = (store: ReturnType<typeof projectIconStore>, overridesFile: string, projects: Map<string, string | null>, query: string) =>
  handleProjectIconRoute(new Request("http://x/app/api/project-icon?" + query), "/app/api/project-icon", { store, overridesFile, projects, cors: {} }) as Promise<Response>;
const scanned = async (store: ReturnType<typeof projectIconStore>, root: string) => { store.read(root); await store.settled(root); return store.peek(root)!; };

test("a file that is no image is not served, whatever it is called", async () => {
  const dir = tmp.dir("ct-ico-sniff-"), overrides = join(tmp.dir("ct-ico-sniff-o-"), "o.json");
  writeRel(dir, ".env", "FAKE_VALUE=abc123\n".repeat(10));
  symlinkSync(join(dir, ".env"), join(dir, "icon.png"));
  writeRel(dir, "logo.svg", "<?xml version='1.0'?><project><secret>" + "x".repeat(100) + "</secret></project>");
  expect(await findProjectIcons(dir)).toEqual([]);
  const store = projectIconStore(), projects = new Map([["a", dir]]);
  await scanned(store, dir);
  expect((await ask(store, overrides, projects, "project=a")).status).toBe(404);

  // a file that stops being an image after it was found
  const other = tmp.dir("ct-ico-sniff2-");
  writeRel(other, "icon.png", makePng(200));
  const [hit] = await scanned(store, other);
  expect((await ask(store, overrides, new Map([["b", other]]), "project=b&v=" + hit.hash)).status).toBe(200);
  writeRel(other, "icon.png", "FAKE_VALUE=abc123\n".repeat(10));
  expect((await ask(store, overrides, new Map([["b", other]]), "project=b&v=" + hit.hash)).status).toBe(404);

  // the same for a stored override file
  const set = await setProjectIconImage(overrides, "c", makePng(200));
  const name = (await readOverrides(overrides)).c.file!;
  writeFileSync(join(overrides, "..", "claude-app-project-icons", name), "-----BEGIN FAKE KEY-----\n".repeat(10));
  expect((await ask(store, overrides, new Map([["c", null]]), "project=c&v=" + set.v)).status).toBe(404);
  forgetLooks(overrides);
  expect(projectIconFields(store, await loadLooks(overrides), overrides, "c", null)).toEqual({});
});

test("GET serves the projects on the map only, and starts no scan", async () => {
  const dir = tmp.dir("ct-ico-onmap-"), overrides = join(dir, "o.json");
  writeRel(dir, "icon.png", makePng(200));
  let scans = 0;
  const store = projectIconStore({ finder: (root) => { scans++; return findProjectIcons(root); } });
  expect((await ask(store, overrides, new Map(), "project=" + encodeURIComponent("dir:" + dir))).status).toBe(404);
  expect((await ask(store, overrides, new Map([["a", dir]]), "project=a")).status).toBe(404); // not read by the map yet
  await Bun.sleep(5);
  expect(scans).toBe(0);
});

test("a folder that never answers costs one time limit, stalls nothing and is not asked twice", async () => {
  let now = 1_000_000, calls = 0;
  const never = new Promise<never>(() => {});
  const store = projectIconStore({ clock: () => now, timeoutMs: 20, fs: { ...diskFs, realpath: (p) => { calls++; return p.startsWith("/hung") ? never : diskFs.realpath(p); } } });
  const ok = tmp.dir("ct-ico-ok-");
  writeRel(ok, "icon.png", makePng(200));
  const err = console.error;
  console.error = () => {};
  try {
    const at = performance.now();
    expect(store.read("/hung/a")).toBeUndefined(); // the map's read never waits
    expect(performance.now() - at).toBeLessThan(10);
    store.read(ok);
    await store.settled("/hung/a");
    expect(store.peek("/hung/a")).toBeUndefined(); // no answer is not "no icon"
    await store.settled(ok);
    expect(store.peek(ok)).toHaveLength(1);
    const before = calls;
    now += RESCAN_MS + 1;
    store.read("/hung/a");
    await store.settled("/hung/a");
    expect(calls).toBe(before);
  } finally { console.error = err; }
});

test("a template's icon is passed over for the project's own", async () => {
  const vite = Buffer.from("PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHhtbG5zOnhsaW5rPSJodHRwOi8vd3d3LnczLm9yZy8xOTk5L3hsaW5rIiBhcmlhLWhpZGRlbj0idHJ1ZSIgcm9sZT0iaW1nIiBjbGFzcz0iaWNvbmlmeSBpY29uaWZ5LS1sb2dvcyIgd2lkdGg9IjMxLjg4IiBoZWlnaHQ9IjMyIiBwcmVzZXJ2ZUFzcGVjdFJhdGlvPSJ4TWlkWU1pZCBtZWV0IiB2aWV3Qm94PSIwIDAgMjU2IDI1NyI+PGRlZnM+PGxpbmVhckdyYWRpZW50IGlkPSJJY29uaWZ5SWQxODEzMDg4ZmUxZmJjMDFmYjQ2NiIgeDE9Ii0uODI4JSIgeDI9IjU3LjYzNiUiIHkxPSI3LjY1MiUiIHkyPSI3OC40MTElIj48c3RvcCBvZmZzZXQ9IjAlIiBzdG9wLWNvbG9yPSIjNDFEMUZGIj48L3N0b3A+PHN0b3Agb2Zmc2V0PSIxMDAlIiBzdG9wLWNvbG9yPSIjQkQzNEZFIj48L3N0b3A+PC9saW5lYXJHcmFkaWVudD48bGluZWFyR3JhZGllbnQgaWQ9Ikljb25pZnlJZDE4MTMwODhmZTFmYmMwMWZiNDY3IiB4MT0iNDMuMzc2JSIgeDI9IjUwLjMxNiUiIHkxPSIyLjI0MiUiIHkyPSI4OS4wMyUiPjxzdG9wIG9mZnNldD0iMCUiIHN0b3AtY29sb3I9IiNGRkVBODMiPjwvc3RvcD48c3RvcCBvZmZzZXQ9IjguMzMzJSIgc3RvcC1jb2xvcj0iI0ZGREQzNSI+PC9zdG9wPjxzdG9wIG9mZnNldD0iMTAwJSIgc3RvcC1jb2xvcj0iI0ZGQTgwMCI+PC9zdG9wPjwvbGluZWFyR3JhZGllbnQ+PC9kZWZzPjxwYXRoIGZpbGw9InVybCgjSWNvbmlmeUlkMTgxMzA4OGZlMWZiYzAxZmI0NjYpIiBkPSJNMjU1LjE1MyAzNy45MzhMMTM0Ljg5NyAyNTIuOTc2Yy0yLjQ4MyA0LjQ0LTguODYyIDQuNDY2LTExLjM4Mi4wNDhMLjg3NSAzNy45NThjLTIuNzQ2LTQuODE0IDEuMzcxLTEwLjY0NiA2LjgyNy05LjY3bDEyMC4zODUgMjEuNTE3YTYuNTM3IDYuNTM3IDAgMCAwIDIuMzIyLS4wMDRsMTE3Ljg2Ny0yMS40ODNjNS40MzgtLjk5MSA5LjU3NCA0Ljc5NiA2Ljg3NyA5LjYyWiI+PC9wYXRoPjxwYXRoIGZpbGw9InVybCgjSWNvbmlmeUlkMTgxMzA4OGZlMWZiYzAxZmI0NjcpIiBkPSJNMTg1LjQzMi4wNjNMOTYuNDQgMTcuNTAxYTMuMjY4IDMuMjY4IDAgMCAwLTIuNjM0IDMuMDE0bC01LjQ3NCA5Mi40NTZhMy4yNjggMy4yNjggMCAwIDAgMy45OTcgMy4zNzhsMjQuNzc3LTUuNzE4YzIuMzE4LS41MzUgNC40MTMgMS41MDcgMy45MzYgMy44MzhsLTcuMzYxIDM2LjA0N2MtLjQ5NSAyLjQyNiAxLjc4MiA0LjUgNC4xNTEgMy43OGwxNS4zMDQtNC42NDljMi4zNzItLjcyIDQuNjUyIDEuMzYgNC4xNSAzLjc4OGwtMTEuNjk4IDU2LjYyMWMtLjczMiAzLjU0MiAzLjk3OSA1LjQ3MyA1Ljk0MyAyLjQzN2wxLjMxMy0yLjAyOGw3Mi41MTYtMTQ0LjcyYzEuMjE1LTIuNDIzLS44OC01LjE4Ni0zLjU0LTQuNjcybC0yNS41MDUgNC45MjJjLTIuMzk2LjQ2Mi00LjQzNS0xLjc3LTMuNzU5LTQuMTE0bDE2LjY0Ni01Ny43MDVjLjY3Ny0yLjM1LTEuMzctNC41ODMtMy43NjktNC4xMTNaIj48L3BhdGg+PC9zdmc+", "base64");
  const dir = tmp.dir("ct-ico-vite-");
  writeRel(dir, "frontend/public/logo.svg", vite); // the template's file under another name (fantasy-fim)
  expect(await findProjectIcons(dir)).toEqual([]);
  const own = writeRel(dir, "frontend/public/logo.png", makePng(200));
  expect((await findProjectIcons(dir)).map((i) => i.path)).toEqual([own]);

  const copied = tmp.dir("ct-ico-copy-"); // a newer template, known only from the project's own copy
  writeRel(copied, "public/vite.svg", makeSvg(111));
  writeRel(copied, "public/favicon.svg", makeSvg(111));
  writeRel(copied, "src/assets/react.svg", makeSvg(112));
  writeRel(copied, "manifest.json", JSON.stringify({ icons: [{ src: "src/assets/react.svg" }, { src: "public/vite.svg" }] }));
  expect(await findProjectIcons(copied)).toEqual([]);
});

test("what the map cannot use gives way: override to automatic, one automatic to the next", async () => {
  const dir = tmp.dir("ct-ico-verdict-"), overrides = join(tmp.dir("ct-ico-verdict-o-"), "claude-app-project-icons.json");
  writeRel(dir, "public/favicon.png", makePng(200));
  writeRel(dir, "public/favicon.ico", makeIco(200));
  const store = projectIconStore();
  const [a, b] = await scanned(store, dir);
  const set = await setProjectIconImage(overrides, "p", makePng(300));
  const shown = async () => projectIconFields(store, await loadLooks(overrides), overrides, "p", dir).image?.split("v=")[1];
  expect(await shown()).toBe(set.v);
  expect(await recordMaskResult(store, overrides, "p", dir, "0000000000", false)).toBe(false); // not an image of this project
  expect(await recordMaskResult(store, overrides, "p", dir, set.v, false, "no usable silhouette")).toBe(true);
  expect(await shown()).toBe(a.hash);
  await recordMaskResult(store, overrides, "p", dir, a.hash, false);
  expect(await shown()).toBe(b.hash);
  await recordMaskResult(store, overrides, "p", dir, b.hash, false);
  expect(await shown()).toBeUndefined();
  forgetLooks(overrides); // kept across a restart
  expect(await shown()).toBeUndefined();
  expect(chooseIcon(noLooks(), overrides, "p", [a, b])?.v).toBe(a.hash);
});

test("a project is named by id, label or folder, in any case; another name is refused with the known ones", () => {
  const known = [{ id: "coc-bot", label: "coc-bot", folders: ["coc"] }, { id: "dir:/x/Pit-Logo", label: "Pit-Logo", folders: ["Pit-Logo"] }, { id: "home", label: "Home", folders: [] }];
  expect([resolveProject("COC-BOT", known), resolveProject("project:coc", known), resolveProject("pit-logo", known), resolveProject("home", known)]).toEqual(["coc-bot", "coc-bot", "dir:/x/Pit-Logo", "home"]);
  expect(resolveProject("coc_bot", known)).toBeNull();
  expect(projectNotFound("coc_bot", known)).toBe("Project not found: coc_bot. Known: coc-bot, Pit-Logo, Home");
});

test("read-only GET route, auth 403, no POST route, SVG CSP sandbox, chat-map fields, and set_project_look tool (isolated HOME)", async () => {
  const home = tmp.dir("ct-ico-srv-");
  const proj = tmp.dir("ct-ico-proj-");
  const imgFile = join(proj, "custom-badge.svg");
  writeFileSync(imgFile, makeSvg(100));
  writeRel(proj, "public/favicon.png", makePng(220));
  const memory = join(home, "memory"), state = join(home, "state");
  mkdirSync(memory, { recursive: true }); mkdirSync(state, { recursive: true });
  writeFileSync(join(home, "roots.txt"), `${proj} ${home}/project-rules/demo-proj/CLAUDE.md\n`);
  const projects = join(home, ".claude", "projects", "-demo");
  mkdirSync(projects, { recursive: true });
  const cid = "00000000-0000-4000-8000-000000000042";
  writeFileSync(join(projects, cid + ".jsonl"), JSON.stringify({ type: "user", cwd: proj, origin: { kind: "human" }, message: { role: "user", content: "hi" } }) + "\n");

  const script = `
    const { appRoutes, chatMap } = await import("./app-server.ts");
    const { projectIconsHost } = await import("./project-icons.ts");
    const h = process.env.HOME + "/.claude/";
    const makeCtx = (allow) => ({
      allowed: () => allow,
      cors: () => ({}),
      dataDir: h + "projects",
      historyHide: [],
      hideProjectDirs: [],
      defaultCwd: process.env.HOME,
      claudeDir: process.env.HOME + "/.claude",
      mcpFile: h + "claude-app-mcp.json",
      favoritesFile: h + "fav.json",
      titlesFile: h + "titles.json",
      readsFile: h + "reads.json",
      autoTitlesFile: h + "auto.json",
      circles: { roots: process.env.HOME + "/roots.txt", state: process.env.HOME + "/state", memory: process.env.HOME + "/memory" },
    });
    const ctx = makeCtx(true), denied = makeCtx(false);

    // 1. Auth 403 on GET; POST upload route is gone (404/null)
    const s403Get = (await appRoutes(new Request("http://x/app/api/project-icon?project=demo-proj"), "/app/api/project-icon", denied)).status;
    const postRes = await appRoutes(new Request("http://x/app/api/project-icon?project=demo-proj", { method: "POST", body: new Uint8Array(10) }), "/app/api/project-icon", ctx);
    const clearPostRes = await appRoutes(new Request("http://x/app/api/project-icon/clear", { method: "POST", body: JSON.stringify({ project: "demo-proj" }) }), "/app/api/project-icon/clear", ctx);

    // 2. Auto icon served via GET and present on chat-map
    await chatMap(ctx, Date.now());
    await Bun.sleep(100);
    const autoRes = await appRoutes(new Request("http://x/app/api/project-icon?project=demo-proj"), "/app/api/project-icon", ctx);
    const autoMeta = {
      status: autoRes.status,
      ct: autoRes.headers.get("content-type"),
      cc: autoRes.headers.get("cache-control"),
      nosniff: autoRes.headers.get("x-content-type-options"),
      len: (await autoRes.arrayBuffer()).byteLength,
    };
    const mapAuto = await chatMap(ctx, Date.now());
    const projAuto = mapAuto.objects.find((o) => o.id === "project:demo-proj");

    // 3. set_project_look tool: inline SVG + named color, served with CSP: sandbox
    const host = projectIconsHost();
    const tBadSvg = await host.setLook("${cid}", ${JSON.stringify(proj)}, { svg: "<svg><script>x</script></svg>" });
    const tBadColor = await host.setLook("${cid}", ${JSON.stringify(proj)}, { color: "#ff0000" });
    const tSvgColor = await host.setLook("${cid}", ${JSON.stringify(proj)}, {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>',
      color: "teal",
    });
    const mapSvg = await chatMap(ctx, Date.now());
    const projSvg = mapSvg.objects.find((o) => o.id === "project:demo-proj");
    const svgGet = await appRoutes(new Request("http://x" + projSvg.image), "/app/api/project-icon", ctx);
    const svgMeta = {
      status: svgGet.status,
      ct: svgGet.headers.get("content-type"),
      csp: svgGet.headers.get("content-security-policy"),
      nosniff: svgGet.headers.get("x-content-type-options"),
    };

    // 4. set_project_look with numeric hue + path
    const tHue = await host.setLook("${cid}", ${JSON.stringify(proj)}, { path: "custom-badge.svg", color: "215" });
    const mapHue = await chatMap(ctx, Date.now());
    const projHue = mapHue.objects.find((o) => o.id === "project:demo-proj");

    // 5. set_project_look with clear: true reverts to auto icon and drops color
    const tClear = await host.setLook("${cid}", ${JSON.stringify(proj)}, { clear: true });
    const mapCleared = await chatMap(ctx, Date.now());
    const projCleared = mapCleared.objects.find((o) => o.id === "project:demo-proj");

    // unknown project: refused, nothing stored. With only the project: the current look
    const tUnknown = await host.setLook("${cid}", ${JSON.stringify(proj)}, { project: "demo_proj", color: "teal" });
    const tLook = await host.setLook("${cid}", ${JSON.stringify(proj)}, { project: "DEMO-PROJ" });

    // the map's verdict, owner only
    const verdict = (c, body) => appRoutes(new Request("http://x/app/api/project-icon/result", { method: "POST", body: JSON.stringify(body) }), "/app/api/project-icon/result", c);
    const v = new URL("http://x" + projCleared.image).searchParams.get("v");
    const vDenied = (await verdict(denied, { project: "demo-proj", v, ok: false })).status;
    const vOther = (await verdict(ctx, { project: "dir:/etc", v, ok: false })).status;
    const vBad = (await verdict(ctx, { project: "demo-proj" })).status;
    const vOk = (await verdict(ctx, { project: "demo-proj", v, ok: false, reason: "no usable silhouette" })).status;
    const tRejected = await host.setLook("${cid}", ${JSON.stringify(proj)}, {});

    // 6. Client path query parameter is ignored
    const evilGet = await appRoutes(new Request("http://x/app/api/project-icon?project=home&path=/etc/passwd"), "/app/api/project-icon", ctx);

    await Bun.write(h + "out.json", JSON.stringify({
      s403Get, postNull: postRes === null || postRes.status === 404, clearNull: clearPostRes === null || clearPostRes.status === 404,
      autoMeta, projAuto,
      tBadSvg, tBadColor, tSvgColor, projSvg, svgMeta,
      tHue, projHue, tClear, projCleared,
      evilStatus: evilGet.status, tUnknown, tLook, tRejected, vDenied, vOther, vBad, vOk,
    }));
    process.exit(0);
  `;

  const p = Bun.spawn([process.execPath, "-e", script], {
    cwd: import.meta.dir,
    env: { ...process.env, HOME: home, CT_RATION_DIR: home },
    stdout: "ignore",
    stderr: "pipe",
  });
  const err = await new Response(p.stderr).text();
  if (await p.exited) throw new Error(err);
  const r = await Bun.file(join(home, ".claude", "out.json")).json();

  expect(r.s403Get).toBe(403);
  expect(r.postNull).toBe(true);
  expect(r.clearNull).toBe(true);
  expect(r.autoMeta).toMatchObject({
    status: 200,
    ct: "image/png",
    cc: "private, max-age=31536000, immutable",
    nosniff: "nosniff",
  });
  expect(r.autoMeta.len).toBeGreaterThan(200);
  expect(r.projAuto.image).toMatch(/^\/app\/api\/project-icon\?project=demo-proj&v=[0-9a-f]+$/);
  expect(r.projAuto.color).toBeUndefined();
  expect(r.tBadSvg.error).toContain("element not allowed: script");
  expect(r.tBadColor.error).toContain("hue 0-359");
  expect(r.tSvgColor).toMatchObject({ ok: true });
  expect(r.projSvg.color).toBe("teal");
  expect(r.projSvg.image).toMatch(/^\/app\/api\/project-icon\?project=demo-proj&v=[0-9a-f]+$/);
  expect(r.svgMeta).toEqual({
    status: 200,
    ct: "image/svg+xml",
    csp: "sandbox",
    nosniff: "nosniff",
  });
  expect(r.tHue).toMatchObject({ ok: true });
  expect(r.projHue.color).toBe("215");
  expect(r.tClear).toMatchObject({ ok: true });
  expect(r.projCleared.image).toBe(r.projAuto.image);
  expect(r.projCleared.color).toBeUndefined();
  expect(r.evilStatus).toBe(404);
  expect(r.tUnknown.error).toStartWith("Project not found: demo_proj. Known: ");
  expect(r.tUnknown.error).toContain("demo-proj");
  expect(r.tLook.text).toMatch(/^demo-proj\ncolour: default\nicon: automatic .*favicon\.png\nmask: not checked yet$/);
  expect([r.vDenied, r.vOther, r.vBad, r.vOk]).toEqual([403, 404, 400, 200]);
  expect(r.tRejected.text).toContain("icon: none");
  expect(r.tRejected.text).toContain("rejected: no usable silhouette");
}, 30_000);

test("set_project_look is in app-ui MCP server and OWN_TOOLS needs no approval card", async () => {
  const { needsApproval } = await import("./plugins.ts");
  expect(needsApproval({ id: "t1", name: "mcp__app-ui__set_project_look", input: { color: "teal" }, kind: "other" }, "/tmp")).toBe(false);
  const { CHATS_PROMPT } = await import("./chats.ts");
  expect(CHATS_PROMPT).toContain("mcp__app-ui__set_project_look");
  expect(CHATS_PROMPT).not.toContain("mcp__app-ui__set_project_icon");
  const runnerSrc = readFileSync(join(import.meta.dir, "app-runner.ts"), "utf8");
  expect(runnerSrc).toContain('"set_project_look"');
  expect(runnerSrc).not.toContain('"set_project_icon"');
});

// #region a slow or broken scan changes nothing (the box at load 60: nine projects lost their icon)
const quiet = async <T>(run: (lines: string[]) => Promise<T>): Promise<T> => {
  const err = console.error, lines: string[] = [];
  console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try { return await run(lines); } finally { console.error = err; }
};

test("a scan slower than its limit keeps the image field and the route's answer, and is retried longer", async () => {
  const dir = tmp.dir("ct-ico-slow-"), overrides = join(tmp.dir("ct-ico-slow-state-"), "claude-app-project-icons.json");
  writeRel(dir, "icon.png", makePng(200));
  let now = 1_000_000, slow = 0;
  const fs = { ...diskFs, stat: async (p: string) => { if (slow) await Bun.sleep(slow); return diskFs.stat(p); } };
  const store = projectIconStore({ clock: () => now, fs, limits: [40, 2000] });
  const fields = () => projectIconFields(store, noLooks(), overrides, "a", dir);
  await quiet(async (lines) => {
    fields();
    await store.settled(dir);
    const before = fields();
    expect(before.image).toBeDefined();
    slow = 60;
    now += RESCAN_MS + 1;
    expect(fields()).toEqual(before);
    await store.settled(dir);
    expect(fields()).toEqual(before);
    const res = await ask(store, overrides, new Map([["a", dir]]), before.image!.split("?")[1]);
    expect(res.status).toBe(200);
    expect(lines.filter((l) => l.includes("scan over 40 ms"))).toHaveLength(1);
    // the longer limit gets it through, once the abandoned scan has come back
    slow = 1;
    await Bun.sleep(150);
    now += RETRY_MS + 1;
    fields();
    await store.settled(dir);
    expect(fields()).toEqual(before);
    expect(lines).toHaveLength(1);
  });
});

test("a scan that errors keeps the last answer; 'none' is stored only after a scan that completed", async () => {
  const dir = tmp.dir("ct-ico-err-");
  writeRel(dir, "icon.png", makePng(200));
  let now = 1_000_000, broken = false;
  const fail = () => Object.assign(new Error("too many open files"), { code: "EMFILE" });
  const store = projectIconStore({ clock: () => now, fs: { ...diskFs, readFile: async (p) => { if (broken) throw fail(); return diskFs.readFile(p); } } });
  await quiet(async (lines) => {
    store.read(dir);
    await store.settled(dir);
    expect(store.peek(dir)).toHaveLength(1);
    broken = true;
    for (let i = 0; i < 3; i++) { now += RESCAN_MS + 1; store.read(dir); await store.settled(dir); }
    expect(store.peek(dir)).toHaveLength(1);
    expect(lines).toHaveLength(1); // once an hour per project
    broken = false;
    rmSync(join(dir, "icon.png"));
    now += RESCAN_MS + 1;
    store.read(dir);
    await store.settled(dir);
    expect(store.peek(dir)).toEqual([]);
  });
});

test("the last answers are served at once after a restart, also while the rescan is too slow", async () => {
  const dir = tmp.dir("ct-ico-restart-"), overrides = join(tmp.dir("ct-ico-restart-state-"), "claude-app-project-icons.json");
  writeRel(dir, "icon.png", makePng(200));
  const first = projectIconStore();
  projectIconFields(first, noLooks(), overrides, "a", dir);
  await first.settled(dir);
  const before = projectIconFields(first, noLooks(), overrides, "a", dir);
  await first.flushed();
  expect(Object.keys(JSON.parse(readFileSync(projectIconsFoundFile(overrides), "utf8")))).toEqual([dir]);

  const after = projectIconStore({ timeoutMs: 20, finder: () => new Promise<never>(() => {}) });
  await after.restore(projectIconsFoundFile(overrides));
  await quiet(async () => {
    expect(projectIconFields(after, noLooks(), overrides, "a", dir)).toEqual(before);
    await after.settled(dir);
    expect(projectIconFields(after, noLooks(), overrides, "a", dir)).toEqual(before);
    expect((await ask(after, overrides, new Map([["a", dir]]), before.image!.split("?")[1])).status).toBe(200);
  });
});
// #endregion
