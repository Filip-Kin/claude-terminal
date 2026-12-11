// app/build.ts — build the chat SPA with content-hashed asset filenames + a version
// stamp, then generate public/app/index.html pointing at the hashed files.
//
// Why: PWAs go stale because a fixed asset URL (main.js) sits in an HTTP/browser cache.
// Content-hashing means every deploy yields a NEW url (main-<hash>.js) that no cache has,
// while index.html is served no-store so it always points at the current hash. That alone
// makes "just rebuild" ship an update to any fresh load. For already-open tabs / installed
// PWAs, the client polls /app/api/version (this build id) and offers a reload. Structure
// copied from FTA-Buddy's version-poll + reload-toast, minus its cache-first service worker
// (we deliberately don't precache the shell, so there's nothing to go stale).
import { join, basename } from "path";
import { rmSync, mkdirSync, readFileSync, writeFileSync } from "fs";

const APP = import.meta.dir; // app/
const OUT = join(APP, "..", "public", "app");
const ASSETS = join(OUT, "assets");

// clean old hashed files so stale bundles don't pile up
rmSync(ASSETS, { recursive: true, force: true });
mkdirSync(ASSETS, { recursive: true });

// KaTeX stylesheet + fonts for math rendering. Copied on every build because the rm above wipes
// ASSETS; served static (no content hash) and referenced by index.html. The CSS points at fonts/
// with relative urls, so the fonts sit beside it under assets/katex/.
import { cpSync } from "fs";
const KATEX = join(APP, "..", "node_modules", "katex", "dist");
mkdirSync(join(ASSETS, "katex", "fonts"), { recursive: true });
cpSync(join(KATEX, "katex.min.css"), join(ASSETS, "katex", "katex.min.css"));
cpSync(join(KATEX, "fonts"), join(ASSETS, "katex", "fonts"), { recursive: true });

// #region plug-ins: each plug-in's app.tsx becomes a lazy chunk listed in plugins.gen.ts, and its
// styles.css is appended to the app stylesheet. Plug-ins come from the same places the server
// loads them (plugins.ts discoverPlugins: <repo>/plugins + config.json pluginDirs). A plug-in folder
// has no node_modules, so "react", "react-dom" and "@ct/plugin-api" resolve to this repo's copies.
import { discoverPlugins, type PluginConfig } from "../plugins";
const REPO = join(APP, "..");
let pcfg: PluginConfig = {};
try { pcfg = JSON.parse(readFileSync(process.env.CT_CONFIG || join(REPO, "config.json"), "utf8")); } catch { /* no config: repo plugins only */ }
const { found, disabled } = discoverPlugins(pcfg, REPO);
const appPlugins = found.flatMap((f) => ("m" in f && f.m.app && !disabled.has(f.m.id) ? [{ id: f.m.id, path: join(f.dir, f.m.app) }] : []));
for (const f of found) if (!("m" in f)) console.error(`[plugin] ${f.id || f.dir}: ${f.error}`);
// The real plug-in list replaces the committed empty app/plugins.gen.ts inside the bundle only, so a
// build never edits a tracked file (bin/ct-update refuses a checkout with local edits).
const pluginsGen = "export const PLUGIN_APPS = {\n" +
  appPlugins.map((p) => `  ${JSON.stringify(p.id)}: () => import(${JSON.stringify(p.path)}),\n`).join("") + "};\n";
const pluginCss = found.flatMap((f) => ("m" in f && f.m.styles && !disabled.has(f.m.id) ? [`\n/* plugin ${f.m.id} */\n` + readFileSync(join(f.dir, f.m.styles), "utf8")] : [])).join("");
const hostResolve = {
  name: "ct-plugin-deps",
  setup(b: import("bun").PluginBuilder) {
    b.onResolve({ filter: /^\.\/plugins\.gen$/ }, () => ({ path: "plugins.gen", namespace: "ct-plugins" }));
    b.onLoad({ filter: /.*/, namespace: "ct-plugins" }, () => ({ contents: pluginsGen, loader: "ts" }));
    b.onResolve({ filter: /^@ct\/plugin-api$/ }, () => ({ path: join(APP, "plugin-api.ts") }));
    b.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (a) => ({ path: Bun.resolveSync(a.path, APP) }));
  },
};
// #endregion

const res = await Bun.build({
  plugins: [hostResolve],
  entrypoints: [join(APP, "main.tsx")],
  outdir: ASSETS,
  minify: true,
  target: "browser",
  naming: "[name]-[hash].[ext]",
  splitting: true, // wrapped.tsx loads on demand, as its own chunk
});
if (!res.success) {
  for (const l of res.logs) console.error(l);
  process.exit(1);
}
const jsOut = res.outputs.find((o) => o.kind === "entry-point" && o.path.endsWith(".js"));
if (!jsOut) {
  console.error("build produced no .js output");
  process.exit(1);
}
const mainFile = basename(jsOut.path); // main-<hash>.js
const buildId = mainFile.replace(/^main-/, "").replace(/\.js$/, ""); // the content hash

// hash + emit the stylesheet the same way (it isn't part of the JS graph)
const css = Buffer.concat([readFileSync(join(APP, "styles.css")), Buffer.from(pluginCss)]);
const cssHash = Bun.hash(css).toString(16).slice(0, 10);
const cssFile = `styles-${cssHash}.css`;
writeFileSync(join(ASSETS, cssFile), css);

// the version the running client polls; read fresh by /app/api/version, so a rebuild alone
// ships an update (no service restart needed)
writeFileSync(join(OUT, "version.txt"), buildId + "\n");

// generate the served index.html from the template, pointing at the hashed files
let html = readFileSync(join(APP, "index.html"), "utf8");
html = html.replaceAll("%MAIN%", `/app/assets/${mainFile}`).replaceAll("%STYLES%", `/app/assets/${cssFile}`);
writeFileSync(join(OUT, "index.html"), html);

console.log(`chat app built: ${mainFile} + ${cssFile}  (build=${buildId})${appPlugins.length ? `  plug-ins: ${appPlugins.map((p) => p.id).join(", ")}` : ""}`);
