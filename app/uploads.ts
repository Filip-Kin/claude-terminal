// Composer upload state. Lives outside React so a chip, its progress and a held message survive
// re-renders and conversation switches. Pure logic: the network transport is injected.

import { MAX_UPLOAD_BYTES, FILE_TOO_LARGE, FILE_EMPTY } from "./limits";

// #region types
export type UploadStatus = "uploading" | "done" | "failed";

export interface Upload {
  id: string;
  name: string;
  size: number;
  isImage: boolean;
  preview?: string;
  status: UploadStatus;
  loaded: number;
  total: number;
  percent: number;
  path?: string;
  reason?: string; // why it failed, without the "Upload failed:" prefix
  retryable?: boolean; // false: a retry cannot help (file over the limit)
}

export interface StartBody { resume?: string; model?: string; effort?: string; plan?: string; cwd?: string; tz?: string; circle?: string }

export interface HeldSend {
  id: string;
  convKey: string; // the conversation id (or the new chat's local id) the message was sent from
  raw: string;
  ids: string[];
  status: "waiting" | "failed";
  reason?: string;
  // "page": this page sends it when the uploads end. "worker": the service worker uploads the files
  // (Background Fetch) and sends the message, even with the app closed. One owner at a time.
  owner: "page" | "worker";
  start?: StartBody;
  regId?: string; // the Background Fetch registration id of the current attempt
  attempt?: number;
}

// What the service worker needs to finish a message. Stored in IndexedDB (File objects included).
export interface HeldFile { id: string; name: string; path?: string; file?: File }
export interface HeldRow {
  heldId: string; convKey: string; raw: string; start: StartBody;
  files: HeldFile[]; regId: string; status: "waiting" | "failed"; reason?: string; createdAt: number;
  incomplete?: boolean; // the worker's upload did not arrive whole: the page uploads the files itself
}

export type HeldJob = HeldRow;
export interface Handover {
  available(): boolean;
  // Persist the row, then register the Background Fetch for the files without a path.
  hand(job: HeldJob, onProgress: (uploaded: number, total: number) => void): Promise<void>;
  // A reopened page: follow a registration that is already running. Rejects when it is gone.
  attach(regId: string, onProgress: (uploaded: number, total: number) => void): Promise<void>;
  discard(heldId: string, regId: string): Promise<void>;
}

export interface TransportCall { promise: Promise<string>; abort(): void }
export type Transport = (file: File, convKey: string | null, onProgress: (loaded: number, total: number) => void) => TransportCall;

export interface UploadStoreOpts {
  transport: Transport;
  onFire: (held: HeldSend, paths: string[]) => void;
  newId?: () => string;
  revoke?: (url: string) => void;
  handover?: Handover;
}

export interface DoneMeta { name: string; path: string; isImage?: boolean; preview?: string }
// #endregion

export const failLine = (reason: string) => `Upload failed: ${reason}`;

// #region store
export class UploadStore {
  private uploads = new Map<string, Upload>();
  private files = new Map<string, { file: File; convKey: string | null }>();
  private calls = new Map<string, TransportCall>();
  private helds = new Map<string, HeldSend>();
  private subs = new Set<() => void>();
  private snap = { uploads: this.uploads, helds: this.helds, v: 0 };
  private readonly transport: Transport;
  private readonly onFire: (held: HeldSend, paths: string[]) => void;
  private readonly newId: () => string;
  private readonly revoke: (url: string) => void;
  private handover?: Handover;

  constructor(o: UploadStoreOpts) {
    this.handover = o.handover;
    this.transport = o.transport; this.onFire = o.onFire;
    this.newId = o.newId ?? (() => crypto.randomUUID());
    this.revoke = o.revoke ?? ((u) => { try { URL.revokeObjectURL(u); } catch { /* not a browser */ } });
  }

  // useSyncExternalStore pair. The snapshot object changes on every mutation.
  subscribe = (fn: () => void) => { this.subs.add(fn); return () => { this.subs.delete(fn); }; };
  getSnapshot = () => this.snap;
  private emit() { this.snap = { uploads: this.uploads, helds: this.helds, v: this.snap.v + 1 }; for (const f of [...this.subs]) f(); }

  get(id: string): Upload | undefined { return this.uploads.get(id); }
  heldFor(convKey: string | null): HeldSend[] { return [...this.helds.values()].filter((h) => h.convKey === convKey); }
  getHeld(id: string): HeldSend | undefined { return this.helds.get(id); }

  // A chip for a file that is already on the server (edit chips).
  addDone(m: DoneMeta): string {
    const id = this.newId();
    this.uploads.set(id, { id, name: m.name, size: 0, isImage: !!m.isImage, preview: m.preview, status: "done", loaded: 0, total: 0, percent: 100, path: m.path });
    this.emit();
    return id;
  }

