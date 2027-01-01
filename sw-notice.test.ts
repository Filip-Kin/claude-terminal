// sw.js: a notice push shows nothing on a device whose chat page is focused; everywhere else it shows.
import { test, expect } from "bun:test";
import { join } from "path";

const src = (await Bun.file(join(import.meta.dir, "sw.js")).text()).replaceAll("%UPLOAD_LIMIT%", "1 GB");
const CHROME = "Mozilla/5.0 Chrome/159.0.0.0 Mobile Safari/537.36";
async function push(data: object, windows: { url: string; focused: boolean; visibilityState: string }[], userAgent = CHROME) {
  const listeners: Record<string, Function> = {}, shown: { title: string; opts: { vibrate?: number[] } }[] = [];
  const self = {
    addEventListener: (n: string, f: Function) => { listeners[n] = f; }, location: { origin: "http://local" }, navigator: { userAgent },
    registration: { showNotification: async (title: string, opts: { vibrate?: number[] }) => { shown.push({ title, opts }); } },
    clients: { matchAll: async () => windows },
  };
  new Function("self", "caches", "indexedDB", src)(self, {}, {});
  let done: Promise<unknown> = Promise.resolve();
  listeners.push({ data: { json: () => data }, waitUntil: (p: Promise<unknown>) => { done = p; } });
  await done;
  return shown;
}
const app = { url: "http://local/app?c=x", focused: true, visibilityState: "visible" };
const notice = { title: "Job done", notice: "n1", tag: "notice-n1", vibrate: [200] };

test("focused chat page: the toast shows, the push does not", async () => {
  expect(await push(notice, [app])).toEqual([]);
});
test("elsewhere the push shows and vibrates", async () => {
  expect((await push(notice, []))[0].opts.vibrate).toEqual([200]);
  expect(await push(notice, [{ ...app, focused: false }])).toHaveLength(1);
  expect(await push(notice, [{ ...app, url: "http://local/terminal" }])).toHaveLength(1);
  expect(await push({ title: "Script", body: "x" }, [app])).toHaveLength(1); // not a notice
  expect(await push(notice, [app], "Mozilla/5.0 (iPhone) Version/18 Safari/605")).toHaveLength(1);
});
