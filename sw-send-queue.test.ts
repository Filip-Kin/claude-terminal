// Background Sync replay of the offline send-queue in sw.js. The worker runs with stubbed globals:
// a small in-memory IndexedDB, a scripted fetch, and a captured `sync` listener.
import { test, expect } from 'bun:test';
import { join } from 'path';

const swFile = join(import.meta.dir, 'sw.js');

function fakeDB(rows: any[]) {
  const queue = new Map<number, any>(rows.map((r) => [r.qid, r]));
  const later = (fn: () => void) => setTimeout(fn, 0);
  const db = {
    objectStoreNames: { contains: (n: string) => n === 'queue' },
    close() {},
    transaction(_name: string, _mode: string) {
      const t: any = {};
      const req = (fn: () => any) => { const r: any = {}; later(() => { r.result = fn(); r.onsuccess?.(); later(() => t.oncomplete?.()); }); return r; };
      t.objectStore = () => ({
        getAll: () => req(() => [...queue.values()]),
        get: (k: number) => req(() => queue.get(k)),
        delete: (k: number) => req(() => { queue.delete(k); }),
      });
      return t;
    },
  };
  const indexedDB = { open() { const r: any = {}; later(() => { r.result = db; r.onsuccess?.(); }); return r; } };
  return { queue, indexedDB };
}

async function runSync(rows: any[], respond: (body: any) => Response | Promise<Response>, onFetch?: (queue: Map<number, any>) => void) {
  const { queue, indexedDB } = fakeDB(rows);
  const listeners: Record<string, Function> = {};
  const self = { addEventListener: (n: string, f: Function) => { listeners[n] = f; }, location: { origin: 'http://local' }, registration: {}, clients: {}, navigator: {} };
  const sent: any[] = [];
  const fetch = async (_url: string, init: any) => { const body = JSON.parse(init.body); sent.push(body); onFetch?.(queue); return respond(body); };
  new Function('self', 'indexedDB', 'fetch', 'caches', await Bun.file(swFile).text())(self, indexedDB, fetch, {});
  let done: Promise<unknown> = Promise.resolve();
  listeners.sync({ tag: 'ct-send-queue', waitUntil: (p: Promise<unknown>) => { done = p; } });
  const outcome = await done.then(() => 'resolved', () => 'rejected');
  return { outcome, sent, left: [...queue.keys()] };
}

const rows = () => [{ qid: 1, createdAt: 1, body: { text: 'a' } }, { qid: 2, createdAt: 2, body: { text: 'b' } }];

test('a delivered queue resolves the sync and empties the queue', async () => {
  const r = await runSync(rows(), () => new Response('{}', { status: 200 }));
  expect(r).toEqual({ outcome: 'resolved', sent: [{ text: 'a', human: true }, { text: 'b', human: true }], left: [] });
});

test('a network failure rejects the sync so the browser retries, and keeps the rows', async () => {
  const r = await runSync(rows(), () => { throw new TypeError('Failed to fetch'); });
  expect(r.outcome).toBe('rejected');
  expect(r.left).toEqual([1, 2]);
});

test('a server error rejects the sync and keeps the rows', async () => {
  const r = await runSync(rows(), () => new Response('', { status: 502 }));
  expect(r.outcome).toBe('rejected');
  expect(r.left).toEqual([1, 2]);
});

test('409 drops the row without retrying', async () => {
  const r = await runSync(rows(), () => new Response('', { status: 409 }));
  expect(r).toEqual({ outcome: 'resolved', sent: [{ text: 'a', human: true }, { text: 'b', human: true }], left: [] });
});

test('a row the page already sent is skipped, not posted again', async () => {
  // The page drains the same queue. Simulate it removing row 2 while the worker posts row 1.
  const r = await runSync(rows(), () => new Response('{}', { status: 200 }), (q) => q.delete(2));
  expect(r.sent).toEqual([{ text: 'a', human: true }]);
  expect(r.outcome).toBe('resolved');
});

test('after partial delivery only the unsent tail remains', async () => {
  const r = await runSync(rows(), body => new Response('', { status: body.text === 'a' ? 200 : 503 }));
  expect(r.outcome).toBe('rejected');
  expect(r.left).toEqual([2]);
});
