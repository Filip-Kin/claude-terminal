import { expect, test } from "bun:test";
import { UploadStore, failLine, type HeldSend, type Transport } from "./uploads";

// A transport whose calls the test settles by hand.
function rig() {
  const calls: { file: File; progress: (l: number, t: number) => void; ok: (p: string) => void; err: (m: string) => void; aborted: boolean }[] = [];
  const transport: Transport = (file, _k, progress) => {
    let ok!: (p: string) => void; let err!: (m: string) => void;
    const promise = new Promise<string>((res, rej) => { ok = res; err = (m) => rej(new Error(m)); });
    const c = { file, progress, ok, err, aborted: false };
    calls.push(c);
    return { promise, abort: () => { c.aborted = true; err("cancelled"); } };
  };
  const fired: { held: HeldSend; paths: string[] }[] = [];
  let n = 0;
  const store = new UploadStore({ transport, onFire: (held, paths) => fired.push({ held, paths }), newId: () => "id" + ++n, revoke: () => {} });
  return { store, calls, fired };
}
const file = (name: string, size = 100) => new File([new Uint8Array(size)], name);
const tick = () => new Promise((r) => setTimeout(r, 0));

test("a chip exists at once and progress is a percent", () => {
  const { store, calls } = rig();
  const id = store.start(file("a.pdf", 200), null);
  expect(store.get(id)).toMatchObject({ status: "uploading", percent: 0, name: "a.pdf" });
  calls[0].progress(50, 200);
  expect(store.get(id)?.percent).toBe(25);
  calls[0].progress(900, 200);
  expect(store.get(id)?.percent).toBe(100);
});

test("files upload in parallel", () => {
  const { store, calls } = rig();
  store.start(file("a"), null); store.start(file("b"), null); store.start(file("c"), null);
  expect(calls).toHaveLength(3);
});

test("success stores the server path", async () => {
  const { store, calls } = rig();
  const id = store.start(file("a"), null);
  calls[0].ok("/w/uploads/a");
  await tick();
  expect(store.get(id)).toMatchObject({ status: "done", path: "/w/uploads/a", percent: 100 });
});

test("failure keeps the chip with the real reason", async () => {
  const { store, calls } = rig();
  const id = store.start(file("a"), null);
  calls[0].err("no connection");
  await tick();
  expect(store.get(id)).toMatchObject({ status: "failed", reason: "no connection" });
  expect(failLine(store.get(id)!.reason!)).toBe("Upload failed: no connection");
});

test("remove aborts a running upload and drops the chip", async () => {
  const { store, calls } = rig();
  const id = store.start(file("a"), null);
  store.remove(id);
  await tick();
  expect(calls[0].aborted).toBe(true);
  expect(store.get(id)).toBeUndefined();
});

test("a held send fires once, after all uploads end, with paths in order", async () => {
  const { store, calls, fired } = rig();
  const a = store.start(file("a"), null); const b = store.start(file("b"), null);
  store.hold("conv1", "hello", [a, b]);
  expect(store.heldFor("conv1")).toHaveLength(1);
  calls[1].ok("/p/b"); await tick();
  expect(fired).toHaveLength(0);
  calls[0].ok("/p/a"); await tick();
  expect(fired).toHaveLength(1);
  expect(fired[0].paths).toEqual(["/p/a", "/p/b"]);
  expect(fired[0].held).toMatchObject({ convKey: "conv1", raw: "hello" });
  expect(store.heldFor("conv1")).toHaveLength(0);
  await tick();
  expect(fired).toHaveLength(1);
});

test("a held send does not fire on failure and reports the reason", async () => {
  const { store, calls, fired } = rig();
  const a = store.start(file("a"), null); const b = store.start(file("b"), null);
  const h = store.hold("conv1", "hi", [a, b]);
  calls[0].err("HTTP 413"); await tick();
  calls[1].ok("/p/b"); await tick();
  expect(fired).toHaveLength(0);
  expect(store.getHeld(h)).toMatchObject({ status: "failed", reason: "HTTP 413" });
});

test("retry re-runs the failed upload and the send fires once when it succeeds", async () => {
  const { store, calls, fired } = rig();
  const a = store.start(file("a"), null);
  const h = store.hold("conv1", "hi", [a]);
  calls[0].err("no connection"); await tick();
  expect(store.getHeld(h)?.status).toBe("failed");
  store.retryHeld(h);
  expect(store.getHeld(h)?.status).toBe("waiting");
  expect(calls).toHaveLength(2);
  calls[1].ok("/p/a"); await tick();
  expect(fired).toHaveLength(1);
  expect(fired[0].paths).toEqual(["/p/a"]);
});

