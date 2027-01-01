// Unit tests for project-icons.ts: candidate order, size limits, path safety (manifest traversal,
// absolute paths, symlinks out of project), cache & non-blocking background scan, overrides,
// HTTP routes (auth 403, types, limits, SVG sandbox CSP, clear), MCP set_project_icon tool, and chat-map fields.
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync, readFileSync, existsSync, chmodSync, utimesSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import {
  findProjectIcon,
  projectIconStore,
  setProjectIconImage,
  setProjectIconEmoji,
  clearProjectIcon,
  readOverrides,
  sniffImage,
  handleProjectIconRoute,
  MAX_ICON_BYTES,
  MIN_ICON_BYTES,
  RESCAN_MS,
} from "./project-icons";

const tmp = tmpTracker();
afterAll(tmp.clean);

// Minimal valid image bytes >= 100 bytes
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

test("candidate priority order: .claude-icon > root icon/logo > public/* > other asset dirs > manifest > android > ios", () => {
  const dir = tmp.dir("ct-ico-order-");
  // Seed lowest priority first, verify each higher tier wins
  const iosLarge = writeRel(dir, "Assets.xcassets/AppIcon.appiconset/icon-1024.png", makePng(500));
  writeRel(dir, "Assets.xcassets/AppIcon.appiconset/icon-60.png", makePng(150));
  expect(findProjectIcon(dir)?.path).toBe(iosLarge);

  const android = writeRel(dir, "res/mipmap-xxxhdpi/ic_launcher.png", makePng(200));
  expect(findProjectIcon(dir)?.path).toBe(android);

  const manSmall = writeRel(dir, "custom/s64.png", makePng(150));
  const manBig = writeRel(dir, "custom/s512.png", makePng(150));
  writeRel(dir, "manifest.json", JSON.stringify({
    icons: [
      { src: "custom/s64.png", sizes: "64x64" },
      { src: "custom/s512.png", sizes: "512x512" },
    ],
  }));
  expect(findProjectIcon(dir)?.path).toBe(manBig);
  expect(manSmall).not.toBe(manBig);

  const assetsFav = writeRel(dir, "assets/favicon.png", makePng(200));
  expect(findProjectIcon(dir)?.path).toBe(assetsFav);

  const staticFav = writeRel(dir, "static/favicon.svg", makeSvg());
  expect(findProjectIcon(dir)?.path).toBe(staticFav);

  const pubIco = writeRel(dir, "public/favicon.ico", makeIco());
  expect(findProjectIcon(dir)?.path).toBe(pubIco);

  const pubPng = writeRel(dir, "public/favicon.png", makePng());
  expect(findProjectIcon(dir)?.path).toBe(pubPng);

  const pubApple = writeRel(dir, "public/apple-touch-icon.png", makePng());
  expect(findProjectIcon(dir)?.path).toBe(pubApple);

  const pub192 = writeRel(dir, "public/icon-192.png", makePng());
  expect(findProjectIcon(dir)?.path).toBe(pub192);

  const pub512 = writeRel(dir, "public/icon-512.png", makePng());
  expect(findProjectIcon(dir)?.path).toBe(pub512);

  const pubSvg = writeRel(dir, "public/favicon.svg", makeSvg());
  expect(findProjectIcon(dir)?.path).toBe(pubSvg);

  const rootLogo = writeRel(dir, "logo.png", makePng());
  expect(findProjectIcon(dir)?.path).toBe(rootLogo);

  const rootIcon = writeRel(dir, "icon.svg", makeSvg());
  expect(findProjectIcon(dir)?.path).toBe(rootIcon);

  const claudeJpg = writeRel(dir, ".claude-icon.jpg", makeJpg());
  expect(findProjectIcon(dir)?.path).toBe(claudeJpg);

  const claudeSvg = writeRel(dir, ".claude-icon.svg", makeSvg());
  expect(findProjectIcon(dir)?.path).toBe(claudeSvg);
});

