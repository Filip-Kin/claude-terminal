// Sign PDF: placement search (pdftotext -bbox), page rendering (pdftoppm) and stamping (pdf-lib).
// Pure of the plug-in context so sign-pdf.test.ts can call it directly. Coordinates handed in and out
// are PDF points with the origin at the top-left of the page as displayed.
import { PDFDocument, StandardFonts, rgb, degrees, pushGraphicsState, popGraphicsState, moveTo, lineTo, stroke, setLineWidth, setLineCap, setLineJoin, setStrokingColor, LineCapStyle, LineJoinStyle, type PDFOperator } from "pdf-lib";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync, realpathSync, statSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { homedir, tmpdir } from "os";

// #region types and constants
export type Word = { text: string; xMin: number; yMin: number; xMax: number; yMax: number };
export type PageInfo = { w: number; h: number; words: Word[] };
export type Box = { x: number; y: number; w: number; h: number };
export type DateSpec = { text: string; x: number; y: number; size: number }; // y is the text baseline
export type Placement = { page: number; sig: Box; date: DateSpec | null };
export type Submit = { strokes: number[][][]; padW: number; padH: number; page: number; sig: Box; date: DateSpec | null };

export const SIG_W = 140;
export const SIG_H = 30;
export const DATE_SIZE = 9;
const BASE_LINE_W = 0.55; // pt at a SIG_W wide box; scales with the box
const MAX_POINTS = 200_000;
// #endregion

