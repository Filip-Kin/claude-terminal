// Page side of the hand-over to the service worker (Background Fetch). Pure state lives in
// uploads.ts; this file only talks to the browser. Browsers without Background Fetch (iOS, Firefox)
// report available() false and the page keeps owning the held message.
import * as offline from "./offline";
import type { Handover, HeldJob } from "./uploads";

// #region browser types (not in lib.dom)
interface BgFetchRegistration extends EventTarget { id: string; uploaded: number; uploadTotal: number; abort(): Promise<boolean> }
interface BgFetchManager {
  fetch(id: string, requests: Request[], options: { title: string }): Promise<BgFetchRegistration>;
  get(id: string): Promise<BgFetchRegistration | undefined>;
}
type BgReg = ServiceWorkerRegistration & { backgroundFetch: BgFetchManager };
// #endregion

let reg: BgReg | null = null;
let workerOk = false;

// The worker must answer a ping: a page on a new build can briefly sit next to the previous worker,
// which has no Background Fetch handlers, and a registration nobody handles would strand the message.
async function probe() {
  try {
    const r = await navigator.serviceWorker.ready;
    if (!("backgroundFetch" in r) || !r.active) return;
    const ch = new MessageChannel();
    const pong = new Promise<boolean>((res) => { ch.port1.onmessage = () => res(true); setTimeout(() => res(false), 2000); });
    r.active.postMessage({ type: "ct-held-ping" }, [ch.port2]);
    if (await pong) { reg = r as BgReg; workerOk = true; }
  } catch (e) { console.error("[upload] background fetch probe failed", e); }
}
if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  void probe();
  navigator.serviceWorker.addEventListener("controllerchange", () => { workerOk = false; void probe(); });
}

const follow = (br: BgFetchRegistration, onProgress: (uploaded: number, total: number) => void) => {
  const tick = () => onProgress(br.uploaded, br.uploadTotal);
  br.addEventListener("progress", tick);
  tick();
};

export const bgHandover: Handover = {
  available: () => workerOk && !!reg,

  async hand(job: HeldJob, onProgress) {
    if (!reg) throw new Error("no background fetch");
    const first = !job.regId.includes(":");
    await offline.putHeldRow(job);
    try {
      const todo = job.files.filter((f) => f.path === undefined);
      const reqs = todo.map((f) => {
        if (!f.file) throw new Error("file missing");
        const fd = new FormData(); fd.append("file", f.file); if (job.start.resume) fd.append("id", job.start.resume);
        return new Request("/app/api/upload?u=" + encodeURIComponent(f.id), { method: "POST", body: fd });
      });
      const br = await reg.backgroundFetch.fetch(job.regId, reqs, { title: todo.length === 1 ? todo[0].name : `${todo.length} files` });
      follow(br, onProgress);
    } catch (e) {
      // First hand-over: the page keeps the message, so the row must not stay. A retry keeps its row, failed.
      if (first) await offline.deleteHeldRow(job.heldId).catch(() => {});
      else await offline.putHeldRow({ ...job, status: "failed", reason: e instanceof Error ? e.message : "hand-over failed" }).catch(() => {});
      throw e;
    }
  },

  async attach(regId, onProgress) {
    const r = reg ?? (await navigator.serviceWorker.ready as BgReg);
    const br = await r.backgroundFetch?.get(regId);
    if (!br) throw new Error("registration gone");
    follow(br, onProgress);
  },

  async discard(heldId, regId) {
    await offline.deleteHeldRow(heldId); // first: the worker sends nothing for a missing row
    const r = reg ?? (await navigator.serviceWorker.ready as BgReg);
    const br = await r.backgroundFetch?.get(regId);
    if (br) await br.abort();
  },
};