test("discard returns the text, aborts running uploads and never fires", async () => {
  const { store, calls, fired } = rig();
  const a = store.start(file("a"), null); const b = store.start(file("b"), null);
  const h = store.hold("conv1", "keep me", [a, b]);
  calls[0].err("x"); await tick();
  expect(store.discardHeld(h)).toBe("keep me");
  expect(calls[1].aborted).toBe(true);
  expect(store.get(a)).toBeUndefined();
  calls[1].ok("/p/b"); await tick();
  expect(fired).toHaveLength(0);
  expect(store.discardHeld(h)).toBeNull();
});

test("a held send keeps its conversation key when the view moves", async () => {
  const { store, calls, fired } = rig();
  const a = store.start(file("a"), "convA");
  store.hold("convA", "t", [a]);
  expect(store.heldFor("convB")).toHaveLength(0);
  calls[0].ok("/p/a"); await tick();
  expect(fired[0].held.convKey).toBe("convA");
});

test("held send with finished edit chips fires at once", () => {
  const { store, fired } = rig();
  const a = store.addDone({ name: "a.png", path: "/p/a.png", isImage: true });
  store.hold("c", "t", [a]);
  expect(fired).toHaveLength(1);
});

test("subscribers see every change", async () => {
  const { store, calls } = rig();
  let n = 0; store.subscribe(() => n++);
  store.start(file("a"), null); calls[0].progress(1, 100); calls[0].ok("/p"); await tick();
  expect(n).toBeGreaterThanOrEqual(3);
});

// #region worker hand-over
import { blocksReload, type Handover, type HeldJob, type HeldRow } from "./uploads";

function rigH(opts: { available?: boolean; handFails?: boolean } = {}) {
  const jobs: HeldJob[] = []; const discards: string[] = []; const attaches: string[] = [];
  let progress: ((u: number, t: number) => void) | null = null;
  let attachFails = false;
  const handover: Handover = {
    available: () => opts.available !== false,
    hand: async (job, p) => { if (opts.handFails) throw new Error("no registration"); jobs.push(job); progress = p; },
    attach: async (id, p) => { attaches.push(id); progress = p; if (attachFails) throw new Error("gone"); },
    discard: async (id) => { discards.push(id); },
  };
  return { jobs, discards, attaches, handover, progress: () => progress, failAttach: () => { attachFails = true; } };
}
function rigW(opts: { available?: boolean; handFails?: boolean } = {}) {
  const calls: { file: File; progress: (l: number, t: number) => void; ok: (p: string) => void; err: (m: string) => void; aborted: boolean }[] = [];
  const transport: Transport = (file, _k, progress) => {
    let ok!: (p: string) => void; let err!: (m: string) => void;
    const promise = new Promise<string>((res, rej) => { ok = res; err = (m) => rej(new Error(m)); });
    const c = { file, progress, ok, err, aborted: false }; calls.push(c);
    return { promise, abort: () => { c.aborted = true; } };
  };
  const h = rigH(opts);
  const fired: { held: HeldSend; paths: string[] }[] = [];
  let n = 0;
  const store = new UploadStore({ transport, onFire: (held, paths) => fired.push({ held, paths }), newId: () => "w" + ++n, revoke: () => {}, handover: h.handover });
  return { store, calls, fired, ...h };
}
const START = { resume: "conv1", model: "m" };

test("send while uploading hands the message to the worker and aborts the page uploads", async () => {
  const { store, calls, jobs, fired } = rigW();
  const done = store.addDone({ name: "d.txt", path: "/p/d.txt" });
  const up = store.start(file("a.pdf"), "conv1");
  const h = store.hold("conv1", "typed", [done, up], START);
  await tick();
  expect(store.getHeld(h)).toMatchObject({ owner: "worker", status: "waiting", regId: h });
  expect(calls[0].aborted).toBe(true);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ heldId: h, convKey: "conv1", raw: "typed", start: START, regId: h });
  expect(jobs[0].files.map((f) => [f.name, f.path])).toEqual([["d.txt", "/p/d.txt"], ["a.pdf", undefined]]);
  expect(jobs[0].files[1].file?.name).toBe("a.pdf");
  calls[0].ok("/late"); await tick(); // the aborted XHR cannot finish the message
  expect(fired).toHaveLength(0);
  expect(store.get(up)?.status).toBe("uploading");
});

test("progress from the worker is one percent for every unfinished file", async () => {
  const { store, progress } = rigW();
  const a = store.start(file("a"), "c"); const b = store.addDone({ name: "b", path: "/b" });
  store.hold("c", "t", [a, b], START); await tick();
  progress()!(50, 200);
  expect(store.get(a)?.percent).toBe(25);
  expect(store.get(b)?.percent).toBe(100);
});