// #region external tools (args arrays, never a shell string)
async function run(cmd: string[]): Promise<Uint8Array> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} failed (exit ${code}): ${err.trim().slice(0, 200)}`);
  return new Uint8Array(out);
}

const ENT: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&#39;": "'" };
const unent = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#39);/g, (m) => ENT[m] || m);

// pdftotext -bbox output: <page width= height=> then <word xMin= yMin= xMax= yMax=>text</word> per word.
export function parseBbox(html: string): PageInfo[] {
  const pages: PageInfo[] = [];
  const re = /<page width="([\d.]+)" height="([\d.]+)">|<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]*)<\/word>/g;
  for (let m: RegExpExecArray | null; (m = re.exec(html)); ) {
    if (m[1] !== undefined) pages.push({ w: Number(m[1]), h: Number(m[2]), words: [] });
    else if (pages.length) pages[pages.length - 1].words.push({ text: unent(m[7]), xMin: Number(m[3]), yMin: Number(m[4]), xMax: Number(m[5]), yMax: Number(m[6]) });
  }
  return pages;
}

export async function readPages(path: string): Promise<PageInfo[]> {
  const out = await run(["pdftotext", "-bbox", path, "-"]);
  const pages = parseBbox(new TextDecoder().decode(out));
  if (!pages.length) throw new Error("no pages found in the PDF");
  return pages;
}

// One page as PNG, 110 dpi by default, 220 at most.
export async function renderPage(path: string, page: number, dpi = 110): Promise<Uint8Array> {
  const dir = mkdtempSync(join(tmpdir(), "sign-pdf-"));
  try {
    await run(["pdftoppm", "-png", "-r", String(Math.min(220, Math.max(110, Math.round(dpi) || 110))), "-f", String(page), "-l", String(page), "-singlefile", path, join(dir, "p")]);
    const f = readdirSync(dir).find((n) => n.endsWith(".png"));
    if (!f) throw new Error("pdftoppm wrote no image");
    return new Uint8Array(readFileSync(join(dir, f)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// #endregion

// #region path guard
// A page route serves only a PDF that sign_pdf opened in this process (the same files Claude may read),
// so the route cannot become a way to render arbitrary files.
const opened = new Map<string, number>(); // real path -> page count

export function resolvePdf(input: string, cwd: string): string {
  const raw = /^~(\/|$)/.test(input) ? join(process.env.HOME || homedir(), input.slice(1)) : input;
  const abs = resolve(raw.startsWith("/") ? raw : join(cwd, raw));
  if (!/\.pdf$/i.test(abs)) throw new Error(`not a PDF: ${basename(abs)}`);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`no such file: ${abs}`);
  return realpathSync(abs);
}
export function allowPdf(real: string, pageCount: number) { opened.set(real, pageCount); }
export function openedPageCount(path: string): number | undefined { return opened.get(path); }
// #endregion

// #region placement
const norm = (s: string) => s.toLowerCase().replace(/[.,;:]+$/, "");

type NameHit = { page: number; xMin: number; yMin: number; yMax: number };

// The last run of words equal to the signer's name, searching pages [from, to] (1-based).
function lastNameHit(pages: PageInfo[], signer: string, from: number, to: number): NameHit | null {
  const want = signer.trim().split(/\s+/).map(norm).filter(Boolean);
  if (!want.length) return null;
  let hit: NameHit | null = null;
  for (let p = from; p <= to; p++) {
    const ws = pages[p - 1].words;
    for (let i = 0; i + want.length <= ws.length; i++) {
      let ok = true;
      for (let k = 0; k < want.length && ok; k++) ok = norm(ws[i + k].text) === want[k] && Math.abs(ws[i + k].yMin - ws[i].yMin) < 3;
      if (ok) {
        const run = ws.slice(i, i + want.length);
        hit = { page: p, xMin: ws[i].xMin, yMin: Math.min(...run.map((w) => w.yMin)), yMax: Math.max(...run.map((w) => w.yMax)) };
      }
    }
  }
  return hit;
}

function dateUnder(box: Box, page: PageInfo, text: string): DateSpec {
  return { text, x: box.x, y: Math.min(box.y + box.h + 12, page.h - 4), size: DATE_SIZE };
}

export type PlaceOpts = { signer?: string; date?: string; page?: number; box?: Box };

export function findPlacement(pages: PageInfo[], o: PlaceOpts): Placement {
  const text = o.date ?? "";
  const pageNo = o.page && o.page >= 1 && o.page <= pages.length ? Math.floor(o.page) : 0;
  if (o.box) {
    const page = pageNo || pages.length;
    const sig = { ...o.box };
    return { page, sig, date: o.date ? dateUnder(sig, pages[page - 1], text) : null };
  }
  const hit = o.signer ? lastNameHit(pages, o.signer, pageNo || 1, pageNo || pages.length) : null;
  if (hit) {
    const pg = pages[hit.page - 1];
    const x = Math.max(0, Math.min(hit.xMin, pg.w - 20));
    const sig: Box = { x, y: Math.max(0, hit.yMin - 4 - SIG_H), w: Math.min(SIG_W, pg.w - x), h: SIG_H };
    let best: Word | null = null;
    for (const w of pg.words) {
      const dy = w.yMin - hit.yMin;
      if (norm(w.text) === "date" && Math.abs(w.xMin - hit.xMin) <= 6 && dy > 1 && dy <= 80 && (!best || dy < best.yMin - hit.yMin)) best = w;
    }
    const date: DateSpec | null = best ? { text, x: best.xMin + 2.25, y: best.yMin - 7, size: DATE_SIZE } : o.date ? dateUnder(sig, pg, text) : null;
    return { page: hit.page, sig, date };
  }
  const page = pageNo || pages.length;
  const pg = pages[page - 1];
  const sig: Box = { x: Math.min(72, Math.max(0, pg.w - SIG_W)), y: Math.max(0, pg.h - 100 - SIG_H), w: Math.min(SIG_W, pg.w), h: SIG_H };
  return { page, sig, date: o.date ? dateUnder(sig, pg, text) : null };
}
// #endregion

// #region stamp
// Map a point in the displayed page (origin top-left) to PDF user space, for a page with /Rotate and a crop box.
export function toUser(vx: number, vy: number, crop: { x: number; y: number; width: number; height: number }, rot: number): { x: number; y: number } {
  const { x: cx, y: cy, width: cw, height: ch } = crop;
  switch (((rot % 360) + 360) % 360) {
    case 90: return { x: cx + vy, y: cy + vx };
    case 180: return { x: cx + cw - vx, y: cy + vy };
    case 270: return { x: cx + cw - vy, y: cy + ch - vx };
    default: return { x: cx + vx, y: cy + ch - vy };
  }
}

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isBox = (b: unknown): b is Box => !!b && typeof b === "object" && fin((b as Box).x) && fin((b as Box).y) && fin((b as Box).w) && fin((b as Box).h) && (b as Box).w > 0 && (b as Box).h > 0;

export function parseSubmit(data: unknown, pageCount: number): Submit {
  const d = data as Partial<Submit> | null;
  if (!d || typeof d !== "object") throw new Error("no signature data");
  if (!Array.isArray(d.strokes) || !d.strokes.length) throw new Error("no strokes");
  let n = 0;
  for (const s of d.strokes) {
    if (!Array.isArray(s) || !s.length) throw new Error("bad stroke");
    for (const p of s) { if (!Array.isArray(p) || !fin(p[0]) || !fin(p[1])) throw new Error("bad stroke point"); n++; }
  }
  if (n > MAX_POINTS) throw new Error("too many stroke points");
  if (!fin(d.padW) || !fin(d.padH) || d.padW <= 0 || d.padH <= 0) throw new Error("bad pad size");
  if (!fin(d.page) || !Number.isInteger(d.page) || d.page < 1 || d.page > pageCount) throw new Error(`page ${String(d.page)} out of range 1-${pageCount}`);
  if (!isBox(d.sig)) throw new Error("bad signature box");
  let date: DateSpec | null = null;
  if (d.date) {
    const t = d.date;
    if (typeof t.text !== "string" || !fin(t.x) || !fin(t.y) || !fin(t.size) || t.size < 4 || t.size > 72) throw new Error("bad date");
    if (t.text.length > 200 || /[\r\n]/.test(t.text)) throw new Error("bad date text");
    if (t.text.trim()) date = { text: t.text.trim(), x: t.x, y: t.y, size: t.size };
  }
  return { strokes: d.strokes as number[][][], padW: d.padW, padH: d.padH, page: d.page, sig: d.sig, date };
}

export function outputPath(src: string): string {
  const base = join(dirname(src), basename(src).replace(/\.pdf$/i, ""));
  return `${base}-signed.pdf`;
}

// Write bytes to <name>-signed.pdf, or -signed-2, -signed-3, never over an existing file.
function writeNew(src: string, bytes: Uint8Array): string {
  const base = join(dirname(src), basename(src).replace(/\.pdf$/i, ""));
  for (let i = 1; i < 1000; i++) {
    const p = i === 1 ? `${base}-signed.pdf` : `${base}-signed-${i}.pdf`;
    try { writeFileSync(p, bytes, { flag: "wx" }); return p; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  throw new Error("too many signed copies beside the source");
}

export async function stampPdf(src: string, data: Submit): Promise<{ path: string; page: number }> {
  const doc = await PDFDocument.load(readFileSync(src));
  const count = doc.getPageCount();
  const page = doc.getPage(data.page - 1);
  const crop = page.getCropBox();
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  const map = (vx: number, vy: number) => toUser(vx, vy, crop, rot);
  const { sig, padW, padH } = data;
  const lw = BASE_LINE_W * (sig.w / SIG_W);
  const black = rgb(0, 0, 0);
  const pt = (p: number[]) => map(sig.x + (p[0] * sig.w) / padW, sig.y + (p[1] * sig.h) / padH);
  const ops: PDFOperator[] = [pushGraphicsState(), setLineWidth(lw), setLineCap(LineCapStyle.Round), setLineJoin(LineJoinStyle.Round), setStrokingColor(black)];
  const dots: { x: number; y: number }[] = [];
  for (const s of data.strokes) {
    if (s.length === 1) { dots.push(pt(s[0])); continue; }
    const a = pt(s[0]);
    ops.push(moveTo(a.x, a.y));
    for (let i = 1; i < s.length; i++) { const b = pt(s[i]); ops.push(lineTo(b.x, b.y)); }
    ops.push(stroke());
  }
  ops.push(popGraphicsState());
  page.pushOperators(...ops);
  for (const d of dots) page.drawCircle({ x: d.x, y: d.y, size: lw * 0.75, color: black, borderWidth: 0 });
  if (data.date) {
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const at = map(data.date.x, data.date.y);
    try { page.drawText(data.date.text, { x: at.x, y: at.y, size: data.date.size, font, color: black, rotate: degrees(rot) }); }
    catch (e) { throw new Error(`date text cannot be drawn in Helvetica: ${e instanceof Error ? e.message : String(e)}`); }
  }
  if (doc.getPageCount() !== count) throw new Error("page count changed");
  const out = writeNew(src, await doc.save());
  return { path: out, page: data.page };
}
// #endregion
