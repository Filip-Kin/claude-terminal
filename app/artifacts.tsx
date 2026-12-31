// artifacts.tsx — a self-contained "artifacts" module for the /app chat surface, giving the
// assistant message the same treatment claude.ai does: plain markdown stays inline, fenced code
// gets a syntax-highlighted card with copy, and anything renderable (HTML, SVG, a React/JSX/TSX
// component, a DOM script, or a mermaid diagram) becomes an inline artifact card that opens a live
// preview in a SANDBOXED iframe.
//
// Self-contained on purpose: the only coupling to main.tsx is the small props contract on
// AssistantContent / ArtifactViewer at the bottom. All styles are injected from here (kept out of
// styles.css), matching the pattern used in voice.tsx. Nothing in this file edits or imports
// main.tsx internals — rewriteLocalRefs is re-implemented locally so the module owns its behaviour.
//
// SECURITY: preview iframes get sandbox="allow-scripts" and NEVER allow-same-origin, so artifact
// code cannot reach the parent origin, its cookies, or localStorage. The parent-side markdown path
// is unchanged from main.tsx (marked + the same local-ref rewrite), so it is no less safe than today.
import { fileDestination } from "./file-destination";
import { pluginViewerFor, openViewer } from "./pluginhost";
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { marked } from "marked";
import { extractMath } from "./mathrender";
import hljs from "highlight.js/lib/common";

// Defensive: match main.tsx's marked config so the module renders identically if used on its own.
marked.setOptions({ gfm: true, breaks: true });

// #region types
export type ArtifactKind = "html" | "svg" | "react" | "js" | "mermaid" | "markdown";

export interface Artifact {
  id: string;          // stable-ish per message (index + content hash) so React keys/panels are stable
  kind: ArtifactKind;
  lang: string;        // the original fence info-string language token (lowercased)
  code: string;        // the raw fenced body
  title: string;       // detected title (html <title>/<h1>, component name) or a kind label
  // Set only for "markdown" artifacts, which come from a .md file opened out of the chat rather
  // than from a fence: the conversation whose download route serves the file, and the note's own
  // directory so refs inside it resolve next to the note instead of in the chat's cwd.
  convId?: string | null;
  baseDir?: string | null;
  writing?: boolean;   // its fence has not closed: the code is not all there yet
}

export type Segment =
  | { type: "markdown"; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "artifact"; artifact: Artifact };

export type ArtifactViewerMode = "panel" | "sheet" | "window"; // window: popped out (popout.tsx)
// #endregion