test("skips node_modules, .git, dist, build, .venv, target and respects max depth 3", () => {
  const dir = tmp.dir("ct-ico-skip-");
  writeRel(dir, "node_modules/pkg/mipmap-xxxhdpi/ic_launcher.png", makePng());
  writeRel(dir, "dist/mipmap-xxxhdpi/ic_launcher.png", makePng());
  writeRel(dir, "build/AppIcon.appiconset/a.png", makePng());
  writeRel(dir, ".git/mipmap-xxxhdpi/ic_launcher.png", makePng());
  writeRel(dir, ".venv/mipmap-xxxhdpi/ic_launcher.png", makePng());
  writeRel(dir, "target/mipmap-xxxhdpi/ic_launcher.png", makePng());
  // Depth 4 is beyond max depth 3
  writeRel(dir, "a/b/c/mipmap-xxxhdpi/ic_launcher.png", makePng());
  expect(findProjectIcon(dir)).toBeNull();
});

test("size limits: ignores files under 100 bytes and over 1 MB", () => {
  const dir = tmp.dir("ct-ico-size-");
  writeRel(dir, ".claude-icon.png", makePng(MIN_ICON_BYTES - 20)); // < 100 B
  writeRel(dir, "icon.png", makePng(MAX_ICON_BYTES + 10)); // > 1 MB
  expect(findProjectIcon(dir)).toBeNull();
  const good = writeRel(dir, "logo.png", makePng(200));
  expect(findProjectIcon(dir)?.path).toBe(good);
});

test("path safety: manifest traversal (../../etc/passwd), absolute path, and symlink outside project are refused", () => {
  const outside = tmp.dir("ct-ico-outside-");
  const outsideIcon = writeRel(outside, "secret.png", makePng(200));
  const dir = tmp.dir("ct-ico-safe-");

  // 1. Direct symlink at root pointing outside project
  symlinkSync(outsideIcon, join(dir, ".claude-icon.png"));
  expect(findProjectIcon(dir)).toBeNull();

  // 2. Manifest pointing to ../../etc/passwd, an absolute path outside project, and a symlink escaping project
  symlinkSync(outsideIcon, join(dir, "escape-link.png"));
  writeRel(dir, "manifest.json", JSON.stringify({
    icons: [
      { src: "../../etc/passwd", sizes: "512x512" },
      { src: outsideIcon, sizes: "512x512" },
      { src: "escape-link.png", sizes: "512x512" },
      { src: "https://evil.example/icon.png", sizes: "512x512" },
    ],
  }));
  expect(findProjectIcon(dir)).toBeNull();

  // 3. Valid web-root-relative path inside public/ works
  const safeIcon = writeRel(dir, "public/imgs/brand.png", makePng(200));
  writeRel(dir, "public/manifest.json", JSON.stringify({
    icons: [{ src: "/imgs/brand.png", sizes: "256x256" }],
  }));
  expect(findProjectIcon(dir)?.path).toBe(safeIcon);
});

