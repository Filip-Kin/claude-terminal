// The service worker's catch-up while the app is closed: it parks events only together with a cursor that covers all of them.
import { test, expect } from 'bun:test';
import { join } from 'path';

async function push(meta: any, pending: any, answer: any) {
  const stores: Record<string, Map<string, any>> = { conv_meta: new Map([['c1', meta]]), conv_pending: new Map(pending ? [['c1', pending]] : []) };
  const later = (fn: () => void) => setTimeout(fn, 0);
  const db = {
    objectStoreNames: { contains: (n: string) => n in stores }, close() {},
    transaction(name: string) {
      const t: any = {}; const req = (fn: () => any) => { const r: any = {}; later(() => { r.result = fn(); r.onsuccess?.(); later(() => t.oncomplete?.()); }); return r; };
      t.objectStore = () => ({ get: (k: string) => req(() => stores[name].get(k)), put: (v: any) => req(() => { stores[name].set(v.cid, v); }) });
      return t;
    },
  };
  const listeners: Record<string, Function> = {}; const urls: string[] = [];
  const self = { addEventListener: (n: string, f: Function) => { listeners[n] = f; }, location: { origin: 'http://local' }, registration: { showNotification: async () => {} }, clients: {}, navigator: {} };
  const indexedDB = { open() { const r: any = {}; later(() => { r.result = db; r.onsuccess?.(); }); return r; } };
  const fetch = async (u: string) => { urls.push(u); return new Response(JSON.stringify(answer)); };
  new Function('self', 'indexedDB', 'fetch', 'caches', await Bun.file(join(import.meta.dir, 'sw.js')).text())(self, indexedDB, fetch, {});
  let done: Promise<unknown> = Promise.resolve();
  listeners.push({ data: { json: () => ({ title: 't', status: { convs: ['c1'], waiting: 0 } }) }, waitUntil: (p: Promise<unknown>) => { done = p; } });
  await done;
  return { urls, parked: stores.conv_pending.get('c1') };
}

test('parks the tail with the new cursor', async () => {
  const r = await push({ cid: 'c1', cur: '4.ab' }, null, { delta: true, events: [{ t: 'user', text: 'q' }], cur: '5.cd' });
  expect(r.urls).toEqual(['/app/api/conversation/c1?since=4.ab&src=sw']);
  expect(r.parked).toMatchObject({ events: [{ t: 'user', text: 'q' }], cur: '5.cd' });
});

test('continues from what is already parked', async () => {
  const r = await push({ cid: 'c1', cur: '4.ab' }, { cid: 'c1', events: [{ t: 'user', text: 'q' }], cur: '5.cd' }, { delta: true, events: [{ t: 'text', text: 'a' }], cur: '6.ef' });
  expect(r.urls[0]).toContain('since=5.cd');
  expect(r.parked.events).toHaveLength(2);
});

test('a cache from before the cursor change is left for the page to load in full', async () => {
  const r = await push({ cid: 'c1', evCount: 5 }, null, {});
  expect(r.urls).toEqual([]);
  expect(r.parked).toBeUndefined();
});
