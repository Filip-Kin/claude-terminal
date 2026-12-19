// Server side of /app/api/upload: a raw request body streamed to disk, never held in memory, and the
// body-size guard that keeps every other route at Bun's default cap.
import { mkdir, rename, rm } from "fs/promises";
import { basename, dirname, join } from "path";
import { FILE_TOO_LARGE } from "./app/limits";

// Bun's default maxRequestBodySize: 128 MiB (measured 2026-12-19 on Bun 1.4.4: 133 000 000 B passed
// the cap, 135 000 000 B got 413). server.ts raises the cap for the upload route only.
export const DEFAULT_BODY_CAP = 128 * 1024 * 1024;

export class UploadTooLarge extends Error { constructor() { super(FILE_TOO_LARGE); } }

export const isUploadPath = (path: string) => path === "/app/api/upload" || path === "/_ct/app/api/upload";

// Every route but the upload keeps the old cap, whatever the server-wide cap is. A body with no
// length (chunked) cannot be checked up front, so it is refused for those routes.
export function bodyGuard(path: string, headers: Headers): { status: number; error: string } | null {
  if (isUploadPath(path)) return null;
  const len = headers.get("content-length");
  if (len !== null) return Number(len) > DEFAULT_BODY_CAP ? { status: 413, error: "body too large" } : null;
  if (/chunked/i.test(headers.get("transfer-encoding") || "")) return { status: 411, error: "length required" };
  return null;
}

export const safeUploadName = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "upload";

// Writes through a temp file in the same folder and renames at the end, so a failed, aborted or
// oversize stream leaves nothing behind. Holds at most one chunk plus the sink's 1 MiB buffer.
export async function streamToFile(body: ReadableStream<Uint8Array> | null, dest: string, max: number): Promise<number> {
  await mkdir(dirname(dest), { recursive: true });
  const tmp = join(dirname(dest), "." + basename(dest) + ".part-" + crypto.randomUUID());
  const sink = Bun.file(tmp).writer({ highWaterMark: 1024 * 1024 });
  const reader = body?.getReader();
  let n = 0;
  try {
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.byteLength;
        if (n > max) throw new UploadTooLarge();
        const w = sink.write(value);
        if (w instanceof Promise) await w;
      }
    }
    await sink.end();
    await rename(tmp, dest);
    return n;
  } catch (e) {
    try { await reader?.cancel(); } catch { /* already closed */ }
    try { await sink.end(); } catch { /* nothing written */ }
    await rm(tmp, { force: true });
    throw e;
  }
}