  // The chip exists from this call on, before the first byte is sent.
  start(file: File, convKey: string | null, preview?: string): string {
    const id = this.newId();
    const unfit = file.size > MAX_UPLOAD_BYTES ? FILE_TOO_LARGE : file.size === 0 ? FILE_EMPTY : null;
    if (unfit) {
      // Never sent: the chip is failed at once and a retry would fail the same way.
      console.error("[upload]", file.name, unfit);
      this.uploads.set(id, { id, name: file.name, size: file.size, isImage: file.type.startsWith("image/"), preview, status: "failed", loaded: 0, total: file.size, percent: 0, reason: unfit, retryable: false });
      this.emit();
      return id;
    }
    this.uploads.set(id, { id, name: file.name, size: file.size, isImage: file.type.startsWith("image/"), preview, status: "uploading", loaded: 0, total: file.size, percent: 0 });
    this.files.set(id, { file, convKey });
    this.run(id);
    return id;
  }

  private run(id: string) {
    const f = this.files.get(id); const u = this.uploads.get(id);
    if (!f || !u || u.retryable === false) return;
    this.uploads.set(id, { ...u, status: "uploading", loaded: 0, percent: 0, reason: undefined });
    let call: TransportCall;
    try {
      call = this.transport(f.file, f.convKey, (loaded, total) => this.progress(id, loaded, total));
    } catch (e) { this.fail(id, e); return; }
    this.calls.set(id, call);
    call.promise.then((path) => this.succeed(id, call, path), (e) => this.fail(id, e, call));
    this.emit();
  }

  private live(id: string, call?: TransportCall) { return this.uploads.has(id) && (!call || this.calls.get(id) === call); }

  private progress(id: string, loaded: number, total: number) {
    const u = this.uploads.get(id);
    if (!u || u.status !== "uploading") return;
    const t = total > 0 ? total : u.total;
    const percent = t > 0 ? Math.min(100, Math.max(0, Math.floor((loaded / t) * 100))) : 0;
    this.uploads.set(id, { ...u, loaded, total: t, percent });
    this.emit();
  }

  private succeed(id: string, call: TransportCall, path: string) {
    if (!this.live(id, call)) return;
    const u = this.uploads.get(id)!;
    this.calls.delete(id);
    this.uploads.set(id, { ...u, status: "done", percent: 100, path });
    this.settled(id);
    this.emit();
  }

  private fail(id: string, e: unknown, call?: TransportCall) {
    if (!this.live(id, call)) return;
    const u = this.uploads.get(id)!;
    const reason = e instanceof Error && e.message ? e.message : String(e || "unknown");
    console.error("[upload]", u.name, reason);
    this.calls.delete(id);
    this.uploads.set(id, { ...u, status: "failed", reason });
    this.settled(id);
    this.emit();
  }

  retry(id: string) {
    const u = this.uploads.get(id);
    if (!u || u.status !== "failed" || u.retryable === false || !this.files.has(id)) return;
    this.run(id);
  }

  // × on a chip: abort a running upload and forget the chip.
  remove(id: string) {
    const call = this.calls.get(id);
    this.calls.delete(id);
    const u = this.uploads.get(id);
    this.uploads.delete(id); this.files.delete(id);
    if (call) { try { call.abort(); } catch { /* already closed */ } }
    if (u?.preview) this.revoke(u.preview);
    this.emit();
  }
  removeAll(ids: string[]) { for (const id of ids) this.remove(id); }

  // #region held sends
  // A message sent while some of its files are still uploading. It fires once, when all are done.
  hold(convKey: string, raw: string, ids: string[], start?: StartBody): string {
    const held: HeldSend = { id: this.newId(), convKey, raw, ids: [...ids], status: "waiting", owner: "page", start };
    this.helds.set(held.id, held);
    const ups = held.ids.map((i) => this.uploads.get(i));
    const running = ups.some((u) => u?.status === "uploading");
    const sound = ups.every((u) => u && u.status !== "failed");
    if (start && running && sound && this.handover?.available()) this.handOver(held);
    else this.check(held);
    this.emit();
    return held.id;
  }

  // #region hand-over to the service worker
  // From here the worker owns the message: the page stops its own uploads and never sends it.
  private handOver(held: HeldSend) {
    held.owner = "worker"; held.attempt = 0; held.regId = held.id;
    for (const id of held.ids) {
      const call = this.calls.get(id);
      this.calls.delete(id); // a late settle of the aborted call is ignored (live() fails)
      if (call) { try { call.abort(); } catch { /* already closed */ } }
    }
    void this.submitJob(held, (e) => this.handoverRefused(held, e));
  }