test("worker progress never moves the bar backwards after the hand-over", async () => {
  const { store, calls, progress } = rigW();
  const a = store.start(file("a", 1000), "c");
  calls[0].progress(500, 1000); // the page XHR had shown 50%
  expect(store.get(a)?.percent).toBe(50);
  store.hold("c", "t", [a], START); await tick();
  progress()!(380, 1000); // the registration reports less
  expect(store.get(a)?.percent).toBe(50);
  progress()!(800, 1000);
  expect(store.get(a)?.percent).toBe(80);
});

test("worker sent removes the message and its files, never fires the page path", async () => {
  const { store, fired } = rigW();
  const a = store.start(file("a"), "c");
  const h = store.hold("c", "t", [a], START); await tick();
  const got = store.workerSent(h);
  expect(got?.raw).toBe("t");
  expect(store.getHeld(h)).toBeUndefined();
  expect(store.get(a)).toBeUndefined();
  expect(store.workerSent(h)).toBeUndefined(); // a repeated message does nothing
  expect(fired).toHaveLength(0);
});

test("worker failure shows the reason; retry makes a new registration for the same held id", async () => {
  const { store, jobs } = rigW();
  const a = store.start(file("a"), "c");
  const h = store.hold("c", "t", [a], START); await tick();
  store.workerFailed(h, "no connection");
  expect(store.getHeld(h)).toMatchObject({ status: "failed", reason: "no connection" });
  expect(store.get(a)).toMatchObject({ status: "failed", reason: "no connection" });
  store.retryHeld(h); await tick();
  expect(store.getHeld(h)).toMatchObject({ status: "waiting", regId: h + ":1" });
  expect(jobs).toHaveLength(2);
  expect(jobs[1]).toMatchObject({ heldId: h, regId: h + ":1" });
  expect(store.get(a)?.status).toBe("uploading");
});

// 2026-12-31: Android's Background Fetch delivered the picture with no body.
test("a worker upload that did not arrive whole: the page uploads the file and the message goes out once", async () => {
  const { store, calls, fired, discards } = rigW();
  const a = store.start(file("a"), "c");
  const h = store.hold("c", "t", [a], START); await tick();
  store.workerFailed(h, "file arrived incomplete", true);
  expect(store.getHeld(h)).toMatchObject({ owner: "page", status: "waiting" });
  expect(discards).toEqual([h]);
  expect(calls).toHaveLength(2);
  calls[1].ok("/p/a"); await tick();
  expect(fired.map((f) => f.paths)).toEqual([["/p/a"]]);
  store.workerFailed(h, "file arrived incomplete", true); // told twice
  expect(calls).toHaveLength(2);
});

test("the page's own upload fails too: the real reason shows, and a retry stays with the page", async () => {
  const { store, calls, jobs } = rigW();
  const a = store.start(file("a"), "c");
  const h = store.hold("c", "t", [a], START); await tick();
  store.workerFailed(h, "file arrived incomplete", true);
  calls[1].err("file not readable"); await tick();
  expect(store.getHeld(h)).toMatchObject({ owner: "page", status: "failed", reason: "file not readable" });
  store.retryHeld(h); await tick();
  expect(calls).toHaveLength(3); expect(jobs).toHaveLength(1);
});

test("restore: a row whose upload arrived incomplete is uploaded by the page", async () => {
  const { store, calls, fired } = rigW();
  store.restore([{ heldId: "r1", convKey: "c", raw: "t", start: START, regId: "r1", status: "failed", reason: "file arrived incomplete", incomplete: true, createdAt: 1, files: [{ id: "u1", name: "a", file: file("a") }] }]);
  expect(calls).toHaveLength(1);
  calls[0].ok("/p/a"); await tick();
  expect(fired).toHaveLength(1);
});

test("an empty file is refused at once", () => {
  const { store, calls } = rigW();
  expect(store.get(store.start(new File([], "x.jpg"), "c"))).toMatchObject({ status: "failed", reason: "file is empty", retryable: false });
  expect(calls).toHaveLength(0);
});

test("discard of a worker message tells the worker and returns the text", async () => {
  const { store, discards } = rigW();
  const a = store.start(file("a"), "c");
  const h = store.hold("c", "keep", [a], START); await tick();
  expect(store.discardHeld(h)).toBe("keep");
  await tick();
  expect(discards).toEqual([h]);
  expect(store.get(a)).toBeUndefined();
});

test("a refused hand-over falls back to page-owned uploads that fire once", async () => {
  const { store, calls, fired } = rigW({ handFails: true });
  const a = store.start(file("a"), "c");
  const h = store.hold("c", "t", [a], START); await tick(); await tick();
  expect(store.getHeld(h)?.owner).toBe("page");
  expect(calls).toHaveLength(2); // the aborted one and the restarted one
  calls[1].ok("/p/a"); await tick();
  expect(fired).toHaveLength(1);
  expect(fired[0].paths).toEqual(["/p/a"]);
});

