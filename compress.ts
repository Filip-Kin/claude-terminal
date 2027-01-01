// Compression of what the sidecar answers, by what the request accepts: JSON, JS and CSS only. Everything
// else passes as it is, so a stream (SSE, audio, a download) is never read or held here.
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

// #region what is compressed
const TYPES = /^(application\/(json|manifest\+json|javascript)|text\/(javascript|css))\s*(;|$)/i;
const MIN_BYTES = 1400; // under one packet: nothing to gain
type Encoding = "br" | "gzip";

// The best encoding both sides have; brotli first, "q=0" refuses one.
export function encodingFor(accept: string | null): Encoding | null {
  const ok = new Set<string>();
  for (const part of (accept ?? "").split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!params.some((p) => /^\s*q=0(\.0*)?\s*$/.test(p))) ok.add(name.trim());
  }
  return ok.has("br") ? "br" : ok.has("gzip") ? "gzip" : null;
}
// #endregion

// #region the work, once per payload
const br = promisify(brotliCompress), gz = promisify(gzip);
// Fast levels for what changes with every build; a file named by its content is compressed once, so harder.
const squeeze = (data: Uint8Array, enc: Encoding, fixed: boolean): Promise<Uint8Array> =>
  enc === "br"
    ? br(data, { params: { [constants.BROTLI_PARAM_QUALITY]: fixed ? 6 : 3, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } })
    : gz(data, { level: fixed ? 6 : 4 });

// Pages that poll at once are sent the same bytes: the result is kept by what went in, oldest out first.
const KEEP_BYTES = 4 * 1024 * 1024, KEEP_ONE = 1024 * 1024;
const kept = new Map<string, { out: Promise<Uint8Array>; size: number }>();
let keptBytes = 0;
export function compressed(data: Uint8Array, enc: Encoding, fixed = false): Promise<Uint8Array> {
  const key = `${enc} ${data.length} ${Bun.hash(data)}`, had = kept.get(key);
  if (had) { kept.delete(key); kept.set(key, had); return had.out; }
  const entry = { out: squeeze(data, enc, fixed), size: 0 };
  kept.set(key, entry);
  void entry.out.then((out) => {
    if (kept.get(key) !== entry) return;
    if (out.length > KEEP_ONE) { kept.delete(key); return; }
    entry.size = out.length;
    keptBytes += out.length;
    for (const [old, e] of kept) {
      if (keptBytes <= KEEP_BYTES) break;
      kept.delete(old);
      keptBytes -= e.size;
    }
  }, () => { kept.delete(key); });
  return entry.out;
}
// #endregion

// #region the answer
export async function pack(req: Request, res: Response): Promise<Response> {
  const h = res.headers;
  if (req.method === "HEAD" || res.status !== 200 || !res.body || !TYPES.test(h.get("content-type") ?? "")) return res;
  // a download or a part of a file is sent as the file is
  if (req.headers.has("range") || h.has("content-range") || h.has("content-disposition") || h.has("content-encoding")) return res;
  const headers = new Headers(h);
  if (!/accept-encoding/i.test(headers.get("vary") ?? "")) headers.append("Vary", "Accept-Encoding");
  const enc = encodingFor(req.headers.get("accept-encoding"));
  if (!enc) return new Response(res.body, { status: res.status, headers });
  const data = new Uint8Array(await res.arrayBuffer());
  headers.delete("content-length");
  if (data.length < MIN_BYTES) return new Response(data, { status: res.status, headers });
  try {
    const out = await compressed(data, enc, /\bimmutable\b/.test(h.get("cache-control") ?? ""));
    headers.set("Content-Encoding", enc);
    return new Response(out, { status: res.status, headers });
  } catch (e) {
    console.error("[compress] sent plain:", (e as Error).message);
    return new Response(data, { status: res.status, headers });
  }
}

// A fetch handler whose answers are compressed. No answer (a WebSocket upgrade) stays none.
export const packed = <S>(handle: (req: Request, server: S) => Promise<Response | undefined>) =>
  async (req: Request, server: S): Promise<Response | undefined> => {
    const res = await handle(req, server);
    return res && pack(req, res);
  };
// #endregion
