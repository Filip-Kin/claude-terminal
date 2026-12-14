// Sign PDF: placement search, stamping, path guard and the tool/route round trip through the plug-in loader.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { writeFileSync, readFileSync, existsSync } from "fs";

import { join } from "path";
import { PDFDocument, PDFArray, PDFRawStream, StandardFonts, decodePDFRawStream } from "pdf-lib";
import { findPlacement, parseBbox, parseSubmit, readPages, renderPage, resolvePdf, stampPdf, toUser, type PageInfo, type Submit } from "./core";
import { loadPlugins, pluginMcpServers, pluginRoute } from "../../plugins";
import { tmpTracker } from "../../tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

const DIR = tmp.dir("sign-pdf-test-");
const SRC = join(DIR, "agreement.pdf");
const REPO = join(import.meta.dir, "..", "..");
let srcBytes: Uint8Array;
let pages: PageInfo[];

// Page 1: body text with the signer's name and a stray "Date". Page 2: three name columns, each with "Date" labels.
async function buildFixture(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([612, 792]);
  p1.drawText("This agreement binds Bob Brown to the terms below.", { x: 72, y: 700, size: 11, font });
  p1.drawText("Date of agreement is set by the parties.", { x: 72, y: 600, size: 11, font });
  const p2 = doc.addPage([612, 792]);
  const cols: [string, number, number][] = [["Alice Adams", 72, 40], ["Bob Brown", 250, 46], ["Carol Clark", 430, 38]];
  for (const [name, x, gap] of cols) {
    p2.drawText(name, { x, y: 400, size: 10, font });
    p2.drawText("Date", { x, y: 400 - gap, size: 8, font });
  }
  p2.drawText("Date", { x: 250, y: 400 - 90, size: 8, font }); // same column, too far below
  return doc.save();
}

beforeAll(async () => {
  srcBytes = await buildFixture();
  writeFileSync(SRC, srcBytes);
  pages = await readPages(SRC);
});

const stroke = (n: number): [number, number][] => Array.from({ length: n }, (_, i) => [10 + i * 20, 20 + (i % 2) * 40] as [number, number]);
function submitFor(over: Partial<Submit> = {}): Submit {
  return { strokes: [stroke(6), [[300, 60]]], padW: 700, padH: 150, page: 2, sig: { x: 250, y: 355, w: 140, h: 30 }, date: { text: "December 10, 2026", x: 252.25, y: 440, size: 9 }, ...over };
}

async function pageContent(bytes: Uint8Array, n: number): Promise<string> {
  const doc = await PDFDocument.load(bytes);
  const c = doc.getPage(n).node.Contents();
  const streams = c instanceof PDFArray ? c.asArray().map((r) => doc.context.lookup(r)) : [c];
  return streams.map((s) => new TextDecoder().decode(decodePDFRawStream(s as PDFRawStream).decode())).join("\n");
}
const pdftotext = async (path: string) => await new Response(Bun.spawn(["pdftotext", "-layout", path, "-"], { stdout: "pipe" }).stdout).text();

test("pdftotext bbox is parsed into pages and words", () => {
  expect(pages).toHaveLength(2);
  expect(pages[1].w).toBe(612);
  expect(pages[1].words.map((w) => w.text)).toContain("Brown");
  expect(parseBbox('<page width="10.0" height="20.0"><word xMin="1" yMin="2" xMax="3" yMax="4">A&amp;B</word></page>')).toEqual([{ w: 10, h: 20, words: [{ text: "A&B", xMin: 1, yMin: 2, xMax: 3, yMax: 4 }] }]);
});

