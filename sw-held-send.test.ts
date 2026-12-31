// Held sends in sw.js: the worker finishes a message whose files uploaded by Background Fetch.
// Same harness style as sw-send-queue.test.ts: sw.js runs with stubbed globals.
import { test, expect } from 'bun:test';
import { join } from 'path';

const swFile = join(import.meta.dir, 'sw.js');

function fakeDB(held: any[], queue: any[] = []) {
  const stores: Record<string, Map<any, any>> = {
    held_sends: new Map(held.map((r) => [r.heldId, r])),
    queue: new Map(queue.map((r) => [r.qid, r])),
  };
  let auto = 100;
  const later = (fn: () => void) => setTimeout(fn, 0);
  const db = {
    objectStoreNames: { contains: (n: string) => n in stores },
    close() {},
    transaction(name: string) {
      const m = stores[name];
      const t: any = {};
      const req = (fn: () => any) => { const r: any = {}; later(() => { r.result = fn(); r.onsuccess?.(); later(() => t.oncomplete?.()); }); return r; };
      t.objectStore = () => ({
        getAll: () => req(() => [...m.values()]),
        get: (k: any) => req(() => m.get(k)),
        put: (v: any) => req(() => { m.set(v.heldId ?? v.qid, v); }),
        add: (v: any) => req(() => { const qid = ++auto; m.set(qid, { ...v, qid }); }),
        delete: (k: any) => req(() => { m.delete(k); }),
      });
      return t;
    },
  };
  const indexedDB = { open() { const r: any = {}; later(() => { r.result = db; r.onsuccess?.(); }); return r; } };
  return { stores, indexedDB };
}

const upload = (u: string, res: Response) => ({ request: { url: `http://local/app/api/upload?u=${u}` }, responseReady: Promise.resolve(res) });
const ok = (path: string) => new Response(JSON.stringify({ ok: true, path }), { status: 200 });

const row = (over: any = {}) => ({
  heldId: 'h1', convKey: 'conv1', raw: 'typed text', start: { resume: 'conv1', model: 'm' }, regId: 'h1', status: 'waiting', createdAt: 1,
  files: [{ id: 'u1', name: 'a.pdf' }, { id: 'u2', name: 'd.txt', path: '/p/d.txt' }], ...over,
});

async function run(event: string, reg: any, rows: any[], start: (body: any) => Response | Promise<Response> = () => new Response('{"id":"conv1"}', { status: 200 })) {
  const { stores, indexedDB } = fakeDB(rows);
  const listeners: Record<string, Function> = {};
  const told: any[] = []; const synced: string[] = [];
  const self = {
    addEventListener: (n: string, f: Function) => { listeners[n] = f; }, location: { origin: 'http://local' }, navigator: {},
    registration: { sync: { register: async (t: string) => { synced.push(t); } } },
    clients: { matchAll: async () => [{ postMessage: (m: any) => told.push(m) }] },
  };
  const starts: any[] = [];
  const fetch = async (url: string, init: any) => { const body = JSON.parse(init.body); starts.push({ url, body }); return start(body); };
  new Function('self', 'indexedDB', 'fetch', 'caches', (await Bun.file(swFile).text()).replaceAll('%UPLOAD_LIMIT%', '1 GB'))(self, indexedDB, fetch, {});
  let done: Promise<unknown> = Promise.resolve();
  listeners[event]({ registration: reg, waitUntil: (p: Promise<unknown>) => { done = p; } });
  const outcome = await done.then(() => 'resolved', (e) => 'rejected: ' + e);
  return { outcome, starts, told, synced, held: [...stores.held_sends.values()], queue: [...stores.queue.values()] };
}

const success = (recs: any[]) => ({ id: 'h1', matchAll: async () => recs });

test('success sends one /start with the attached paths and the typed text, then deletes the row', async () => {
  const r = await run('backgroundfetchsuccess', success([upload('u1', ok('/w/uploads/a.pdf'))]), [row()]);
  expect(r.outcome).toBe('resolved');
  expect(r.starts).toHaveLength(1);
  expect(r.starts[0].url).toBe('/app/api/start');
  expect(r.starts[0].body).toEqual({ resume: 'conv1', model: 'm', text: 'Attached files:\n/w/uploads/a.pdf\n/p/d.txt\n\ntyped text', cid: 'h1', human: true });
  expect(r.held).toEqual([]);
  expect(r.told).toEqual([{ type: 'held-sent', id: 'h1', convKey: 'conv1', convId: 'conv1', text: 'Attached files:\n/w/uploads/a.pdf\n/p/d.txt\n\ntyped text' }]);
});

test('a new chat reports the id the server gave it', async () => {
  const r = await run('backgroundfetchsuccess', success([upload('u1', ok('/x'))]), [row({ convKey: 'new-1', start: {} })], () => new Response('{"id":"real-id"}', { status: 200 }));
  expect(r.told[0]).toMatchObject({ type: 'held-sent', convKey: 'new-1', convId: 'real-id' });
});