test("cache: read() is non-blocking, caches for 10 min, rescans after RESCAN_MS, and logs unreadable folders once", async () => {
  const dir = tmp.dir("ct-ico-cache-");
  writeRel(dir, "icon.png", makePng(200));
  let now = 1_000_000;
  let calls = 0;
  const store = projectIconStore(() => now, (root) => { calls++; return findProjectIcon(root); });

  // First read returns undefined immediately and schedules background scan
  expect(store.read(dir)).toBeUndefined();
  expect(calls).toBe(0);
  await store.settled(dir);
  expect(calls).toBe(1);
  const first = store.read(dir);
  expect(first?.path).toBe(join(dir, "icon.png"));

  // Within 10 minutes: no rescan
  now += RESCAN_MS - 1000;
  expect(store.read(dir)?.hash).toBe(first?.hash);
  await store.settled(dir);
  expect(calls).toBe(1);

  // After 10 minutes: rescans in background and picks up updated mtime/file
  writeRel(dir, ".claude-icon.svg", makeSvg(120));
  now += 2000;
  expect(store.read(dir)?.path).toBe(join(dir, "icon.png")); // still returns old cached value immediately
  await store.settled(dir);
  expect(calls).toBe(2);
  expect(store.read(dir)?.path).toBe(join(dir, ".claude-icon.svg"));

  // Unreadable folder: error logged at most once
  const errs: unknown[][] = [];
  const origErr = console.error;
  console.error = (...a: unknown[]) => { errs.push(a); };
  try {
    const errStore = projectIconStore(() => now, () => {
      const e = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
      e.code = "EACCES";
      throw e;
    });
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

test("overrides: image and emoji persist atomically, win over auto icon, and clear cleans up", () => {
  const dir = tmp.dir("ct-ico-over-");
  const file = join(dir, "claude-app-project-icons.json");
  const r1 = setProjectIconImage(file, "project:my-app", makePng(200));
  expect(r1.project).toBe("my-app");
  expect(r1.image).toContain("/app/api/project-icon?project=my-app&v=");
  const stored1 = readOverrides(file)["my-app"]?.file;
  expect(stored1).toBeTruthy();
  expect(existsSync(join(dir, "claude-app-project-icons", stored1!))).toBe(true);

  // Switch to emoji: old stored image is removed
  const r2 = setProjectIconEmoji(file, "my-app", "🚀");
  expect(r2).toEqual({ project: "my-app", emoji: "🚀" });
  expect(readOverrides(file)["my-app"]).toEqual({ emoji: "🚀" });
  expect(existsSync(join(dir, "claude-app-project-icons", stored1!))).toBe(false);

  // Clear removes entry
  const r3 = clearProjectIcon(file, "project:my-app");
  expect(r3).toEqual({ project: "my-app", cleared: true });
  expect(readOverrides(file)["my-app"]).toBeUndefined();
});

test("routes, auth 403, SVG CSP sandbox, limits, chat-map fields, and set_project_icon tool (isolated HOME)", async () => {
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

    // 1. Auth 403 on GET / POST / clear
    const s403Get = (await appRoutes(new Request("http://x/app/api/project-icon?project=demo-proj"), "/app/api/project-icon", denied)).status;
    const s403Post = (await appRoutes(new Request("http://x/app/api/project-icon?project=demo-proj", { method: "POST", body: new Uint8Array(10) }), "/app/api/project-icon", denied)).status;
    const s403Clear = (await appRoutes(new Request("http://x/app/api/project-icon/clear", { method: "POST", body: JSON.stringify({ project: "demo-proj" }) }), "/app/api/project-icon/clear", denied)).status;

    // 2. Auto icon served via GET and present on chat-map once background scan finishes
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

    // 3. Reject > 1 MB (413) and bad type (400)
    const big = new Uint8Array(${MAX_ICON_BYTES + 10});
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const bigRes = await appRoutes(new Request("http://x/app/api/project-icon?project=demo-proj", { method: "POST", body: big }), "/app/api/project-icon", ctx);
    const badRes = await appRoutes(new Request("http://x/app/api/project-icon?project=demo-proj", { method: "POST", body: "not an image" }), "/app/api/project-icon", ctx);

    // 4. Upload SVG via multipart/form-data -> served with CSP: sandbox
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/>' + ' '.repeat(80) + '</svg>';
    const fd = new FormData();
    fd.append("project", "demo-proj");
    fd.append("file", new File([svgText], "icon.svg", { type: "image/svg+xml" }));
    const upRes = await appRoutes(new Request("http://x/app/api/project-icon", { method: "POST", body: fd }), "/app/api/project-icon", ctx);
    const upJson = await upRes.json();
    const svgGet = await appRoutes(new Request("http://x" + upJson.image), "/app/api/project-icon", ctx);
    const svgMeta = {
      status: svgGet.status,
      ct: svgGet.headers.get("content-type"),
      csp: svgGet.headers.get("content-security-policy"),
      nosniff: svgGet.headers.get("x-content-type-options"),
    };

    // 5. MCP tool set_project_icon (default project circle = demo-proj): emoji, then path, then clear
    const host = projectIconsHost();
    const tEmoji = await host.setIcon("${cid}", ${JSON.stringify(proj)}, { emoji: "🤖" });
    const mapEmoji = await chatMap(ctx, Date.now());
    const projEmoji = mapEmoji.objects.find((o) => o.id === "project:demo-proj");

    const tPath = await host.setIcon("${cid}", ${JSON.stringify(proj)}, { path: "custom-badge.svg" });
    const mapPath = await chatMap(ctx, Date.now());
    const projPath = mapPath.objects.find((o) => o.id === "project:demo-proj");

    // 6. Clear override via POST /app/api/project-icon/clear -> falls back to auto icon
    const clearRes = await appRoutes(new Request("http://x/app/api/project-icon/clear", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "demo-proj" }) }), "/app/api/project-icon/clear", ctx);
    const mapCleared = await chatMap(ctx, Date.now());
    const projCleared = mapCleared.objects.find((o) => o.id === "project:demo-proj");

    // 7. Path parameter from client is ignored / cannot serve arbitrary files
    const evilGet = await appRoutes(new Request("http://x/app/api/project-icon?project=home&path=/etc/passwd"), "/app/api/project-icon", ctx);

    await Bun.write(h + "out.json", JSON.stringify({
      s403Get, s403Post, s403Clear, autoMeta, projAuto,
      bigStatus: bigRes.status, bigBody: await bigRes.json(),
      badStatus: badRes.status, badBody: await badRes.json(),
      upStatus: upRes.status, upJson, svgMeta,
      tEmoji, projEmoji, tPath, projPath,
      clearStatus: clearRes.status, projCleared,
      evilStatus: evilGet.status,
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

  expect([r.s403Get, r.s403Post, r.s403Clear]).toEqual([403, 403, 403]);
  expect(r.autoMeta).toMatchObject({
    status: 200,
    ct: "image/png",
    cc: "private, max-age=31536000, immutable",
    nosniff: "nosniff",
  });
  expect(r.autoMeta.len).toBeGreaterThan(200);
  expect(r.projAuto.image).toMatch(/^\/app\/api\/project-icon\?project=demo-proj&v=[0-9a-f]+$/);
  expect(r.bigStatus).toBe(413);
  expect(r.bigBody.error).toBe("Icon not saved: file over 1 MB");
  expect(r.badStatus).toBe(400);
  expect(r.badBody.error).toBe("Icon not saved: unsupported image type");
  expect(r.upStatus).toBe(200);
  expect(r.svgMeta).toEqual({
    status: 200,
    ct: "image/svg+xml",
    csp: "sandbox",
    nosniff: "nosniff",
  });
  expect(r.tEmoji).toMatchObject({ ok: true });
  expect(r.projEmoji.emoji).toBe("🤖");
  expect(r.projEmoji.image).toBeUndefined();
  expect(r.tPath).toMatchObject({ ok: true });
  expect(r.projPath.image).toMatch(/^\/app\/api\/project-icon\?project=demo-proj&v=[0-9a-f]+$/);
  expect(r.projPath.emoji).toBeUndefined();
  expect(r.clearStatus).toBe(200);
  expect(r.projCleared.image).toBe(r.projAuto.image);
  expect(r.evilStatus).toBe(404);
}, 30_000);

test("set_project_icon is in app-ui MCP server and OWN_TOOLS needs no approval card", async () => {
  const { needsApproval } = await import("./plugins.ts");
  expect(needsApproval({ id: "t1", name: "mcp__app-ui__set_project_icon", input: { emoji: "🔧" }, kind: "other" }, "/tmp")).toBe(false);
  const { CHATS_PROMPT } = await import("./chats.ts");
  expect(CHATS_PROMPT).toContain("mcp__app-ui__set_project_icon");
  const runnerSrc = readFileSync(join(import.meta.dir, "app-runner.ts"), "utf8");
  expect(runnerSrc).toContain('"set_project_icon"');
});