test("the search takes the last name match and the Date label in the same column", () => {
  const pl = findPlacement(pages, { signer: "Bob Brown", date: "December 10, 2026" });
  expect(pl.page).toBe(2); // page 1 also holds "Bob Brown" in body text
  const name = pages[1].words.find((w) => w.text === "Bob")!;
  expect(pl.sig.x).toBeCloseTo(name.xMin, 1);
  expect(pl.sig.y).toBeCloseTo(name.yMin - 4 - 30, 1);
  expect(pl.sig.w).toBe(140);
  expect(pl.sig.h).toBe(30);
  const label = pages[1].words.find((w) => w.text === "Date" && Math.abs(w.xMin - name.xMin) < 1 && w.yMin - name.yMin < 60)!;
  expect(pl.date).toEqual({ text: "December 10, 2026", x: label.xMin + 2.25, y: label.yMin - 7, size: 9 });
  // the other columns pick their own labels
  const alice = findPlacement(pages, { signer: "Alice Adams" });
  expect(alice.date!.x).toBeCloseTo(72 + 2.25, 0);
  expect(alice.date!.text).toBe("");
});

test("no match: last page, default box, date only when given; explicit box wins", () => {
  const none = findPlacement(pages, { signer: "Nobody Here" });
  expect(none.page).toBe(2);
  expect(none.sig).toEqual({ x: 72, y: 792 - 100 - 30, w: 140, h: 30 });
  expect(none.date).toBeNull();
  const dated = findPlacement(pages, { date: "10/12/2026" });
  expect(dated.date).toEqual({ text: "10/12/2026", x: 72, y: 792 - 130 + 30 + 12, size: 9 });
  const boxed = findPlacement(pages, { signer: "Bob Brown", page: 1, box: { x: 5, y: 6, w: 70, h: 15 } });
  expect(boxed.page).toBe(1);
  expect(boxed.sig).toEqual({ x: 5, y: 6, w: 70, h: 15 });
  expect(findPlacement(pages, { signer: "Bob Brown", page: 1 }).page).toBe(1); // restricted to the named page
});

test("stamping keeps the page count and the source, adds paths and the date, never overwrites", async () => {
  const before = await pageContent(srcBytes, 1);
  const a = await stampPdf(SRC, parseSubmit(submitFor(), 2));
  expect(a.path).toBe(join(DIR, "agreement-signed.pdf"));
  expect(a.page).toBe(2);
  expect(new Uint8Array(readFileSync(SRC))).toEqual(srcBytes);
  const out = new Uint8Array(readFileSync(a.path));
  expect((await PDFDocument.load(out)).getPageCount()).toBe(2);
  const after = await pageContent(out, 1);
  const ops = (s: string, op: string) => (s.match(new RegExp(` ${op}\\n`, "g")) || []).length;
  expect(ops(after, "l") - ops(before, "l")).toBe(5); // six points = one m and five l
  expect(ops(after, "m") - ops(before, "m")).toBe(2); // the stroke, and the single-point dot as a filled circle
  expect(ops(after, "c") - ops(before, "c")).toBeGreaterThan(0);
  expect(after).toContain("1 J"); // round caps
  expect(after).toContain("1 j"); // round joins
  expect(await pageContent(out, 0)).toBe(await pageContent(srcBytes, 0));
  expect(await pdftotext(a.path)).toContain("December 10, 2026");
  expect(await pdftotext(SRC)).not.toContain("December 10, 2026");
  expect(Buffer.from(await renderPage(a.path, 2)).equals(Buffer.from(await renderPage(SRC, 2)))).toBe(false); // ink on the page
  const b = await stampPdf(SRC, parseSubmit(submitFor({ date: null }), 2));
  const c = await stampPdf(SRC, parseSubmit(submitFor(), 2));
  expect(b.path).toBe(join(DIR, "agreement-signed-2.pdf"));
  expect(c.path).toBe(join(DIR, "agreement-signed-3.pdf"));
  expect(readFileSync(a.path).equals(Buffer.from(out))).toBe(true); // the first copy is untouched
  expect(await pdftotext(b.path)).not.toContain("December");
});

test("a rotated page maps the displayed corners into user space", () => {
  const crop = { x: 0, y: 0, width: 600, height: 800 };
  expect(toUser(0, 0, crop, 0)).toEqual({ x: 0, y: 800 });
  expect(toUser(0, 0, crop, 90)).toEqual({ x: 0, y: 0 });
  expect(toUser(800, 0, crop, 90)).toEqual({ x: 0, y: 800 });
  expect(toUser(0, 0, crop, 180)).toEqual({ x: 600, y: 0 });
  expect(toUser(0, 0, crop, 270)).toEqual({ x: 600, y: 800 });
});

