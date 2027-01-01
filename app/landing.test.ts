import { test, expect } from "bun:test";
import { opensChat } from "./landing";

const main = await Bun.file(new URL("./main.tsx", import.meta.url)).text();

test("no chat in the address is the map; a chat in it is that chat", () => {
  expect(opensChat("", true)).toBe(false);
  expect(opensChat("?home=1", true)).toBe(false); // the installed app's start address
  expect(opensChat("?c=abc", true)).toBe(true);   // a link, a notification, a reload with a chat open
  expect(opensChat("?c=abc&map=1", true)).toBe(false);
  expect(opensChat("?map=1", true)).toBe(false);
  expect(opensChat("", false)).toBe(true);        // offline: what is cached
});

test("the sidebar button always reads Map, and there is no other way switch", () => {
  const button = main.slice(main.indexOf('className={"term-link map-link"'), main.indexOf("<PluginPanelButtons"));
  expect(button).toContain("showMap()");
  expect(button).toContain('aria-current={mapOpen ? "page" : undefined}');
  expect(button).toMatch(/>\s*Map\s*<\/button>/);
  expect(button).not.toContain("Chats");
  expect(main).not.toContain("topbar-map");
  expect(main).not.toContain("ct-app-map");
});
