// artifact-parse.ts — which fenced blocks of an assistant message are artifacts. Pure: the server (the chat
// map) and the page (artifacts.tsx) read them the same way.

// #region types
export type ArtifactKind = "html" | "svg" | "react" | "js" | "mermaid" | "markdown";

export interface Artifact {
  id: string;          // stable-ish per message (index + content hash) so React keys/panels are stable
  kind: ArtifactKind;
  lang: string;        // the original fence info-string language token (lowercased)
  code: string;        // the raw fenced body
  src?: string;        // a file not read yet: the viewer fetches it into `code`
  title: string;       // detected title (title, heading, first words, component name) or a kind label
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

// #endregion

// #region parsing
// A tiny content hash (djb2) for artifact ids — not cryptographic, just stable per body.
export function shortHash(s: string): string {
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

// What a block is called when it holds no words of its own.
export const UNTITLED: Record<ArtifactKind, string> = { html: "Page", svg: "Image", react: "React component", js: "Script", mermaid: "Diagram", markdown: "Document" };
const TITLE_MAX = 60, TITLE_WORDS = 6;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", mdash: "-", ndash: "-", middot: "\u00b7" };
const plain = (html: string): string => html.replace(/<[^>]+>/g, " ")
  .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? all;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n <= 0x10ffff ? String.fromCodePoint(n) : all;
  })
  .replace(/\s+/g, " ").trim().slice(0, TITLE_MAX).trim();
// The text of the first match that has any.
function firstText(code: string, ...patterns: RegExp[]): string {
  for (const re of patterns) for (const m of code.matchAll(re)) { const text = plain(m[1]); if (text) return text; }
  return "";
}
// A page or a picture: its title, then its headings, then the first words it shows.
function pageTitle(code: string): string {
  const shown = code.replace(/<!--[\s\S]*?(?:-->|$)/g, " ").replace(/<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  return firstText(shown, /<title[^>]*>([^<]+)<\/title>/gi, /<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, /<h2\b[^>]*>([\s\S]*?)<\/h2>/gi,
    /<h[3-6]\b[^>]*>([\s\S]*?)<\/h[3-6]>/gi, /<[a-z]+\b[^>]*\b(?:class|id)\s*=\s*["'][^"']*\b(?:title|heading|header)\b[^"']*["'][^>]*>([^<]+)</gi)
    || plain(shown.replace(/<(?:head)\b[\s\S]*?<\/head>/gi, " ")).split(" ").slice(0, TITLE_WORDS).join(" ");
}

function detectTitle(kind: ArtifactKind, code: string): string {
  if (kind === "html") return pageTitle(code) || UNTITLED.html;
  if (kind === "js") return firstText(code, /<title[^>]*>([^<]+)<\/title>/gi, /<h1\b[^>]*>([^<]+)<\/h1>/gi, /document\.title\s*=\s*["'`]([^"'`$]+)["'`]/g) || UNTITLED.js;
  if (kind === "svg") return firstText(code, /<title[^>]*>([^<]+)<\/title>/gi, /<svg\b[^>]*\baria-label\s*=\s*"([^"]+)"/gi, /<text\b[^>]*>([\s\S]*?)<\/text>/gi) || UNTITLED.svg;
  if (kind === "mermaid") return firstText(code, /^\s*(?:accTitle:|title:?)[ \t]+(.+)$/gm) || UNTITLED.mermaid;
  // react: name the default-exported / App component
  const m =
    code.match(/export\s+default\s+function\s+([A-Za-z_$][\w$]*)/) ||
    code.match(/function\s+([A-Z][\w$]*)\s*\(/) ||
    code.match(/(?:const|let|var)\s+([A-Z][\w$]*)\s*=/) ||
    code.match(/export\s+default\s+([A-Za-z_$][\w$]*)/);
  return m?.[1] ? `<${m[1]} />` : UNTITLED.react;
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
