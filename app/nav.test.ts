import { test, expect } from "bun:test";
import { createNav } from "./nav";

// a browser's history, as far as it matters here
function browser() {
  const list: { state: unknown; url: string }[] = [{ state: null, url: "/app" }];
  let i = 0;
  return {
    get state() { return list[i].state; },
    pushState(state: unknown, _: string, url?: string | URL | null) { list.splice(i + 1); list.push({ state, url: String(url) }); i++; },
    replaceState(state: unknown, _: string, url?: string | URL | null) { list[i] = { state, url: String(url ?? list[i].url) }; },
    back() { i = Math.max(0, i - 1); }, forward() { i = Math.min(list.length - 1, i + 1); },
    get url() { return list[i].url; }, get length() { return list.length; },
  };
}
const view = { x: 10, y: 20, k: 0.5 };

test("a chat opened from the map: Back is the map as it was, Forward the chat again", () => {
  const h = browser(), nav = createNav(h);
  nav.start(null, "/app");
  nav.open("abc", view);
  expect([h.url, nav.current()]).toEqual(["/app?c=abc", { chat: "abc" }]);
  h.back();
  expect([h.url, nav.current()]).toEqual(["/app", { chat: null, view }]);
  h.forward();
  expect(nav.current()).toEqual({ chat: "abc" });
});

test("nothing is pushed for what is already shown, and an id that changes is no move", () => {
  const h = browser(), nav = createNav(h);
  nav.start("abc", "/app?c=abc");
  nav.open("abc");
  expect(h.length).toBe(1);
  nav.swap("def");
  expect([h.length, h.url]).toEqual([1, "/app?c=def"]);
  nav.open(null);
  nav.swap("ghi"); // in the background, under the map
  expect([h.length, h.url, nav.current()]).toEqual([2, "/app", { chat: null }]);
  h.back();
  nav.start(null, "/app"); // a reload keeps the entry
  expect(nav.current()).toEqual({ chat: "def" });
});

test("a jump along a wire can be gone back over", () => {
  const h = browser(), nav = createNav(h), to = { x: 900, y: 0, k: 1 };
  nav.start(null, "/app");
  nav.jump(view, to);
  h.back();
  expect(nav.current()).toEqual({ chat: null, view });
  h.forward();
  expect(nav.current()).toEqual({ chat: null, view: to });
});

test("opening the chat a link names pushes nothing", () => {
  const h = browser(), nav = createNav(h);
  nav.open("abc");
  nav.start("abc", "/app?c=abc");
  expect([h.length, h.url]).toEqual([1, "/app?c=abc"]);
});