test("no Background Fetch: the page keeps the message", async () => {
  const { store, jobs } = rigW({ available: false });
  const a = store.start(file("a"), "c");
  const h = store.hold("c", "t", [a], START); await tick();
  expect(store.getHeld(h)?.owner).toBe("page");
  expect(jobs).toHaveLength(0);
});

test("a failed chip at send time is not handed over", async () => {
  const { store, jobs, calls } = rigW();
  const a = store.start(file("a"), "c");
  const b = store.start(file("b"), "c");
  calls[1].err("HTTP 413"); await tick();
  const h = store.hold("c", "t", [a, b], START); await tick();
  expect(jobs).toHaveLength(0);
  expect(store.getHeld(h)).toMatchObject({ owner: "page", status: "failed", reason: "HTTP 413" });
});

test("restore: a waiting row follows its registration, a failed row offers retry", async () => {
  const { store, attaches, jobs } = rigW();
  const f = new File([new Uint8Array(10)], "x.png", { type: "image/png" });
  const rows: HeldRow[] = [
    { heldId: "r1", convKey: "c1", raw: "one", start: START, regId: "r1", status: "waiting", createdAt: 1, files: [{ id: "u1", name: "x.png", file: f }, { id: "u2", name: "d.txt", path: "/p/d.txt" }] },
    { heldId: "r2", convKey: "c1", raw: "two", start: START, regId: "r2:1", status: "failed", reason: "no connection", createdAt: 2, files: [{ id: "u3", name: "y.pdf", file: file("y.pdf") }] },
  ];
  store.restore(rows);
  expect(attaches).toEqual(["r1"]);
  expect(store.heldFor("c1").map((h) => [h.id, h.status, h.owner])).toEqual([["r1", "waiting", "worker"], ["r2", "failed", "worker"]]);
  expect(store.get("u2")).toMatchObject({ status: "done", path: "/p/d.txt" });
  expect(store.get("u1")).toMatchObject({ status: "uploading", isImage: true });
  expect(store.get("u3")).toMatchObject({ status: "failed", reason: "no connection" });
  store.retryHeld("r2"); await tick();
  expect(jobs[0]).toMatchObject({ heldId: "r2", regId: "r2:2" });
  expect(jobs[0].files[0].file?.name).toBe("y.pdf"); // retry works from the stored blob
});

test("restore: a registration that is gone becomes a failed message", async () => {
  const { store, failAttach } = rigW();
  failAttach();
  store.restore([{ heldId: "r1", convKey: "c", raw: "t", start: {}, regId: "r1", status: "waiting", createdAt: 1, files: [{ id: "u1", name: "a", file: file("a") }] }]);
  await tick(); await tick();
  expect(store.getHeld("r1")).toMatchObject({ status: "failed", reason: "cancelled" });
});

test("the new-build reload waits for page-owned work, not for the worker", async () => {
  const { store } = rigW();
  expect(blocksReload("", store)).toBe(false);
  expect(blocksReload("  draft ", store)).toBe(true);
  const a = store.start(file("a"), "c");
  expect(blocksReload("", store)).toBe(true);           // chip uploading
  const h = store.hold("c", "t", [a], START); await tick();
  expect(blocksReload("", store)).toBe(false);          // the worker owns it now
  store.workerSent(h);
  const p = rigW({ available: false });
  const b = p.store.start(file("b"), "c");
  p.store.hold("c", "t", [b]);
  expect(blocksReload("", p.store)).toBe(true);         // page-owned held message
});
// #endregion

// #region upload limit
import { MAX_UPLOAD_BYTES } from "./limits";
test("a file over 1 GB never starts: the chip is failed at once and a retry does nothing", async () => {
  const { store, calls } = rig();
  const huge = { name: "huge.iso", size: MAX_UPLOAD_BYTES + 1, type: "application/octet-stream" } as File;
  const id = store.start(huge, null);
  expect(calls).toHaveLength(0);
  expect(store.get(id)).toMatchObject({ status: "failed", reason: "file over 1 GB", retryable: false });
  expect(failLine(store.get(id)!.reason!)).toBe("Upload failed: file over 1 GB");
  store.retry(id);
  expect(calls).toHaveLength(0);
  expect(store.get(id)?.status).toBe("failed");
});

test("a file of exactly 1 GB starts", () => {
  const { store, calls } = rig();
  const edge = { name: "edge.bin", size: MAX_UPLOAD_BYTES, type: "" } as File;
  expect(store.get(store.start(edge, null))?.status).toBe("uploading");
  expect(calls).toHaveLength(1);
});
// #endregion