test("bad submissions and bad paths are refused", () => {
  expect(() => parseSubmit(submitFor({ strokes: [] }), 2)).toThrow("no strokes");
  expect(() => parseSubmit(submitFor({ page: 3 }), 2)).toThrow("out of range");
  expect(() => parseSubmit(submitFor({ strokes: [[[1, NaN]]] }), 2)).toThrow("bad stroke point");
  expect(() => parseSubmit(submitFor({ sig: { x: 0, y: 0, w: 0, h: 5 } }), 2)).toThrow("bad signature box");
  expect(parseSubmit(submitFor({ date: { text: "  ", x: 1, y: 1, size: 9 } }), 2).date).toBeNull();
  expect(() => resolvePdf("/etc/passwd", "/")).toThrow("not a PDF");
  expect(() => resolvePdf("missing.pdf", DIR)).toThrow("no such file");
  writeFileSync(join(DIR, "dir.pdf.txt"), "x");
  expect(resolvePdf("agreement.pdf", DIR)).toBe(SRC);
});

test("through the loader: tool shows the widget, stamps, returns one line; route serves only opened PDFs", async () => {
  await loadPlugins({}, REPO, tmp.dir("sign-pdf-state-"));
  const shown: { widget: string; props: Record<string, unknown> }[] = [];
  const servers = pluginMcpServers({
    conversationId: "c", cwd: DIR,
    requestWidget: async (_p, widget, props) => { shown.push({ widget, props }); return { data: submitFor({ page: props.page as number, sig: props.sig as Submit["sig"] }) }; },
  });
  type Reg = Record<string, { handler?: (a: unknown, x: unknown) => Promise<{ content: { text: string }[] }>; callback?: (a: unknown, x: unknown) => Promise<{ content: { text: string }[] }> }>;
  const reg = (servers["plugin-sign-pdf"] as unknown as { instance: { _registeredTools: Reg } }).instance._registeredTools;
  const fn = reg.sign_pdf.handler || reg.sign_pdf.callback!;
  const unopened = await pluginRoute(new Request(`http://x/app/api/p/sign-pdf/page?path=${encodeURIComponent(SRC)}&page=1`), "/app/api/p/sign-pdf/page");
  expect(unopened!.status).toBe(403);
  const out = await fn({ path: "agreement.pdf", signer: "Bob Brown", date: "December 10, 2026" }, {});
  expect(shown[0].widget).toBe("signature-pad");
  expect(shown[0].props.page).toBe(2);
  expect(shown[0].props.pageCount).toBe(2);
  expect(out.content[0].text).toMatch(/^Signed: .+agreement-signed-4\.pdf \(page 2\)$/);
  expect(existsSync(join(DIR, "agreement-signed-4.pdf"))).toBe(true);
  const img = await pluginRoute(new Request(`http://x/app/api/p/sign-pdf/page?path=${encodeURIComponent(SRC)}&page=2`), "/app/api/p/sign-pdf/page");
  expect(img!.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await img!.arrayBuffer()).slice(1, 4)).toEqual(new Uint8Array([0x50, 0x4e, 0x47]));
  const pngW = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset).getUint32(16);
  const hi = await pluginRoute(new Request(`http://x/app/api/p/sign-pdf/page?path=${encodeURIComponent(SRC)}&page=2&dpi=9999`), "/app/api/p/sign-pdf/page");
  expect(pngW(new Uint8Array(await hi!.arrayBuffer()))).toBe(Math.round((612 * 220) / 72)); // the resolution is clamped to 220 dpi
  const bad = await pluginRoute(new Request(`http://x/app/api/p/sign-pdf/page?path=${encodeURIComponent(SRC)}&page=9`), "/app/api/p/sign-pdf/page");
  expect(bad!.status).toBe(400);
  const refused = await fn({ path: "/etc/hostname" }, {}); // the loader turns a throw into an error line
  expect(refused.content[0].text).toBe("sign_pdf failed: not a PDF: hostname");
});
