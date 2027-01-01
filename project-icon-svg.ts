// Inline SVG given to set_project_look is rebuilt from an allow-list: parsed to a tree, every element and
// attribute checked, and written out again from the tree. Nothing of the input is copied through as markup.
// Only inline markup comes through here. Automatic icon files and `path` files stay as they are: they are
// served as images with `Content-Security-Policy: sandbox` and drawn through <img>, where nothing runs.

export const MAX_INLINE_SVG_BYTES = 20 * 1024;
const MAX_DEPTH = 32;
const SVG_NS = "http://www.w3.org/2000/svg";

const ELEMENTS = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "defs", "clipPath", "mask", "title"]);
const ATTRS = new Set([
  "d", "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "y1", "x2", "y2", "width", "height", "points", "viewBox",
  "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "fill-rule", "clip-rule", "transform",
  "opacity", "xmlns", "id", "clip-path", "mask",
]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const LOCAL_URL = /^url\(#[A-Za-z_][\w.-]*\)$/;
const PLAIN_VALUE = /^[A-Za-z0-9#(),.%+\s-]*$/; // no quote, slash, colon or backslash: no CSS escape, no address
const NAME = /^[A-Za-z][A-Za-z0-9-]*/;

type Node = { name: string; attrs: [string, string][]; children: (Node | string)[] };

export class SvgError extends Error {}
const bad = (why: string): never => { throw new SvgError(why); };

function decode(text: string): string {
  return text.replace(/&([^;&]*;?)/g, (_, ref: string) => {
    const name = ref.endsWith(";") ? ref.slice(0, -1) : "";
    return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : bad("SVG entity not allowed");
  });
}
const escape = (v: string): string => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function checkAttr(name: string, value: string): void {
  if (!ATTRS.has(name)) bad(`SVG attribute not allowed: ${name.slice(0, 40)}`);
  if (name === "xmlns") { if (value !== SVG_NS) bad("SVG namespace not allowed"); return; }
  if (name === "clip-path" || name === "mask") { if (!LOCAL_URL.test(value)) bad(`SVG ${name} must be url(#id)`); return; }
  if (!PLAIN_VALUE.test(value) || /url\s*\(/i.test(value)) bad(`SVG value not allowed: ${name}`);
}

function parse(src: string): Node {
  let at = 0;
  const space = () => { while (/\s/.test(src[at] ?? "")) at++; };
  const word = (): string => {
    const m = NAME.exec(src.slice(at));
    if (!m) return bad("SVG not well formed");
    at += m[0].length;
    return m[0];
  };
  const element = (depth: number): Node => {
    if (depth > MAX_DEPTH) bad("SVG nested too deep");
    if (src[at] !== "<") bad("SVG not well formed");
    at++;
    const name = word();
    if (src[at] === ":" || !ELEMENTS.has(name)) bad(`SVG element not allowed: ${name.slice(0, 40)}`);
    const node: Node = { name, attrs: [], children: [] };
    const seen = new Set<string>();
    for (;;) {
      const before = at;
      space();
      if (src.startsWith("/>", at)) { at += 2; return node; }
      if (src[at] === ">") { at++; break; }
      if (before === at) bad("SVG not well formed");
      const attr = word();
      if (src[at] === ":") bad(`SVG attribute not allowed: ${attr}:`);
      space();
      if (src[at] !== "=") bad("SVG not well formed");
      at++;
      space();
      const quote = src[at];
      if (quote !== '"' && quote !== "'") bad("SVG not well formed");
      const end = src.indexOf(quote, at + 1);
      if (end < 0) bad("SVG not well formed");
      const raw = src.slice(at + 1, end);
      if (raw.includes("<")) bad("SVG not well formed");
      at = end + 1;
      const value = decode(raw);
      if (seen.has(attr)) bad("SVG attribute repeated");
      seen.add(attr);
      checkAttr(attr, value);
      node.attrs.push([attr, value]);
    }
    for (;;) {
      const next = src.indexOf("<", at);
      if (next < 0) bad("SVG not well formed");
      const text = decode(src.slice(at, next));
      at = next;
      if (text.trim()) {
        if (name !== "title") bad("SVG text not allowed");
        node.children.push(text);
      }
      if (src[at + 1] === "!" || src[at + 1] === "?") bad("SVG comment, CDATA, doctype or instruction not allowed");
      if (src[at + 1] === "/") {
        at += 2;
        if (word() !== name) bad("SVG not well formed");
        space();
        if (src[at] !== ">") bad("SVG not well formed");
        at++;
        return node;
      }
      if (name === "title") bad("SVG title holds text only");
      node.children.push(element(depth + 1));
    }
  };
  if (src[at] !== "<" || src[at + 1] === "!" || src[at + 1] === "?") bad(src[at] === "<" ? "SVG comment, CDATA, doctype or instruction not allowed" : "not an SVG");
  const root = element(0);
  if (root.name !== "svg") bad("not an SVG");
  space();
  if (at !== src.length) bad("SVG has content after its root");
  return root;
}

function write(node: Node): string {
  const attrs = node.attrs.map(([k, v]) => ` ${k}="${escape(v)}"`).join("");
  if (!node.children.length) return `<${node.name}${attrs}/>`;
  return `<${node.name}${attrs}>${node.children.map((c) => (typeof c === "string" ? escape(c) : write(c))).join("")}</${node.name}>`;
}

export function rebuildSvg(raw: string): string {
  const src = raw.replace(/^\uFEFF/, "").trim();
  if (!src) bad("empty SVG");
  if (new TextEncoder().encode(src).byteLength > MAX_INLINE_SVG_BYTES) bad("SVG over 20 KB");
  if (src.includes("\0")) bad("not an SVG");
  const root = parse(src);
  if (!root.attrs.some(([k]) => k === "xmlns")) root.attrs.unshift(["xmlns", SVG_NS]); // an <img> draws nothing without it
  return write(root);
}