  private jobFor(held: HeldSend): HeldJob {
    return {
      heldId: held.id, convKey: held.convKey, raw: held.raw, start: held.start ?? {}, regId: held.regId ?? held.id,
      status: "waiting", createdAt: Date.now(),
      files: held.ids.map((id) => {
        const u = this.uploads.get(id)!;
        return { id, name: u.name, path: u.status === "done" ? u.path : undefined, file: this.files.get(id)?.file };
      }),
    };
  }

  private async submitJob(held: HeldSend, onError: (e: unknown) => void) {
    try { await this.handover!.hand(this.jobFor(held), (up, total) => this.workerProgress(held.id, up, total)); }
    catch (e) { if (this.helds.get(held.id) === held) onError(e); }
  }

  // The worker could not take the message on first hand-over: the page keeps it, as before.
  private handoverRefused(held: HeldSend, e: unknown) {
    console.error("[upload] hand-over refused", held.id, e);
    held.owner = "page"; held.regId = undefined;
    for (const id of held.ids) if (this.uploads.get(id)?.status === "uploading") this.run(id);
    this.check(held);
    this.emit();
  }

  workerProgress(heldId: string, uploaded: number, total: number) {
    const h = this.helds.get(heldId);
    if (!h || h.owner !== "worker" || h.status !== "waiting") return;
    const percent = total > 0 ? Math.min(100, Math.max(0, Math.floor((uploaded / total) * 100))) : 0;
    for (const id of h.ids) { const u = this.uploads.get(id); if (u?.status === "uploading") this.uploads.set(id, { ...u, percent: Math.max(u.percent, percent), loaded: uploaded, total }); } // never backwards: the page XHR may have shown more before the hand-over
    this.emit();
  }

  // The worker sent the message. Returns it so the caller can resync the chat; undefined if unknown.
  workerSent(heldId: string): HeldSend | undefined {
    const h = this.helds.get(heldId);
    if (!h) return undefined;
    this.helds.delete(heldId);
    for (const id of h.ids) { const u = this.uploads.get(id); this.uploads.delete(id); this.files.delete(id); if (u?.preview) this.revoke(u.preview); }
    this.emit();
    return h;
  }

  // `incomplete`: the worker's upload reached the server without the whole file. The page has the file
  // and its own upload carries it, so it takes the message back instead of showing a failure.
  workerFailed(heldId: string, reason: string, incomplete = false) {
    const h = this.helds.get(heldId);
    if (!h) return;
    if (incomplete && h.ids.every((id) => this.uploads.get(id)?.status === "done" || this.files.has(id))) { this.takeBack(h); return; }
    h.status = "failed"; h.reason = reason;
    for (const id of h.ids) { const u = this.uploads.get(id); if (u && u.status === "uploading") this.uploads.set(id, { ...u, status: "failed", reason }); }
    this.emit();
  }

  private takeBack(h: HeldSend) {
    console.error("[upload] worker upload incomplete, page uploads", h.id);
    const regId = h.regId ?? h.id;
    h.owner = "page"; h.regId = undefined; h.status = "waiting"; h.reason = undefined;
    this.handover?.discard(h.id, regId).catch((e) => console.error("[upload] discard failed", h.id, e)); // the row: the worker is done with it
    for (const id of h.ids) if (this.uploads.get(id)?.status !== "done") this.run(id);
    this.check(h);
    this.emit();
  }