test('a start that cannot reach the server moves the body to the send queue and drops the row', async () => {
  const r = await run('backgroundfetchsuccess', success([upload('u1', ok('/x'))]), [row()], () => { throw new TypeError('Failed to fetch'); });
  expect(r.held).toEqual([]);
  expect(r.queue).toHaveLength(1);
  expect(r.queue[0].body).toEqual({ resume: 'conv1', model: 'm', text: 'Attached files:\n/x\n/p/d.txt\n\ntyped text', cid: 'h1' });
  expect(r.synced).toEqual(['ct-send-queue']);
  expect(r.told[0]).toMatchObject({ type: 'held-queued', id: 'h1' });
});

test('a server error on start is queued too', async () => {
  const r = await run('backgroundfetchsuccess', success([upload('u1', ok('/x'))]), [row()], () => new Response('', { status: 502 }));
  expect(r.queue).toHaveLength(1);
  expect(r.held).toEqual([]);
});

test('409 drops the row without queueing', async () => {
  const r = await run('backgroundfetchsuccess', success([upload('u1', ok('/x'))]), [row()], () => new Response('{"error":"held"}', { status: 409 }));
  expect(r.held).toEqual([]);
  expect(r.queue).toEqual([]);
  expect(r.told[0]).toMatchObject({ type: 'held-dropped', id: 'h1' });
});

test('a row the page discarded is not sent', async () => {
  const r = await run('backgroundfetchsuccess', success([upload('u1', ok('/x'))]), []);
  expect(r.starts).toEqual([]);
  expect(r.told).toEqual([]);
});

test('a bad upload response marks the row failed with the server reason and sends nothing', async () => {
  const bad = new Response('{"error":"disk full"}', { status: 500 });
  const r = await run('backgroundfetchsuccess', success([upload('u1', bad)]), [row()]);
  expect(r.starts).toEqual([]);
  expect(r.held[0]).toMatchObject({ heldId: 'h1', status: 'failed', reason: 'disk full' });
  expect(r.held[0].files[0].file).toBeUndefined();
  expect(r.told).toEqual([{ type: 'held-failed', id: 'h1', convKey: 'conv1', reason: 'disk full' }]);
});

test('the fail event marks the row failed with a plain reason', async () => {
  const r = await run('backgroundfetchfail', { id: 'h1', failureReason: 'fetch-error', matchAll: async () => [] }, [row()]);
  expect(r.starts).toEqual([]);
  expect(r.held[0]).toMatchObject({ status: 'failed', reason: 'no connection' });
  expect(r.told[0]).toMatchObject({ type: 'held-failed', reason: 'no connection' });
});

test('the abort event marks the row cancelled', async () => {
  const r = await run('backgroundfetchabort', { id: 'h1', failureReason: 'aborted', matchAll: async () => [] }, [row()]);
  expect(r.held[0]).toMatchObject({ status: 'failed', reason: 'cancelled' });
});

test('a fail event for a discarded row does nothing', async () => {
  const r = await run('backgroundfetchfail', { id: 'h1', failureReason: 'fetch-error', matchAll: async () => [] }, []);
  expect(r.told).toEqual([]);
});

test('an event of an old registration is ignored after a retry replaced it', async () => {
  const r = await run('backgroundfetchsuccess', success([upload('u1', ok('/x'))]), [row({ regId: 'h1:1' })]);
  expect(r.starts).toEqual([]);
  expect(r.held).toHaveLength(1);
});

test('a 413 from the upload maps to the file-over-limit reason, with or without a body', async () => {
  const r = await run('backgroundfetchsuccess', success([upload('u1', new Response('', { status: 413 }))]), [row()]);
  expect(r.starts).toEqual([]);
  expect(r.held[0]).toMatchObject({ status: 'failed', reason: 'file over 1 GB' });
  const f = await run('backgroundfetchfail', { id: 'h1', failureReason: 'bad-status', matchAll: async () => [upload('u1', new Response('{"error":"x"}', { status: 413 }))] }, [row()]);
  expect(f.held[0]).toMatchObject({ status: 'failed', reason: 'file over 1 GB' });
});

test('a 422 marks the row incomplete, so the page uploads the file itself', async () => {
  for (const ev of ['backgroundfetchsuccess', 'backgroundfetchfail']) {
    const reg = { ...success([upload('u1', new Response(null, { status: 422 }))]), failureReason: 'bad-status' };
    const r = await run(ev, reg, [row()]);
    expect(r.starts).toEqual([]);
    expect(r.held[0]).toMatchObject({ status: 'failed', reason: 'file arrived incomplete', incomplete: true });
    expect(r.told).toEqual([{ type: 'held-failed', id: 'h1', convKey: 'conv1', reason: 'file arrived incomplete', incomplete: true }]);
  }
});
