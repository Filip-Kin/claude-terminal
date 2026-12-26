// The filter between a chat's browser tools and the shared browser (browser-cdp.ts).
import { test, expect } from "bun:test";
import { cdpFilter, Tabs } from "./browser-cdp";

function rig(tabs: Tabs, chat: string, front = true) {
  const up: Record<string, any>[] = [], down: Record<string, any>[] = [];
  const f = cdpFilter({ chat: () => chat, tabs, toBrowser: (m) => up.push(JSON.parse(m)), toTools: (m) => down.push(JSON.parse(m)), front: () => front });
  return { up: () => up.splice(0), down: () => down.splice(0), ask: (m: object) => f.fromTools(JSON.stringify(m)), say: (m: object) => f.fromBrowser(JSON.stringify(m)) };
}
const attached = (targetId: string, sessionId: string, openerId?: string) => ({ method: "Target.attachedToTarget", params: { sessionId, waitingForDebugger: true, targetInfo: { targetId, type: "page", ...(openerId ? { openerId } : {}) } } });
const open = (r: ReturnType<typeof rig>, id: number, target: string, session: string) => { r.ask({ id, method: "Target.createTarget", params: { url: "about:blank" } }); r.say(attached(target, session)); r.say({ id, result: { targetId: target } }); };

test("another chat's tab is left at once, and nothing of it gets through", () => {
  const tabs = new Tabs(), a = rig(tabs, "a");
  tabs.claim("T2", "b");
  a.say(attached("T2", "S2"));
  expect(a.down()).toEqual([]);
  expect(a.up().map((m) => [m.method, m.sessionId ?? m.params.sessionId])).toEqual([["Runtime.runIfWaitingForDebugger", "S2"], ["Target.detachFromTarget", "S2"]]);
  a.say({ method: "Network.requestWillBeSent", sessionId: "S2", params: { request: { headers: { cookie: "x" } } } });
  a.say({ method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "T2", type: "page", url: "https://private" } } });
  a.say({ method: "Target.detachedFromTarget", params: { sessionId: "S2", targetId: "T2" } });
  expect(a.down()).toEqual([]);
});

test("a tab the person opened is nobody's: no chat is told", () => {
  const a = rig(new Tabs(), "a");
  a.say(attached("P1", "S1"));
  expect(a.down()).toEqual([]);
});

test("the tab a chat opens is its own, also when the browser names it before it answers", () => {
  const tabs = new Tabs(), a = rig(tabs, "a");
  a.ask({ id: 5, method: "Target.createTarget", params: { url: "about:blank" } });
  expect(a.up()[0].params.newWindow).toBe(true); // the first one gets a window: behind another tab it is not drawn
  a.say(attached("P9", "S9"));                   // the person opens a tab in the same moment
  a.say(attached("T1", "S1"));
  expect(a.down()).toEqual([]);
  a.say({ id: 5, result: { targetId: "T1" } });
  expect(a.down().map((m) => m.params?.targetInfo.targetId ?? m.id)).toEqual(["T1", 5]);
  expect(tabs.of("T1")).toBe("a");
  a.up();
  open(a, 6, "T3", "S3");
  expect(a.up()[0].params.newWindow).toBeUndefined();
  a.down(); a.say(attached("T4", "S4", "T1"));    // a link that opens a new tab
  expect(a.down()).toHaveLength(1);
  expect(tabs.chat("a")).toEqual(["T1", "T3", "T4"]);
});

test("a chat cannot close the browser, touch another chat's tab, or list it", () => {
  const tabs = new Tabs(), a = rig(tabs, "a", false);
  tabs.claim("T1", "a"); tabs.claim("T2", "b");
  a.ask({ id: 1, method: "Browser.close" });
  a.ask({ id: 2, method: "Target.closeTarget", params: { targetId: "T2" } });
  a.ask({ id: 3, method: "Target.attachToTarget", params: { targetId: "T2", flatten: true } });
  a.ask({ id: 4, method: "Browser.setDownloadBehavior", params: { behavior: "deny" } });
  a.ask({ id: 5, method: "Page.bringToFront", sessionId: "S1" }); // the person looks at another chat's tab
  expect(a.up()).toEqual([]);
  expect(a.down().map((m) => [m.id, !!m.error])).toEqual([[1, false], [2, true], [3, true], [4, false], [5, false]]);
  a.ask({ id: 6, method: "Target.getTargets" });
  a.say({ id: 6, result: { targetInfos: [{ targetId: "T1" }, { targetId: "T2" }, { targetId: "P1" }] } });
  expect(a.down()[0].result.targetInfos).toEqual([{ targetId: "T1" }]);
  a.up();
  a.ask({ id: 7, method: "Target.closeTarget", params: { targetId: "T1" } });
  expect(a.up()).toHaveLength(1);
});

test("an edited chat keeps its tabs under its new id", () => {
  const tabs = new Tabs();
  tabs.claim("T1", "a"); tabs.rename("a", "a2");
  expect(tabs.chat("a2")).toEqual(["T1"]);
});