  // Rows left by an earlier page: show each message again and follow its registration.
  restore(rows: HeldRow[]) {
    for (const r of rows) {
      if (this.helds.has(r.heldId)) continue;
      const ids: string[] = [];
      for (const f of r.files) {
        const done = f.path !== undefined;
        const status: UploadStatus = done ? "done" : r.status === "failed" ? "failed" : "uploading";
        this.uploads.set(f.id, { id: f.id, name: f.name, size: f.file?.size ?? 0, isImage: !!f.file?.type.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|heic|heif|svg|avif)$/i.test(f.name), status, loaded: 0, total: f.file?.size ?? 0, percent: done ? 100 : 0, path: f.path, reason: status === "failed" ? r.reason : undefined });
        if (f.file) this.files.set(f.id, { file: f.file, convKey: r.convKey });
        ids.push(f.id);
      }
      const held: HeldSend = { id: r.heldId, convKey: r.convKey, raw: r.raw, ids, status: r.status, reason: r.reason, owner: "worker", start: r.start, regId: r.regId, attempt: Number(r.regId.split(":")[1]) || 0 };
      this.helds.set(held.id, held);
      if (r.status === "failed" && r.incomplete) { this.workerFailed(held.id, r.reason ?? "failed", true); continue; }
      if (r.status === "waiting" && this.handover) {
        this.handover.attach(r.regId, (up, total) => this.workerProgress(held.id, up, total))
          .catch((e) => { console.error("[upload] registration gone", held.id, e); if (this.helds.get(held.id) === held) this.workerFailed(held.id, "cancelled"); });
      }
    }
    this.emit();
  }
  // #endregion

  private settled(id: string) { for (const h of [...this.helds.values()]) if (h.ids.includes(id)) this.check(h); }

  private check(held: HeldSend) {
    if (!this.helds.has(held.id) || held.owner === "worker") return;
    const ups = held.ids.map((i) => this.uploads.get(i));
    const bad = ups.find((u) => !u || u.status === "failed");
    if (bad) { held.status = "failed"; held.reason = bad.reason || "file missing"; return; }
    if (ups.every((u) => u!.status === "done")) {
      this.helds.delete(held.id); // before the callback: it fires once
      const paths = ups.map((u) => u!.path as string);
      for (const i of held.ids) { const u = this.uploads.get(i); this.uploads.delete(i); this.files.delete(i); if (u?.preview) this.revoke(u.preview); }
      this.onFire(held, paths);
      return;
    }
    held.status = "waiting"; held.reason = undefined;
  }

  retryHeld(id: string) {
    const h = this.helds.get(id);
    if (!h || h.status !== "failed") return;
    h.status = "waiting"; h.reason = undefined;
    if (h.owner === "worker") {
      // A new registration for the files that did not finish; the row keeps the same held id.
      h.attempt = (h.attempt ?? 0) + 1; h.regId = h.id + ":" + h.attempt;
      for (const i of h.ids) { const u = this.uploads.get(i); if (u?.status === "failed") this.uploads.set(i, { ...u, status: "uploading", percent: 0, loaded: 0, reason: undefined }); }
      void this.submitJob(h, (e) => { console.error("[upload] retry refused", h.id, e); this.workerFailed(h.id, e instanceof Error && e.message ? e.message : "hand-over failed"); h.status = "failed"; this.emit(); });
      this.emit();
      return;
    }
    for (const i of h.ids) if (this.uploads.get(i)?.status === "failed") this.run(i);
    this.check(h);
    this.emit();
  }

  // Returns the typed text so the composer can take it back.
  discardHeld(id: string): string | null {
    const h = this.helds.get(id);
    if (!h) return null;
    this.helds.delete(id);
    if (h.owner === "worker" && this.handover) this.handover.discard(h.id, h.regId ?? h.id).catch((e) => console.error("[upload] discard failed", h.id, e));
    this.removeAll(h.ids);
    this.emit();
    return h.raw;
  }
  // #endregion
}
// #endregion

// #region reload gate
// Work only this page can finish: a running chip, or a message it holds. A message handed to the
// service worker does not count, the worker finishes it without the page.
export function pageOwnsWork(store: UploadStore): boolean {
  const snap = store.getSnapshot();
  const workerIds = new Set<string>();
  for (const h of snap.helds.values()) { if (h.owner === "page") return true; for (const id of h.ids) workerIds.add(id); }
  for (const u of snap.uploads.values()) if (u.status === "uploading" && !workerIds.has(u.id)) return true;
  return false;
}
// The new-build reload waits for an unsent draft and for page-owned uploads.
export const blocksReload = (draft: string, store: UploadStore) => !!draft.trim() || pageOwnsWork(store);
// #endregion

// #region browser transport
// XMLHttpRequest, because fetch has no upload progress.
export const xhrTransport: Transport = (file, convKey, onProgress) => {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<string>((resolve, reject) => {
    // The file is the raw request body, so the server streams it to disk without buffering it.
    xhr.open("POST", uploadUrl(file.name, file.size, convKey));
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); };
    // The browser reports a file it can no longer read (moved, deleted, access gone) as a network error.
    xhr.onerror = () => { file.slice(0, 1).arrayBuffer().then(() => reject(new Error("no connection")), () => reject(new Error("file not readable"))); };
    xhr.ontimeout = () => reject(new Error("timed out"));
    xhr.onabort = () => reject(new Error("cancelled"));
    xhr.onload = () => {
      let body: { path?: unknown; error?: unknown } = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && typeof body.path === "string") { resolve(body.path); return; }
      if (xhr.status === 413) { reject(new Error(FILE_TOO_LARGE)); return; }
      reject(new Error(typeof body.error === "string" && body.error ? body.error : `HTTP ${xhr.status}`));
    };
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
};

// POST /app/api/upload?name=<file>&size=<bytes>&id=<conversation>&u=<upload id>: the raw-body form (app-server.ts).
export function uploadUrl(name: string, size: number, convKey: string | null, uploadId?: string): string {
  const q = new URLSearchParams({ name, size: String(size) });
  if (convKey) q.set("id", convKey);
  if (uploadId) q.set("u", uploadId);
  return "/app/api/upload?" + q.toString();
}
// #endregion
