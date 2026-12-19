// /app/api/upload streams the raw body to disk. Pure pieces, then the route itself.
import { test, expect, afterAll } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { streamToFile, UploadTooLarge, bodyGuard, safeUploadName, DEFAULT_BODY_CAP } from "./upload-stream";
import { MAX_UPLOAD_BYTES, FILE_TOO_LARGE } from "./app/limits";
const tmp = tmpTracker();
afterAll(tmp.clean);

const chunks = (parts: number[]) => new ReadableStream<Uint8Array>({
  start(c) { for (const n of parts) c.enqueue(new Uint8Array(n).fill(7)); c.close(); },
});

test("the limit is 1 GB, one constant", () => {
  expect(MAX_UPLOAD_BYTES).toBe(1073741824);
  expect(FILE_TOO_LARGE).toBe("file over 1 GB");
});

test("a stream lands byte for byte and leaves only the file", async () => {
  const dir = tmp.dir("ct-up-");
  const n = await streamToFile(chunks([1000, 2000, 3]), join(dir, "uploads", "a.bin"), 10_000);
  expect(n).toBe(3003);
  expect(readFileSync(join(dir, "uploads", "a.bin")).length).toBe(3003);
  expect(readdirSync(join(dir, "uploads"))).toEqual(["a.bin"]);
});

test("a stream past the limit is refused and its partial file deleted", async () => {
  const dir = tmp.dir("ct-up-");
  await expect(streamToFile(chunks([600, 600]), join(dir, "uploads", "big.bin"), 1000)).rejects.toBeInstanceOf(UploadTooLarge);
  expect(readdirSync(join(dir, "uploads"))).toEqual([]);
});

test("exactly the limit passes", async () => {
  const dir = tmp.dir("ct-up-");
  expect(await streamToFile(chunks([500, 500]), join(dir, "uploads", "x.bin"), 1000)).toBe(1000);
});

test("an aborted stream leaves no partial file", async () => {
  const dir = tmp.dir("ct-up-");
  const broken = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new Uint8Array(500)); },
    async pull(c) { await Bun.sleep(5); c.error(new Error("connection lost")); },
  });
  await expect(streamToFile(broken, join(dir, "uploads", "cut.bin"), 10_000)).rejects.toThrow("connection lost");
  expect(readdirSync(join(dir, "uploads"))).toEqual([]);
});

test("an empty body writes an empty file", async () => {
  const dir = tmp.dir("ct-up-");
  expect(await streamToFile(null, join(dir, "uploads", "empty.txt"), 10)).toBe(0);
  expect(existsSync(join(dir, "uploads", "empty.txt"))).toBe(true);
});

test("name sanitising is the old rule", () => {
  expect(safeUploadName("my file (1).pdf")).toBe("my_file__1_.pdf");
  expect(safeUploadName("")).toBe("upload");
  expect(safeUploadName("x".repeat(300)).length).toBe(120);
});

test("every route but the upload keeps the old body cap", () => {
  const h = (o: Record<string, string>) => new Headers(o);
  expect(bodyGuard("/app/api/start", h({ "content-length": String(DEFAULT_BODY_CAP + 1) }))).toMatchObject({ status: 413 });
  expect(bodyGuard("/app/api/start", h({ "content-length": "100" }))).toBeNull();
  expect(bodyGuard("/app/api/start", h({ "transfer-encoding": "chunked" }))).toMatchObject({ status: 411 });
  expect(bodyGuard("/app/api/start", h({}))).toBeNull(); // a GET
  expect(bodyGuard("/app/api/upload", h({ "content-length": String(MAX_UPLOAD_BYTES) }))).toBeNull();
  expect(bodyGuard("/_ct/app/api/upload", h({ "transfer-encoding": "chunked" }))).toBeNull();
});

test("the route: raw body is stored, multipart and oversize are refused, nothing partial stays", async () => {
  const home = tmp.dir("ct-uproute-");
  process.env.HOME = home;
  const { appRoutes } = await import("./app-server");
  const ctx = { allowed: () => true, cors: () => ({}), dataDir: join(home, "p"), defaultCwd: home, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], mcpFile: join(home, "mcp.json") } as unknown as Parameters<typeof appRoutes>[2];
  const post = (qs: string, init: RequestInit) => appRoutes(new Request("http://x/app/api/upload" + qs, { method: "POST", ...init }), "/app/api/upload", ctx);

  const ok = await post("?name=my%20file.bin&u=abc", { body: new Uint8Array(5000).fill(1), headers: { "content-type": "application/octet-stream" } });
  expect(ok?.status).toBe(200);
  expect(await ok!.json()).toEqual({ ok: true, path: join(home, "uploads", "my_file.bin") });
  expect(readFileSync(join(home, "uploads", "my_file.bin")).length).toBe(5000);

  const fd = new FormData(); fd.append("file", new File([new Uint8Array(10)], "old.bin"));
  const multi = await post("", { body: fd });
  expect(multi?.status).toBe(400);
  expect(await multi!.json()).toEqual({ error: "raw body expected" });

  const big = await post("?name=huge.bin", { body: "x", headers: { "content-length": String(MAX_UPLOAD_BYTES + 1) } });
  expect(big?.status).toBe(413);
  expect(await big!.json()).toEqual({ error: "file over 1 GB" });

  expect((await post("", { body: "x" }))?.status).toBe(400); // no name
  expect(readdirSync(join(home, "uploads"))).toEqual(["my_file.bin"]);
});