// #region parsing
// A tiny content hash (djb2) for artifact ids — not cryptographic, just stable per body.
function shortHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const RE_JSX = /(?:return\s*\(?\s*<[A-Za-z]|=>\s*\(?\s*<[A-Za-z]|<[A-Za-z][^>]*>[\s\S]*<\/[A-Za-z])/;
const RE_REACT = /\bReactDOM\b|\bReact\b|from\s*['"]react|require\(\s*['"]react/;
const RE_COMPONENT = /export\s+default|function\s+[A-Z]\w*|const\s+[A-Z]\w*\s*=/;
const RE_DOM = /\bdocument\.|\bwindow\.|getContext\s*\(|requestAnimationFrame|new\s+Chart|\bd3\.|\bTHREE\.|<canvas/;

function looksReact(code: string): boolean {
  return RE_REACT.test(code) || (RE_JSX.test(code) && RE_COMPONENT.test(code));
}
function looksDom(code: string): boolean {
  return RE_DOM.test(code);
}

// Decide whether a fenced block is a previewable artifact and, if so, what kind. Returns null for a
// normal code block (bash, python, json, plain ts, etc.).
function classifyFence(info: string, code: string): ArtifactKind | null {
  const lang = (info.trim().split(/\s+/)[0] || "").toLowerCase();
  switch (lang) {
    case "html":
    case "htm":
      return "html";
    case "svg":
      return "svg";
    case "xml":
      return /<svg[\s>]/i.test(code) ? "svg" : null;
    case "jsx":
    case "tsx":
    case "react":
      return "react";
    case "js":
    case "javascript":
    case "mjs":
    case "ts":
    case "typescript":
      return looksReact(code) ? "react" : looksDom(code) && lang !== "ts" && lang !== "typescript" ? "js" : null;
    case "mermaid":
    case "mmd":
      return "mermaid";
    default:
      return null;
  }
}

function detectTitle(kind: ArtifactKind, code: string): string {
  if (kind === "html" || kind === "js") {
    const t = code.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (t?.[1]?.trim()) return t[1].trim();
    const h = code.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (h?.[1]) return h[1].replace(/<[^>]+>/g, "").trim() || "HTML";
    return kind === "js" ? "Script" : "HTML";
  }
  if (kind === "svg") return "SVG";
  if (kind === "mermaid") return "Diagram";
  // react: name the default-exported / App component
  const m =
    code.match(/export\s+default\s+function\s+([A-Za-z_$][\w$]*)/) ||
    code.match(/function\s+([A-Z][\w$]*)\s*\(/) ||
    code.match(/(?:const|let|var)\s+([A-Z][\w$]*)\s*=/) ||
    code.match(/export\s+default\s+([A-Za-z_$][\w$]*)/);
  return m?.[1] ? `<${m[1]} />` : "React component";
}

// Split an assistant message into ordered segments. Line-based fence scanner (robust to blank lines
// and nested backticks inside a block, and tolerant of an unterminated fence while streaming).
export function parseAssistant(text: string): Segment[] {
  const src = text || "";
  const lines = src.split("\n");
  const segs: Segment[] = [];
  let md: string[] = [];
  const flushMd = () => {
    if (md.length) {
      const joined = md.join("\n");
      if (joined.trim() !== "") segs.push({ type: "markdown", text: joined });
    }
    md = [];
  };

  let i = 0;
  let artIndex = 0;
  const fenceOpen = /^(\s{0,3})(`{3,}|~{3,})(.*)$/;
  while (i < lines.length) {
    const m = lines[i].match(fenceOpen);
    if (m) {
      const marker = m[2];
      const info = m[3] || "";
      // collect until a matching closing fence (same char, >= length, nothing but whitespace after)
      const closeRe = new RegExp(`^\\s{0,3}${marker[0]}{${marker.length},}\\s*$`);
      const body: string[] = [];
      let j = i + 1;
      let closed = false;
      for (; j < lines.length; j++) {
        if (closeRe.test(lines[j])) { closed = true; break; }
        body.push(lines[j]);
      }
      const code = body.join("\n");
      flushMd();
      const kind = classifyFence(info, code);
      if (kind) {
        const lang = (info.trim().split(/\s+/)[0] || "").toLowerCase();
        segs.push({
          type: "artifact",
          artifact: { id: `a${artIndex++}-${shortHash(code)}`, kind, lang, code, title: detectTitle(kind, code), ...(closed ? {} : { writing: true }) },
        });
      } else {
        segs.push({ type: "code", lang: (info.trim().split(/\s+/)[0] || "").toLowerCase(), code });
      }
      i = closed ? j + 1 : j; // skip past the closing fence, or to EOF if never closed
    } else {
      md.push(lines[i]);
      i++;
    }
  }
  flushMd();
  return segs;
}
// #endregion

// #region local-ref rewriting + file helpers
// Download URL for a local path Claude wrote, via the /app proxy route (mirrors main.tsx).
// `v` makes the URL unique per message. Chrome keeps every image a page has shown in an in-memory cache
// keyed by URL and reuses it without asking the server (Cache-Control/ETag never get a say), so a
// second message showing a file Claude overwrote at the same path displayed the old picture. The
// message's position in the thread is stable while it streams and differs from message to message.
export function downloadUrl(convId: string | null | undefined, path: string, v?: string | number): string {
  return `/app/api/download?id=${encodeURIComponent(convId || "")}&path=${encodeURIComponent(path)}${v != null && v !== "" ? `&v=${encodeURIComponent(String(v))}` : ""}`;
}

// True when an href points at a local file Claude produced (not a remote/anchor/data URL).
export function isLocalFileHref(href: string): boolean {
  return !/^(https?:|mailto:|tel:|#|data:|blob:|\/app\/api\/)/i.test(href);
}

// True when an href names a markdown file, which opens in the viewer instead of downloading.
export function isMarkdownHref(href: string): boolean {
  return /\.(md|markdown)(\?[^"]*)?$/i.test(href);
}

// Re-implemented locally (cannot import main.tsx). Same behaviour: local <img>/<a> point at the
// download route; remote/data/blob refs are left alone. Keeps the parent markdown path as safe as today.
// baseDir is set when rendering a .md file in the viewer: a relative ref inside a note means "next
// to the note", not "in the chat's cwd".
function rewriteLocalRefs(html: string, convId: string | null, v?: string | number, baseDir?: string | null): string {
  const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const local = (ref: string) => fileDestination(ref.replace(/&amp;/g, "&"), baseDir);
  const dl = (ref: string) => {
    const { path, fragment } = local(ref);
    return attr(downloadUrl(convId, path, v) + fragment);
  };
  return html
    .replace(/<img([^>]*?)\ssrc="([^"]+)"([^>]*)>/g, (m, pre, src, post) =>
      /^(https?:|data:|blob:|\/app\/api\/)/i.test(src) ? `<img${pre} src="${src}"${post} loading="lazy">` : `<img${pre} src="${dl(src)}"${post} loading="lazy">`)
    .replace(/<a([^>]*?)\shref="([^"]+)"([^>]*)>/g, (m, pre, href, post) => {
      if (/^(https?:|mailto:|#|\/app\/api\/)/i.test(href)) return m;
      // A .md link opens in the in-app viewer (see Markdown's click handler). It keeps a real href
      // so a long-press still offers "download", but no `download`/`target` attribute: on iOS both
      // of those throw you out of the installed PWA into Files or Safari.
      const { path } = local(href);
      if (isMarkdownHref(path)) return `<a${pre} href="${dl(href)}" data-md="${attr(path)}"${post}>`;
      return `<a${pre} href="${dl(href)}" data-local="${attr(path)}"${post} target="_blank" rel="noreferrer" download>`;
    });
}

const EXT_ICON: Record<string, string> = {
  pdf: "📄", zip: "🗜", csv: "📊", xlsx: "📊", xls: "📊", json: "🧾", txt: "📄", md: "📝",
  png: "🖼", jpg: "🖼", jpeg: "🖼", gif: "🖼", svg: "🖼", mp4: "🎬", mov: "🎬", mp3: "🎵", wav: "🎵",
};
function extOf(name: string): string {
  const m = name.match(/\.([A-Za-z0-9]+)$/);
  return m ? m[1].toLowerCase() : "";
}
function fmtBytes(n?: number): string | null {
  if (n == null || !isFinite(n)) return null;
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

// A file card: a thumbnail (images) or type icon, the name and type, and a Download button. The
// body previews: images open in the full-screen viewer (onPreview), a plug-in can handle a local path, and other files open in a new tab
// (the download route serves PDFs, text and images inline). href is the download URL (downloadUrl()).
const IMG_EXT = /^(png|jpe?g|gif|webp|svg|avif|bmp)$/;
function openFileViewer(e: React.MouseEvent, path: string) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  const viewer = pluginViewerFor(path);
  if (!viewer) return;
  e.preventDefault();
  openViewer(viewer.plugin, viewer.id, path);
}

export function FileCard({ href, name, size, onPreview, path }: { href: string; path?: string; name: string; size?: number; onPreview?: (src: string) => void }) {
  const ext = extOf(name);
  const isImg = IMG_EXT.test(ext);
  const icon = EXT_ICON[ext] || "📎";
  const sz = fmtBytes(size);
  return (
    <div className="ct-file-card">
      <a
        className="ct-file-open" href={href} target="_blank" rel="noreferrer" title={name}
        onClick={isImg && onPreview ? (e) => { e.preventDefault(); e.stopPropagation(); onPreview(href); } : path ? (e) => openFileViewer(e, path) : undefined}
      >
        {isImg ? <img className="ct-file-thumb" src={href} alt="" loading="lazy" /> : <span className="ct-file-ic" aria-hidden>{icon}</span>}
        <span className="ct-file-meta">
          <span className="ct-file-name">{name}</span>
          <span className="ct-file-sub">{ext ? ext.toUpperCase() : "FILE"}{sz ? ` · ${sz}` : ""}</span>
        </span>
      </a>
      <a className="ct-file-btn" href={href} download={name} title={`Download ${name}`}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12" /><path d="M7 11l5 5 5-5" /><path d="M5 21h14" /></svg>
        Download
      </a>
    </div>
  );
}

// Local files a reply links to ([name](path), not ![image](path) embeds and not web links), deduped
// in order. Each gets a FileCard under the message; the inline link stays in the prose.
const MD_LINK = /(^|[^!])\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^)\s>]+))(?:\s+"[^"]*")?\)/g;
function localFileLinks(md: string): string[] {
  const out: string[] = [];
  for (const m of md.matchAll(MD_LINK)) {
    const href = m[3] || m[4];
    if (/^(https?:|mailto:|tel:|#|data:|blob:|\/app\/api\/|\/\/)/i.test(href)) continue;
    if (!/\.[A-Za-z0-9]{1,6}$/.test(fileDestination(href).path)) continue; // a file has an extension; skips bare dirs and anchors
    if (!out.includes(href)) out.push(href);
  }
  return out;
}
// #endregion

// #region CodeBlock
function CopyButton({ text, className }: { text: string; className?: string }) {
  const [done, setDone] = useState(false);
  const onCopy = useCallback(async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const ta = document.createElement("textarea");
        ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
      }
      setDone(true); setTimeout(() => setDone(false), 1400);
    } catch { /* clipboard blocked — no-op */ }
  }, [text]);
  return (
    <button className={"ct-copy" + (className ? " " + className : "") + (done ? " done" : "")} onClick={onCopy} title="Copy">
      {done ? (
        <><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>Copied</>
      ) : (
        <><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>Copy</>
      )}
    </button>
  );
}

// Syntax-highlighted code card with a language header + copy. Highlighting via highlight.js common
// bundle; unknown languages fall back to auto-detect.
export function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const html = useMemo(() => {
    const language = (lang || "").toLowerCase();
    try {
      if (language && hljs.getLanguage(language)) return hljs.highlight(code, { language, ignoreIllegals: true }).value;
      return hljs.highlightAuto(code).value;
    } catch {
      // fall back to escaped plain text
      return code.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string));
    }
  }, [code, lang]);
  return (
    <div className="ct-code">
      <div className="ct-code-head">
        <span className="ct-code-lang">{lang || "text"}</span>
        <CopyButton text={code} />
      </div>
      <pre className="hljs"><code dangerouslySetInnerHTML={{ __html: html }} /></pre>
    </div>
  );
}
// #endregion

// #region iframe document builders
// Escape a string that is being injected between <script>…</script> so a literal "</script>" in the
// content cannot terminate the tag early. (Only for injected JS/strings, not for full HTML docs.)
function escScriptClose(s: string): string {
  return s.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

const IFRAME_RESET = `*{box-sizing:border-box}html,body{margin:0}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#fff;color:#111;padding:0}#root{min-height:100vh}pre.__art_err{white-space:pre-wrap;word-break:break-word;font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;color:#b00020;background:#fff5f5;border:1px solid #ffd3d3;border-radius:8px;padding:12px;margin:14px}`;

const REACT_CDN = `<script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script><script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>`;

// Wrap a partial HTML fragment into a full document; pass full docs through untouched.
function htmlDoc(code: string): string {
  if (/^\s*<!doctype|^\s*<html[\s>]/i.test(code)) return code;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${IFRAME_RESET}</style></head><body>${code}</body></html>`;
}

function svgDoc(code: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${IFRAME_RESET}html,body{height:100%}body{display:flex;align-items:center;justify-content:center;padding:16px}svg{max-width:100%;max-height:100%;height:auto}</style></head><body>${code}</body></html>`;
}

// A DOM/canvas script: give it a #root + #app mount point and run it after load.
function jsDoc(code: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${IFRAME_RESET}</style></head><body><div id="root"></div><div id="app"></div><script>try{\n${escScriptClose(code)}\n}catch(e){document.body.innerHTML='<pre class="__art_err">'+String((e&&e.stack)||e).replace(/</g,'&lt;')+'</pre>';}<\/script></body></html>`;
}

function mermaidDoc(code: string): string {
  const json = escScriptClose(JSON.stringify(code));
  return `<!doctype html><html><head><meta charset="utf-8"><style>${IFRAME_RESET}html,body{height:100%}body{display:flex;align-items:center;justify-content:center;padding:16px}#root{max-width:100%}svg{max-width:100%;height:auto}</style></head><body><div id="root"></div><script type="module">import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';mermaid.initialize({startOnLoad:false});try{const {svg}=await mermaid.render('m',${json});document.getElementById('root').innerHTML=svg;}catch(e){document.body.innerHTML='<pre class="__art_err">'+String((e&&e.message)||e).replace(/</g,'&lt;')+'</pre>';}<\/script></body></html>`;
}

// @babel/standalone is loaded lazily from a CDN (script injection) rather than bundled: the app's
// build (app/build.ts) does not enable Bun code-splitting, so a bundled dynamic import would inline
// Babel (~2.3MB min) into the eager shell. The npm package stays installed for the pinned version +
// types; at runtime we fetch the matching build the first time a React artifact is opened, mirroring
// the way the preview iframe already pulls React from unpkg. Cached after the first load.
interface BabelStandalone {
  transform: (code: string, opts: Record<string, unknown>) => { code?: string | null };
}
const BABEL_CDN = "https://unpkg.com/@babel/standalone@8.0.4/babel.min.js";
let babelPromise: Promise<BabelStandalone> | null = null;
function loadBabel(): Promise<BabelStandalone> {
  if (babelPromise) return babelPromise;
  babelPromise = new Promise<BabelStandalone>((resolve, reject) => {
    const w = window as unknown as { Babel?: BabelStandalone };
    if (w.Babel) return resolve(w.Babel);
    const s = document.createElement("script");
    s.src = BABEL_CDN; s.async = true;
    s.onload = () => (w.Babel ? resolve(w.Babel) : reject(new Error("Babel failed to initialise")));
    s.onerror = () => { babelPromise = null; reject(new Error("Could not load the JSX transpiler (network blocked?)")); };
    document.head.appendChild(s);
  });
  return babelPromise;
}

// Transpile React/JSX/TSX to browser-runnable JS. Modules are converted to CommonJS so
// `import`/`export` are legal inside a classic <script>, and a tiny require() shim maps
// react/react-dom to the UMD globals.
async function reactDoc(code: string): Promise<string> {
  const Babel = await loadBabel();
  const out = Babel.transform(code, {
    filename: "artifact.tsx",
    // classic runtime => React.createElement against the UMD global (the React UMD build does not
    // expose the automatic jsx-runtime); commonjs => import/export are legal in a classic <script>.
    presets: [["react", { runtime: "classic" }], "typescript", ["env", { modules: "commonjs", targets: { chrome: "90" } }]],
  });
  const js = out.code || "";
  const body = escScriptClose(js);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${IFRAME_RESET}</style>${REACT_CDN}</head><body><div id="root"></div><script>
(function(){
  try{
    var module={exports:{}};var exports=module.exports;
    function require(m){
      if(m==='react')return window.React;
      if(m==='react-dom'||m==='react-dom/client')return window.ReactDOM;
      if(m==='react/jsx-runtime'||m==='react/jsx-dev-runtime')return window.React;
      throw new Error("Cannot import '"+m+"' in an artifact preview");
    }
${body}
    var Comp=(module.exports&&(module.exports.default||module.exports.App||module.exports.Main))||(typeof App!=='undefined'?App:null);
    if(!Comp)throw new Error('No default export or component named App was found to render.');
    var root=window.ReactDOM.createRoot(document.getElementById('root'));
    root.render(window.React.createElement(Comp));
  }catch(e){document.body.innerHTML='<pre class="__art_err">'+String((e&&e.stack)||e).replace(/</g,'&lt;')+'</pre>';}
})();
window.addEventListener('error',function(ev){var b=document.getElementById('root');if(b&&!b.hasChildNodes()){document.body.innerHTML='<pre class="__art_err">'+String(ev.message).replace(/</g,'&lt;')+'</pre>';}});
<\/script></body></html>`;
}

// Standalone document for a viewed .md file. The in-app preview renders markdown with the app's
// own styles; this is only what "open in a new tab" and a saved copy get.
function mdDoc(code: string): string {
  const body = marked.parse(code) as string;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${IFRAME_RESET}body{max-width:44rem;margin:0 auto;padding:24px 20px 60px;line-height:1.6}img{max-width:100%}pre{overflow-x:auto;background:#f6f6f4;padding:12px;border-radius:8px}code{font-family:ui-monospace,Menlo,Consolas,monospace}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:6px 9px}</style></head><body>${body}</body></html>`;
}

async function buildArtifactDoc(a: Artifact): Promise<string> {
  switch (a.kind) {
    case "html": return htmlDoc(a.code);
    case "svg": return svgDoc(a.code);
    case "js": return jsDoc(a.code);
    case "mermaid": return mermaidDoc(a.code);
    case "react": return reactDoc(a.code);
    case "markdown": return mdDoc(a.code);
  }
}

const DOWNLOAD_EXT: Record<ArtifactKind, string> = { html: "html", svg: "svg", js: "js", mermaid: "mmd", react: "jsx", markdown: "md" };
// #endregion

// #region ArtifactCard
function KindIcon({ kind }: { kind: ArtifactKind }) {
  const common = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  if (kind === "svg") return (<svg {...common}><path d="M3 3h18v18H3z" /><path d="M8 12l2.5 3L16 8" /></svg>);
  if (kind === "react") return (<svg {...common}><circle cx="12" cy="12" r="1.6" /><ellipse cx="12" cy="12" rx="10" ry="4" /><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(60 12 12)" /><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(120 12 12)" /></svg>);
  if (kind === "mermaid") return (<svg {...common}><rect x="3" y="4" width="7" height="5" rx="1" /><rect x="14" y="15" width="7" height="5" rx="1" /><path d="M6.5 9v3.5A2.5 2.5 0 0 0 9 15h5.5" /></svg>);
  if (kind === "markdown") return (<svg {...common}><path d="M6 3h8l5 5v13H6z" /><path d="M14 3v5h5" /><path d="M9 13h6" /><path d="M9 17h4" /></svg>);
  // html / js
  return (<svg {...common}><path d="M8 3L3 12l5 9" /><path d="M16 3l5 9-5 9" /></svg>);
}

const KIND_LABEL: Record<ArtifactKind, string> = { html: "HTML", svg: "SVG", react: "React", js: "Script", mermaid: "Diagram", markdown: "Markdown" };

// Compact inline card. Tap "Open" (or the card) to launch the viewer.
// `streaming`: the reply is still being written. A fence left open by a turn that ended opens all the same.
export function ArtifactCard({ artifact, onOpen, streaming = true }: { artifact: Artifact; onOpen: (a: Artifact) => void; streaming?: boolean }) {
  const writing = !!artifact.writing && streaming;
  return (
    <button className="ct-art-card" disabled={writing} onClick={() => onOpen(artifact)} title={writing ? artifact.title : `Open ${artifact.title}`}>
      <span className="ct-art-thumb" aria-hidden><KindIcon kind={artifact.kind} /></span>
      <span className="ct-art-meta">
        <span className="ct-art-title">{artifact.title}</span>
        <span className="ct-art-kind">{KIND_LABEL[artifact.kind]}{writing ? "" : " · click to open"}</span>
      </span>
      <span className="ct-art-open">{writing ? "Writing" : "Open"}<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M7 17L17 7" /><path d="M8 7h9v9" /></svg></span>
    </button>
  );
}
// #endregion

// #region ArtifactViewer
const headIcon = { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
export const PopOutButton = ({ onClick }: { onClick: () => void }) => (
  <button className="ct-av-btn" onClick={onClick} title="Pop out" aria-label="Pop out"><svg {...headIcon}><path d="M14 4h6v6" /><path d="M20 4l-9 9" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg></button>
);
export const BackToPanelButton = ({ onClick }: { onClick: () => void }) => (
  <button className="ct-av-btn ct-av-back" onClick={onClick}><svg {...headIcon}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M14 4v16" /></svg><span>Back to panel</span></button>
);
type Tab = "preview" | "source";

// The live renderer. Works as an embedded right-hand panel (mode="panel", fills its container) or as
// a full-screen sheet (mode="sheet"). main.tsx chooses which based on viewport width.
export function ArtifactViewer({ artifact, mode, onClose, onOpen, onPopOut, onBack }: { artifact: Artifact; mode: ArtifactViewerMode; onClose?: () => void; onOpen?: (a: Artifact) => void; onPopOut?: () => void; onBack?: (() => void) | null }) {
  const [tab, setTab] = useState<Tab>("preview");
  const [doc, setDoc] = useState<string>("");
  const [err, setErr] = useState<string | null>(null);
  const [building, setBuilding] = useState(true);

  useEffect(() => {
    let live = true;
    setBuilding(true); setErr(null);
    buildArtifactDoc(artifact)
      .then((d) => { if (live) { setDoc(d); setBuilding(false); } })
      .catch((e: unknown) => { if (live) { setErr(e instanceof Error ? e.message : String(e)); setBuilding(false); } });
    return () => { live = false; };
  }, [artifact.id, artifact.code, artifact.kind]);

  // Esc closes the full-screen sheet.
  useEffect(() => {
    if (mode !== "sheet") return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, onClose]);

  const download = useCallback(() => {
    const blob = new Blob([artifact.code], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `${(artifact.title || "artifact").replace(/[^\w.-]+/g, "_").slice(0, 40) || "artifact"}.${DOWNLOAD_EXT[artifact.kind]}`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }, [artifact]);

  const openInTab = useCallback(() => {
    if (!doc) return;
    const blob = new Blob([doc], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }, [doc]);

  return (
    <div className={"ct-av ct-av-" + mode}>
      <div className="ct-av-head">
        <div className="ct-av-tabs">
          <button className={"ct-av-tab" + (tab === "preview" ? " on" : "")} onClick={() => setTab("preview")}>Preview</button>
          <button className={"ct-av-tab" + (tab === "source" ? " on" : "")} onClick={() => setTab("source")}>Source</button>
        </div>
        <div className="ct-av-title" title={artifact.title}>{artifact.title}</div>
        <div className="ct-av-actions">
          <CopyButton text={artifact.code} className="ct-av-btn" />
          <button className="ct-av-btn" onClick={download} title="Download source"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12" /><path d="M7 11l5 5 5-5" /><path d="M5 21h14" /></svg>Save</button>
          {onPopOut ? <PopOutButton onClick={onPopOut} /> : (
              <button className="ct-av-btn" onClick={openInTab} disabled={!doc} title="Open preview in a new tab"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M14 4h6v6" /><path d="M20 4l-9 9" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></svg></button>
          )}
          {onBack && <BackToPanelButton onClick={onBack} />}
          {onClose && (
            <button className="ct-av-close" onClick={onClose} title="Close">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>
          )}
        </div>
      </div>
      <div className={"ct-av-body" + (artifact.kind === "markdown" && tab === "preview" ? " ct-av-mdbody" : "")}>
        {tab === "preview" && artifact.kind === "markdown" ? (
          // Rendered with the app's own markdown styles: dark theme, KaTeX, and .md links inside the
          // note open the next note in this same viewer.
          <div className="ct-av-md md-root"><Markdown text={artifact.code} convId={artifact.convId ?? null} baseDir={artifact.baseDir} onOpenArtifact={onOpen} /></div>
        ) : tab === "preview" ? (
          err ? (
            <div className="ct-av-error"><b>Could not render this artifact</b><pre>{err}</pre></div>
          ) : building ? (
            <div className="ct-av-loading"><span className="ct-av-spin" />Rendering…</div>
          ) : (
            <iframe
              className="ct-av-frame"
              title={artifact.title}
              sandbox="allow-scripts allow-popups allow-forms allow-modals"
              srcDoc={doc}
            />
          )
        ) : (
          <div className="ct-av-source"><CodeBlock code={artifact.code} lang={artifact.lang || artifact.kind} /></div>
        )}
      </div>
    </div>
  );
}
// #endregion

// #region AssistantContent (drop-in replacement for main.tsx's <Assistant>)
function Markdown({ text, convId, v, baseDir, onOpenArtifact }: { text: string; convId: string | null; v?: string | number; baseDir?: string | null; onOpenArtifact?: (a: Artifact) => void }) {
  const html = useMemo(() => { const { text: pre, restore } = extractMath(text || ""); return rewriteLocalRefs(restore(marked.parse(pre) as string), convId, v, baseDir); }, [text, convId, v, baseDir]);
  // Tapping a .md link fetches the file and opens it in the artifact viewer (split panel on a wide
  // screen, full-screen sheet on a phone). Without this the link is a download, which on iOS leaves
  // the PWA. fetch() ignores the route's Content-Disposition, so no server change is needed to read.
  const onClick = useCallback((e: React.MouseEvent) => {
    // A plug-in viewer for this file type opens it in a panel instead of downloading it.
    const loc = (e.target as HTMLElement).closest?.("a[data-local]") as HTMLAnchorElement | null;
    if (loc) {
      const lp = loc.getAttribute("data-local") || "";
      openFileViewer(e, lp);
      return;
    }
    const a = (e.target as HTMLElement).closest?.("a[data-md]") as HTMLAnchorElement | null;
    if (!a) return;
    e.preventDefault(); // never navigate the PWA itself to the attachment response
    // No viewer to open into (the spawned-work transcript renderer mounts this without one): a new
    // tab is the old behaviour and keeps the chat where it is.
    if (!onOpenArtifact) { window.open(a.href, "_blank", "noopener"); return; }
    const path = a.getAttribute("data-md") || "";
    const href = a.href;
    fetch(href)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((code) => onOpenArtifact({
        id: `md-${shortHash(path)}`,
        kind: "markdown",
        lang: "markdown",
        code,
        title: path.split("/").pop() || "note.md",
        convId,
        baseDir: path.includes("/") ? path.replace(/\/[^/]*$/, "") : null,
      }))
      .catch(() => { window.open(href, "_blank", "noopener"); }); // unreadable path — fall back to the download
  }, [onOpenArtifact, convId]);
  return <div className="md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

// Renders a whole assistant message: markdown runs, code cards, artifact cards, and an image
// lightbox. onOpenArtifact is called when a card is opened — main.tsx owns where <ArtifactViewer>
// goes (split-screen panel on desktop, full-screen sheet on mobile).
export function AssistantContent({ text, convId, onOpenArtifact, v, streaming }: { text: string; convId?: string | null; onOpenArtifact?: (a: Artifact) => void; v?: string | number; streaming?: boolean }) {
  const segs = useMemo(() => parseAssistant(text), [text]);
  const cid = convId ?? null;
  const files = useMemo(() => localFileLinks(segs.filter((x) => x.type === "markdown").map((x: any) => x.text).join("\n")), [segs]);

  // Tap an inline image to open a lightbox (images already resolve via rewriteLocalRefs).
  const onImgClick = useCallback((e: React.MouseEvent) => {
    const t = e.target as HTMLElement;
    if (t.tagName === "IMG") { const src = (t as HTMLImageElement).currentSrc || (t as HTMLImageElement).src; if (src) { e.preventDefault(); openLightbox(src); } }
  }, []);

  return (
    <div className="md-root" onClick={onImgClick}>
      {segs.map((s, i) => {
        if (s.type === "markdown") return <Markdown key={i} text={s.text} convId={cid} v={v} onOpenArtifact={onOpenArtifact} />;
        if (s.type === "code") return <CodeBlock key={i} code={s.code} lang={s.lang} />;
        return <ArtifactCard key={s.artifact.id} artifact={s.artifact} streaming={streaming} onOpen={(a) => onOpenArtifact?.(a)} />;
      })}
      {files.length > 0 && (
        <div className="ct-file-row">
          {files.map((f) => {
            const { path, fragment } = fileDestination(f);
            return <FileCard key={f} path={path} href={downloadUrl(cid, path, v) + fragment} name={path.split("/").pop() || path} onPreview={openLightbox} />;
          })}
        </div>
      )}
    </div>
  );
}

// The open image lives in a module store and renders once at the app root (LightboxHost), not inside
// the message that owns the image: a message block re-renders or leaves the mounted window when new
// chat or tool events arrive, and the viewer must stay open through that. The store holds the images
// to step through as URLs, read once at open time, so later re-renders cannot change the set.

// Every image in a conversation that opens in the viewer: a user's attachment, an inline image in a
// reply, and an image file card's thumbnail. Document order is on-screen order.
const LIGHT_IMGS = "img.msg-img-zoom, .md-root img";
const LIGHT_ROOTS = ".thread, .sv-body"; // the chat, and the spawned-work transcript

// openLightbox gets only a URL. The clicked element says which of two equal pictures it was.
let clickedImg: HTMLImageElement | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    const el = t?.closest(".ct-file-open")?.querySelector("img") ?? t;
    clickedImg = el instanceof HTMLImageElement && el.matches(LIGHT_IMGS) ? el : null;
  }, true);
}

// Back belongs to the viewer while it is up: a sheet under it (spawned work) must not also act, neither
// on that Back nor on the one that drops the viewer's entry when it is closed from its own controls.
// Added at import, ahead of any sheet's listener: Chromium runs window listeners in the order they were
// added, capture or not.
let lightBack: (() => void) | null = null; // the open viewer's close
let dropping = false;                      // our own history.back() is on its way
const afterDrop: (() => void)[] = [];      // what waits for that back to finish
// Resolves once a closing overlay's own back is done: an address set before it would be undone by it.
export const backSettled = (): Promise<void> => new Promise((done) => { if (dropping) afterDrop.push(done); else done(); });
if (typeof window !== "undefined") {
  window.addEventListener("popstate", (e) => {
    if (!dropping && !lightBack) return;
    e.stopImmediatePropagation();
    if (dropping) { dropping = false; afterDrop.splice(0).forEach((f) => f()); } else lightBack?.();
  }, true);
}

// One history entry while something is over the page: the phone's back button closes it. Closing it from its
// own controls drops the entry; after a real Back it is already gone. onClose is read through a ref and the
// effect runs once per mount: the owner passes a new closure on every render, and re-running the effect
// would call history.back(), whose popstate then closes what is open.
export function useBackEntry(onClose: () => void) {
  const popped = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    let entered = false, gone = false;
    const enter = () => {
      if (gone) return;
      entered = true;
      history.pushState({ ctLightbox: true }, "");
      lightBack = () => { popped.current = true; closeRef.current(); };
    };
    // One dialog closing as another opens: the push must not race the first one's back.
    if (dropping) afterDrop.push(enter); else enter();
    return () => {
      gone = true;
      if (!entered) return;
      lightBack = null;
      if (popped.current) return;
      dropping = true;
      history.back();
    };
  }, []);
}

// The chat mounts only its newest blocks. Its owner registers how to mount the rest (synchronously,
// without moving the view); only opening the viewer calls it.
let mountAll: (() => void) | null = null;
export const registerMountAll = (f: () => void) => { mountAll = f; return () => { if (mountAll === f) mountAll = null; }; };

// `base` is where the picture first in the opening set now sits: pictures added before it move the
// index, and index - base still names the same picture.
type LightState = { els: HTMLImageElement[]; set: string[]; index: number; base: number };
let light: LightState | null = null;
let opening = 0;
const lightSubs = new Set<() => void>();
const setLight = (next: LightState | null) => { light = next; lightSubs.forEach((f) => f()); };
const absUrl = (u: string) => new URL(u, location.href).href;
const collect = (root: Element | null) => {
  const els = root ? Array.from(root.querySelectorAll<HTMLImageElement>(LIGHT_IMGS)).filter((el) => el.getAttribute("src")) : [];
  return { els, set: els.map((el) => absUrl(el.currentSrc || el.src)) };
};
// Mount the whole chat, then rebuild the set around the picture now showing.
const extendLight = (root: Element, token: number) => {
  if (!light || token !== opening || !mountAll) return;
  mountAll();
  const all = collect(root);
  const url = light.set[light.index]!;
  let index = all.els.indexOf(light.els[light.index]!);
  if (index < 0) { // a re-render replaced the element: same distance from the end, else the last copy
    index = all.set.length - (light.set.length - light.index);
    if (all.set[index] !== url) index = all.set.lastIndexOf(url);
  }
  if (index >= 0) setLight({ ...all, index, base: light.base + index - light.index });
};
export const openLightbox = (src: string) => {
  const want = absUrl(src);
  const root = clickedImg?.closest(LIGHT_ROOTS) ?? document.querySelector(".thread");
  const { els, set } = collect(root);
  let index = clickedImg ? els.indexOf(clickedImg) : -1;
  if (set[index] !== want) index = set.indexOf(want);
  clickedImg = null;
  const token = ++opening;
  setLight(index < 0 ? { els: [], set: [want], index: 0, base: 0 } : { els, set, index, base: 0 });
  // After a paint, so the picture shows before a long chat's blocks are built.
  if (index >= 0 && root?.matches(".thread")) requestAnimationFrame(() => setTimeout(() => extendLight(root, token), 0));
};
const closeLightbox = () => setLight(null);
const stepLightbox = (by: -1 | 1) => {
  if (!light) return;
  const index = light.index + by;
  if (index >= 0 && index < light.set.length) setLight({ ...light, index });
};
const subLight = (f: () => void) => { lightSubs.add(f); return () => { lightSubs.delete(f); }; };
export function LightboxHost() {
  const cur = useSyncExternalStore(subLight, () => light);
  // No key: one mount per opening, so stepping keeps the one history entry.
  return cur ? <Lightbox set={cur.set} index={cur.index} pos={cur.index - cur.base} onStep={stepLightbox} onClose={closeLightbox} /> : null;
}

// Full-screen image viewer with its own pinch-zoom + pan (never the page's), and Android-back-to-close.
// touch-action:none stops the browser from turning a pinch on the image into a page zoom; the gesture
// math drives a CSS transform on the image instead. On open it pushes a history entry so the phone's
// back button (a popstate) closes the viewer rather than navigating the SPA away.
function Lightbox({ set, index, pos, onStep, onClose }: { set: string[]; index: number; pos: number; onStep: (by: -1 | 1) => void; onClose: () => void }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const st = useRef({ s: 1, tx: 0, ty: 0 });
  const pts = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; s: number; mx: number; my: number } | null>(null);
  const tap = useRef<{ x: number; y: number; img: boolean; moved: boolean; swipe: boolean } | null>(null);
  const lastTap = useRef(0);
  const [zoomed, setZoomed] = useState(false);

  useBackEntry(onClose);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Zoom and pan belong to one picture. Reset before the next one's element mounts.
  const step = (by: -1 | 1) => {
    if (index + by < 0 || index + by >= set.length) return;
    st.current = { s: 1, tx: 0, ty: 0 };
    pinch.current = null; tap.current = null; lastTap.current = 0;
    setZoomed(false);
    onStep(by);
  };
  const stepRef = useRef(step);
  stepRef.current = step;
  // Escape closes, left / right arrows step. Capture phase, so nothing behind sees them. An arrow with a
  // modifier stays the browser's (Alt+Left is Back).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); closeRef.current(); return; }
      if ((e.key !== "ArrowLeft" && e.key !== "ArrowRight") || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault(); e.stopPropagation();
      stepRef.current(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const apply = () => { const el = imgRef.current; if (el) el.style.transform = `translate(${st.current.tx}px,${st.current.ty}px) scale(${st.current.s})`; };
  const clampT = () => {
    const r = wrapRef.current?.getBoundingClientRect(); if (!r) return;
    const mx = (r.width * (st.current.s - 1)) / 2, my = (r.height * (st.current.s - 1)) / 2;
    st.current.tx = Math.max(-mx, Math.min(mx, st.current.tx));
    st.current.ty = Math.max(-my, Math.min(my, st.current.ty));
  };
  // Zoom to `s2` keeping the focal screen point (fx,fy) fixed. transform-origin is the element centre.
  const zoomAt = (fx: number, fy: number, s2: number) => {
    const r = wrapRef.current?.getBoundingClientRect(); if (!r) return;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const s1 = st.current.s; s2 = Math.max(1, Math.min(6, s2));
    st.current.tx = st.current.tx * (s2 / s1) + (fx - cx) * (1 - s2 / s1);
    st.current.ty = st.current.ty * (s2 / s1) + (fy - cy) * (1 - s2 / s1);
    st.current.s = s2;
    if (s2 === 1) { st.current.tx = 0; st.current.ty = 0; }
    clampT(); apply(); setZoomed(s2 > 1);
  };

  const onDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture?.(e.pointerId);
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.current.size === 1) tap.current = { x: e.clientX, y: e.clientY, img: e.target === imgRef.current, moved: false, swipe: e.pointerType !== "mouse" && st.current.s === 1 };
    else if (tap.current) { tap.current.moved = true; tap.current.swipe = false; } // two fingers: neither a tap nor a swipe
    if (pts.current.size === 2) pinch.current = null; // re-seed on the next move
  };
  const onMove = (e: React.PointerEvent) => {
    const p = pts.current.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pts.current.size >= 2) {
      const [a, b] = [...pts.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if (!pinch.current) { pinch.current = { dist, s: st.current.s, mx, my }; return; }
      st.current.tx += mx - pinch.current.mx; st.current.ty += my - pinch.current.my; // follow the fingers
      pinch.current.mx = mx; pinch.current.my = my;
      if (tap.current) tap.current.moved = true;
      zoomAt(mx, my, pinch.current.s * (dist / pinch.current.dist));
    } else if (st.current.s > 1) {
      st.current.tx += dx; st.current.ty += dy; clampT(); apply();
      if (tap.current && Math.hypot(e.clientX - tap.current.x, e.clientY - tap.current.y) > 8) tap.current.moved = true;
    } else if (tap.current && Math.hypot(e.clientX - tap.current.x, e.clientY - tap.current.y) > 8) {
      tap.current.moved = true;
    }
  };
  const onUp = (e: React.PointerEvent) => {
    pts.current.delete(e.pointerId);
    if (pts.current.size < 2) pinch.current = null;
    const t = tap.current;
    const dx = t ? e.clientX - t.x : 0, dy = t ? e.clientY - t.y : 0;
    if (t && t.swipe && e.type === "pointerup" && pts.current.size === 0 && st.current.s === 1 && Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      step(dx < 0 ? 1 : -1); // finger moves left: next
    } else if (t && !t.moved && pts.current.size === 0) {
      const now = performance.now(), dbl = now - lastTap.current < 300;
      lastTap.current = dbl ? 0 : now;
      if (dbl && t.img) zoomAt(t.x, t.y, st.current.s > 1 ? 1 : 2.5);
      else if (!t.img && st.current.s === 1) onClose();          // tap the backdrop -> close
      else if (!t.img && st.current.s > 1) zoomAt(t.x, t.y, 1);  // backdrop while zoomed -> reset
    }
    tap.current = null;
  };
  const onWheel = (e: React.WheelEvent) => { e.preventDefault(); zoomAt(e.clientX, e.clientY, st.current.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); };

  return (
    <div
      ref={wrapRef}
      className={"ct-lightbox" + (zoomed ? " zoomed" : "")}
      role="dialog"
      aria-modal
      onPointerDown={(e) => { e.stopPropagation(); onDown(e); }}
      onPointerMove={(e) => { e.stopPropagation(); onMove(e); }}
      onPointerUp={(e) => { e.stopPropagation(); onUp(e); }}
      onPointerCancel={(e) => { e.stopPropagation(); onUp(e); }}
      // The viewer can sit inside a message bubble (a user's photo); keep taps, long-presses and the
      // context menu from reaching the bubble's own handlers underneath it.
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onTouchMove={(e) => e.stopPropagation()}
      onTouchEnd={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
      onWheel={onWheel}
    >
      {/* Keyed by position: a new element per step, so the old picture never shows in the new one's place. */}
      <img key={pos} ref={imgRef} src={set[index]} alt="" draggable={false} />
      {set.length > 1 && ([-1, 1] as const).map((by) => {
        // At an end the button is invisible but still takes the tap: a second quick tap on "Next" at
        // the last picture must not fall through to the backdrop and close the viewer.
        const off = index + by < 0 || index + by >= set.length;
        return (
          <button
            key={by}
            className={"ct-lightbox-nav " + (by < 0 ? "prev" : "next") + (off ? " off" : "")}
            aria-label={by < 0 ? "Previous" : "Next"}
            aria-hidden={off || undefined}
            tabIndex={off ? -1 : undefined}
            // The viewer's gesture handlers would read a press here as a backdrop tap and close.
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); step(by); }}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={by < 0 ? "M15 6l-6 6 6 6" : "M9 6l6 6-6 6"} /></svg>
          </button>
        );
      })}
      <button className="ct-lightbox-x" onClick={onClose} aria-label="Close">×</button>
    </div>
  );
}
// #endregion

// #region styles (injected once, mirrors voice.tsx's approach; reuses styles.css CSS vars)
function injectArtifactCss() {
  if (typeof document === "undefined" || document.getElementById("artifacts-css")) return;
  const css = `
  .md-root > .md + .md{margin-top:0}
  /* code card */
  .ct-code{border:1px solid var(--line-2);border-radius:11px;margin:0 0 12px;overflow:hidden;background:#120f0c}
  .ct-code-head{display:flex;align-items:center;gap:8px;padding:7px 10px 7px 13px;background:var(--bg-2);border-bottom:1px solid var(--line-2)}
  .ct-code-lang{font-family:var(--mono);font-size:11.5px;color:var(--text-3);text-transform:uppercase;letter-spacing:.05em;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ct-copy{display:inline-flex;align-items:center;gap:5px;background:transparent;border:1px solid var(--line);color:var(--text-2);border-radius:7px;padding:4px 9px;font-size:12px;font-family:inherit;transition:background .12s,color .12s,border-color .12s}
  .ct-copy:hover{background:var(--bg-3);color:var(--text)}
  .ct-copy.done{color:var(--success,#10B981);border-color:color-mix(in srgb,var(--success,#10B981) 45%,transparent)}
  .ct-code pre{margin:0;padding:12px 14px;overflow-x:auto;background:#120f0c}
  .ct-code pre code{font-family:var(--mono);font-size:12.5px;line-height:1.55;background:none;padding:0}
  /* file card */
  .ct-file-row{display:flex;flex-direction:column;gap:8px;margin:6px 0 12px}
  .ct-file-card{display:flex;align-items:center;gap:10px;max-width:520px;padding:8px 8px 8px 10px;background:var(--bg-2);border:1px solid var(--line);border-radius:12px;transition:border-color .12s}
  .ct-file-card:hover{border-color:color-mix(in srgb,var(--accent) 55%,var(--line))}
  .ct-file-open{display:flex;align-items:center;gap:11px;flex:1 1 auto;min-width:0;color:var(--text);text-decoration:none;cursor:pointer}
  .ct-file-thumb{width:44px;height:44px;object-fit:cover;border-radius:8px;flex:0 0 auto;background:var(--bg-3)}
  .ct-file-ic{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:8px;background:var(--bg-3);font-size:21px;line-height:1;flex:0 0 auto}
  .ct-file-meta{display:flex;flex-direction:column;min-width:0;gap:2px}
  .ct-file-name{font-size:13.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ct-file-sub{font-size:11px;color:var(--text-3);letter-spacing:.03em}
  .ct-file-btn{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;padding:7px 12px;border-radius:9px;background:var(--accent);color:#fff;font-size:12.5px;font-weight:600;text-decoration:none;transition:filter .12s}
  .ct-file-btn:hover{filter:brightness(1.08)}
  /* artifact card */
  .ct-art-card{display:flex;align-items:center;gap:12px;width:100%;text-align:left;margin:2px 0 12px;padding:12px 14px;background:var(--bg-2);border:1px solid var(--line);border-radius:12px;color:var(--text);transition:border-color .12s,background .12s}
  .ct-art-card:hover{border-color:var(--accent);background:var(--bg-3)}
  .ct-art-thumb{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:9px;background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--accent)}
  .ct-art-meta{display:flex;flex-direction:column;min-width:0;flex:1;gap:2px}
  .ct-art-title{font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ct-art-kind{font-size:11.5px;color:var(--text-3)}
  .ct-art-open{flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;font-size:12.5px;font-weight:600;color:var(--accent);border:1px solid color-mix(in srgb,var(--accent) 40%,transparent);border-radius:8px;padding:6px 11px}
  .ct-art-card:hover .ct-art-open{background:color-mix(in srgb,var(--accent) 16%,transparent)}
  /* viewer — shared */
  .ct-av{display:flex;flex-direction:column;background:var(--panel);border:1px solid var(--line);min-height:0;overflow:hidden}
  .ct-av-panel{height:100%;width:100%;border-radius:0;border-top:none;border-bottom:none;border-right:none}
  .ct-av-window{position:fixed;inset:0;border:none}
  .ct-av-sheet{position:fixed;inset:0;z-index:80;border:none;border-radius:0}
  .ct-av-head{flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:9px 12px;border-bottom:1px solid var(--line-2);background:var(--bg-2)}
  .ct-av-tabs{flex:0 0 auto;display:inline-flex;background:var(--bg);border:1px solid var(--line);border-radius:9px;padding:2px}
  .ct-av-tab{background:transparent;border:none;color:var(--text-3);font:inherit;font-size:12.5px;font-weight:500;padding:5px 12px;border-radius:7px}
  .ct-av-tab.on{background:var(--bg-3);color:var(--text)}
  .ct-av-title{flex:1;min-width:0;font-size:13px;font-weight:500;color:var(--text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center}
  .ct-av-actions{flex:0 0 auto;display:inline-flex;align-items:center;gap:6px}
  .ct-av-btn{display:inline-flex;align-items:center;gap:5px;background:transparent;border:1px solid var(--line);color:var(--text-2);border-radius:8px;padding:5px 9px;font:inherit;font-size:12px;transition:background .12s,color .12s}
  .ct-av-btn:hover:not(:disabled){background:var(--bg-3);color:var(--text)}
  .ct-av-btn:disabled{opacity:.45;cursor:default}
  .ct-av-close{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;background:transparent;border:1px solid var(--line);color:var(--text-2);border-radius:8px}
  .ct-av-close:hover{background:var(--bg-3);color:var(--text)}
  .ct-av-body{flex:1;min-height:0;position:relative;display:flex;background:#fff}
  .ct-av-frame{flex:1;width:100%;height:100%;border:none;background:#fff}
  .ct-av-source{flex:1;min-height:0;overflow:auto;background:var(--panel);padding:12px}
  /* viewer — markdown file preview (app theme, not the white iframe) */
  .ct-av-mdbody{background:var(--panel);display:block;overflow:auto;-webkit-overflow-scrolling:touch}
  .ct-av-md{max-width:46rem;margin:0 auto;padding:16px 18px calc(40px + env(safe-area-inset-bottom,0px))}
  .ct-av-source .ct-code{margin:0}
  .ct-av-loading{flex:1;display:flex;align-items:center;justify-content:center;gap:9px;color:var(--text-3);font-size:13px;background:var(--panel)}
  .ct-av-spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--line);border-top-color:var(--accent);animation:spin .8s linear infinite}
  .ct-av-error{flex:1;overflow:auto;padding:18px;background:var(--panel);color:var(--text-2);font-size:13px}
  .ct-av-error b{display:block;margin-bottom:8px;color:var(--danger,#e0685f)}
  .ct-av-error pre{white-space:pre-wrap;word-break:break-word;font-family:var(--mono);font-size:12px;background:var(--bg-2);border:1px solid var(--line-2);border-radius:8px;padding:12px}
  /* image lightbox */
  .ct-lightbox{position:fixed;inset:0;z-index:90;background:rgba(0,0,0,.86);display:flex;align-items:center;justify-content:center;padding:24px;cursor:zoom-out;touch-action:none;overscroll-behavior:contain;overflow:hidden}
  .ct-lightbox.zoomed{cursor:grab}
  .ct-lightbox img{max-width:100%;max-height:100%;border-radius:8px;box-shadow:0 20px 60px rgba(0,0,0,.6);transform-origin:center center;will-change:transform;user-select:none;-webkit-user-select:none;-webkit-user-drag:none;touch-action:none}
  .ct-lightbox-x{position:fixed;top:14px;right:16px;width:40px;height:40px;border-radius:50%;background:rgba(255,255,255,.12);border:none;color:#fff;font-size:26px;line-height:1}
  .ct-lightbox-x:hover{background:rgba(255,255,255,.22)}
  .ct-lightbox-nav{position:fixed;top:50%;transform:translateY(-50%);display:flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;border-radius:50%;background:rgba(255,255,255,.12);border:none;color:#fff;cursor:pointer;-webkit-tap-highlight-color:transparent}
  .ct-lightbox-nav:hover{background:rgba(255,255,255,.22)}
  .ct-lightbox-nav.prev{left:calc(12px + env(safe-area-inset-left,0px))}
  .ct-lightbox-nav.next{right:calc(12px + env(safe-area-inset-right,0px))}
  .ct-lightbox-nav.off{opacity:0;cursor:default}
  /* highlight.js — warm dark theme tuned to the app palette */
  .hljs{color:#ece7e1;background:transparent}
  .hljs-comment,.hljs-quote{color:#8a8078;font-style:italic}
  .hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-doctag,.hljs-formula{color:#d98b6c}
  .hljs-string,.hljs-regexp,.hljs-addition,.hljs-attribute,.hljs-meta .hljs-string{color:#9fce8a}
  .hljs-number,.hljs-symbol,.hljs-bullet,.hljs-link,.hljs-selector-attr,.hljs-template-variable,.hljs-variable{color:#e0b872}
  .hljs-title,.hljs-section,.hljs-name,.hljs-selector-id,.hljs-selector-class{color:#7fb0e0;font-weight:600}
  .hljs-type,.hljs-class .hljs-title,.hljs-built_in,.hljs-builtin-name{color:#6fc2c2}
  .hljs-attr,.hljs-property,.hljs-params{color:#c9a7e6}
  .hljs-tag,.hljs-punctuation{color:#b8afa5}
  .hljs-emphasis{font-style:italic}.hljs-strong{font-weight:700}
  /* light theme: warm code card + a light syntax palette with enough contrast on the pale bg */
  body.theme-light .ct-code,body.theme-light .ct-code pre{background:#f3eee7}
  body.theme-light .hljs{color:#2a2420}
  body.theme-light .hljs-comment,body.theme-light .hljs-quote{color:#a39a8f}
  body.theme-light .hljs-keyword,body.theme-light .hljs-selector-tag,body.theme-light .hljs-literal,body.theme-light .hljs-doctag,body.theme-light .hljs-formula{color:#b0562f}
  body.theme-light .hljs-string,body.theme-light .hljs-regexp,body.theme-light .hljs-addition,body.theme-light .hljs-attribute,body.theme-light .hljs-meta .hljs-string{color:#4c8a3a}
  body.theme-light .hljs-number,body.theme-light .hljs-symbol,body.theme-light .hljs-bullet,body.theme-light .hljs-link,body.theme-light .hljs-selector-attr,body.theme-light .hljs-template-variable,body.theme-light .hljs-variable{color:#9a6a12}
  body.theme-light .hljs-title,body.theme-light .hljs-section,body.theme-light .hljs-name,body.theme-light .hljs-selector-id,body.theme-light .hljs-selector-class{color:#2f6bb0}
  body.theme-light .hljs-type,body.theme-light .hljs-class .hljs-title,body.theme-light .hljs-built_in,body.theme-light .hljs-builtin-name{color:#1f7a7a}
  body.theme-light .hljs-attr,body.theme-light .hljs-property,body.theme-light .hljs-params{color:#7a4fb0}
  body.theme-light .hljs-tag,body.theme-light .hljs-punctuation{color:#6b6259}
  @media (max-width:820px){.ct-av-head{gap:6px;padding:8px 8px calc(8px)}.ct-av-title{display:none}.ct-av-btn span{display:none}.ct-av-window .ct-av-title{display:block}.ct-av-back span{display:inline}}
  `;
  const el = document.createElement("style"); el.id = "artifacts-css"; el.textContent = css; document.head.appendChild(el);
}
injectArtifactCss();
// #endregion
