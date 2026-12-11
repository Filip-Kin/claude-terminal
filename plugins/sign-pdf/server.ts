// Sign PDF, server half: the sign_pdf tool, the page-image route and the prompt line.
import type { PluginCtx } from "../../plugins";
import { allowPdf, findPlacement, openedPageCount, parseSubmit, readPages, renderPage, resolvePdf, stampPdf, type Box } from "./core";
import { basename } from "path";

export default function (ctx: PluginCtx) {
  const z = ctx.z;
  ctx.prompt("- sign_pdf: when asked to sign a PDF, call sign_pdf with the file path, the signer's printed name and the date in the document's own date format; never ask the person to paste anything.");

  ctx.tool(
    "sign_pdf",
    "Sign a PDF. Shows the page with a signature box on the signature line and a pad; the person draws, adjusts and presses Sign. Returns the path of the signed copy (<name>-signed.pdf beside the source).",
    {
      path: z.string().describe("The PDF"),
      signer: z.string().optional().describe("Printed name under the signature line, used to find the placement"),
      date: z.string().optional().describe("Date text to stamp, in the document's own date format"),
      page: z.number().int().min(1).optional().describe("1-based page; overrides the search"),
      box: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional().describe("Signature box in PDF points, origin top-left; overrides the search"),
    },
    async (args, call) => {
      const path = resolvePdf(String(args.path ?? ""), call.cwd);
      const pages = await readPages(path);
      allowPdf(path, pages.length);
      const place = findPlacement(pages, {
        signer: typeof args.signer === "string" ? args.signer : undefined,
        date: typeof args.date === "string" ? args.date : undefined,
        page: typeof args.page === "number" ? args.page : undefined,
        box: args.box as Box | undefined,
      });
      const pg = pages[place.page - 1];
      const r = await call.showWidget("signature-pad", {
        path, page: place.page, pageCount: pages.length, pageW: pg.w, pageH: pg.h,
        pages: pages.map((p) => ({ w: p.w, h: p.h })), sig: place.sig, date: place.date,
      }, `Sign ${basename(path)}`);
      if ("cancelled" in r) return "cancelled";
      const out = await stampPdf(path, parseSubmit(r.data, pages.length));
      ctx.log(`signed ${out.path} page ${out.page}`);
      return `Signed: ${out.path} (page ${out.page})`;
    },
  );

  ctx.route("GET", "page", async (_req, { url }) => {
    const path = url.searchParams.get("path") || "";
    const count = openedPageCount(path);
    if (count === undefined) return Response.json({ error: "not a PDF opened by sign_pdf" }, { status: 403 });
    const n = Number(url.searchParams.get("page") || "1");
    if (!Number.isInteger(n) || n < 1 || n > count) return Response.json({ error: `page out of range 1-${count}` }, { status: 400 });
    const dpi = Number(url.searchParams.get("dpi") || "110");
    const png = await renderPage(path, n, Number.isFinite(dpi) ? dpi : 110);
    return new Response(png, { headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=300" } });
  });
}
