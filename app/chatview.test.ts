// Parity: one list of chat-view features, each checked in both containers (the page and the panel over the
// map). A feature added to the chat view goes in this list; one that only one container has fails here.
import { test, expect, describe } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { subViewProps } from "./subchat";
import { ChatView, EmptyThread, LoadStatus, SLOW_MS, loadText, threadKey, type ChatBox, type ChatViewProps, type KeyPress, type KeyWhere, type ScrollAct } from "./chatview";

const main = await Bun.file(new URL("./main.tsx", import.meta.url)).text();
const between = (from: string, to: string) => main.slice(main.indexOf(from), main.indexOf(to, main.indexOf(from)));
const thread = between("  const thread = (", "  const composer = (");
const composer = between("  const composer = (", "  const titleNow");
const BOXES: ChatBox[] = ["full", "panel"];

const noop = () => {};
const props = (box: ChatBox): ChatViewProps => ({
  box,
  head: { title: "Long chat", renaming: null, onRename: noop, browser: { open: false, toggle: noop }, terminal: { open: false, toggle: noop }, model: "Opus", onMenu: noop, onFull: noop, onClose: noop },
  bars: React.createElement("div", { className: "ration-bars" }),
  status: React.createElement("div", { className: "net-banner" }, "Offline"),
  thread: React.createElement("div", { className: "scroll" }),
  composer: React.createElement("div", { className: "composer-wrap" }),
  keys: { covered: false, list: { current: null }, box: { current: null }, trail: { up: noop, down: noop }, toTop: noop, toLatest: noop },
});
const draw = (box: ChatBox, change?: (p: ChatViewProps) => ChatViewProps) => renderToStaticMarkup(React.createElement(ChatView, (change ?? ((p) => p))(props(box))));

// #region what the view draws
const DRAWN: [string, string][] = [
  ["title", "Long chat"],
  ["rename", 'aria-label="Rename"'],
  ["browser button", 'aria-label="Browser"'],
  ["terminal button", 'aria-label="Terminal"'],
  ["plan and ration bars", 'class="ration-bars"'],
  ["connection line", 'class="net-banner"'],
  ["message list", 'class="scroll"'],
  ["composer", 'class="composer-wrap"'],
];
// what each container alone has: its way out
const OWN: Record<ChatBox, string[]> = { full: ['aria-label="Menu"'], panel: ['aria-label="Full view"', 'aria-label="Close"', "Opus"] };

describe.each(BOXES)("%s view draws", (box) => {
  test.each(DRAWN)("%s", (_name, mark) => expect(draw(box)).toContain(mark));
  test("its own way out, and not the other's", () => {
    for (const mark of OWN[box]) expect(draw(box)).toContain(mark);
    for (const mark of OWN[box === "full" ? "panel" : "full"]) expect(draw(box)).not.toContain(mark);
  });
  test("the rename box in place of the title", () => {
    const html = draw(box, (p) => ({ ...p, head: { ...p.head, renaming: { draft: "New name", onDraft: noop, onSave: noop, onCancel: noop } } }));
    expect(html).toContain('value="New name"');
    expect(html).not.toContain("Long chat");
  });
});
// #endregion

// #region scroll keys
const at = (box: ChatBox, w: Partial<KeyWhere> = {}): KeyWhere => ({ box, covered: false, dialog: false, field: "none", text: false, inside: false, nowhere: true, pointer: false, inList: false, ...w });
const inList: Partial<KeyWhere> = { nowhere: false, inside: true, inList: true };
const emptyBox: Partial<KeyWhere> = { nowhere: false, inside: true, field: "box" };
const fullBox: Partial<KeyWhere> = { ...emptyBox, text: true };
const KEYS: [string, KeyPress, Partial<KeyWhere>, ScrollAct | null][] = [
  ["Home, nothing focused", { key: "Home" }, {}, "top"],
  ["End, nothing focused", { key: "End" }, {}, "latest"],
  ["Home in the message list", { key: "Home" }, inList, "top"],
  ["End in the message list", { key: "End" }, inList, "latest"],
  ["Home in the empty box", { key: "Home" }, emptyBox, "top"],
  ["End in the empty box", { key: "End" }, emptyBox, "latest"],
  ["PageUp in the empty box", { key: "PageUp" }, emptyBox, "pageUp"],
  ["PageDown in a box with text", { key: "PageDown" }, fullBox, "pageDown"],
  ["Home in a box with text: the caret's", { key: "Home" }, fullBox, null],
  ["End in a box with text: the caret's", { key: "End" }, fullBox, null],
  ["Ctrl+Home in a box with text", { key: "Home", ctrlKey: true }, fullBox, "top"],
  ["Ctrl+End in a box with text", { key: "End", ctrlKey: true }, fullBox, "latest"],
  ["Home in another field", { key: "Home" }, { nowhere: false, inside: true, field: "other" }, null],
  ["Shift+End: a selection", { key: "End", shiftKey: true }, inList, null],
  ["Ctrl+PageUp: the browser's tabs", { key: "PageUp", ctrlKey: true }, inList, null],
  ["Alt+Home: the browser's", { key: "Home", altKey: true }, inList, null],
  ["Home under a dialog", { key: "Home" }, { dialog: true }, null],
  ["Space in the list stops or resumes following", { key: " " }, inList, "down"],
  ["Shift+Space reads back", { key: " ", shiftKey: true }, inList, "up"],
  ["ArrowUp in the list", { key: "ArrowUp" }, inList, "up"],
  ["ArrowUp in the box: the caret's", { key: "ArrowUp" }, emptyBox, null],
  ["a letter", { key: "h" }, {}, null],
];

describe.each(BOXES)("%s view keys", (box) => {
  test.each(KEYS)("%s", (_name, key, where, act) => expect(threadKey(key, at(box, where))).toBe(act));
});

test("in the panel, keys pressed on the map or the sidebar stay there unless the pointer is in the panel", () => {
  for (const key of ["Home", "End", "PageUp", "PageDown", "ArrowUp"]) {
    expect(threadKey({ key }, at("panel", { nowhere: false }))).toBe(null);
  }
  expect(threadKey({ key: "Home" }, at("panel", { nowhere: false, pointer: true }))).toBe("top");
  expect(threadKey({ key: "Home" }, at("full", { nowhere: false }))).toBe("top"); // the page view: whatever has focus
  expect(threadKey({ key: "Home" }, at("full", { covered: true }))).toBe(null); // under the map
});
// #endregion

// #region wiring in the app: both containers are handed the same list, box and handlers
const WIRED: [string, string, string][] = [
  ["jump to latest", composer, 'aria-label="Jump to latest"'],
  ["subagent and tab strip, opening in this container", composer, "onOpenConversation={openHere}"],
  ["task list", composer, "<TodoChecklist"],
  ["model, effort and plan", composer, 'className="composer-foot"'],
  ["context ring and compact", composer, "<ContextRing"],
  ["usage chips", composer, "<SubscriptionChip"],
  ["stop", composer, "onClick={stop}"],
  ["queue while busy", composer, "Queue this message"],
  ["photo and file picker", composer, 'accept="image/*"'],
  ["paste a picture", composer, "onPaste={onPaste}"],
  ["drop a file", composer, "onDrop={onDrop}"],
  ["upload chips with retry", composer, "uploads.retry"],
  ["dictation", composer, "toggleDictation"],
  ["voice mode", composer, "setVoiceOpen(true)"],
  ["connections", composer, "setConnOpen(true)"],
  ["plug-in buttons", composer, "<PluginComposerButtons"],
  ["edit banner", composer, "cancelEdit"],
  ["refused pick and bypass", composer, "rationRetry"],
  ["older history on scroll up", thread, "onScroll={onThreadScroll}"],
  ["follow new text until scrolled up", thread, "{...trail.handlers}"],
  ["held messages", thread, "<HeldSends"],
  ["compaction banner", thread, "<CompactionBanner"],
  ["turn phase line", thread, "<PhaseLine"],
  ["message menu", main, "onMenu: onMsgMenu"],
  ["artifacts open", main, "onOpenArtifact={setArtifact}"],
  ["question cards", main, "onAnswer={answerAsk}"],
];
test.each(WIRED)("in both containers: %s", (_name, source, mark) => expect(source).toContain(mark));
test("one view, mounted by both containers", () => {
  expect(main.match(/<ChatView /g)).toHaveLength(1);
  expect(main).toContain('{!panelOn && chatView("full")}');
  expect(between("<MapComposer", "</MapComposer>")).toContain('{"sub" in mapPanel ? subView(mapPanel.sub) : chatView("panel")}');
  expect(main).not.toContain('addEventListener("keydown", onKey);\n    return () => document.removeEventListener("keydown", onKey);\n  }, [jumpToTop'); // the keys are the view's own
});
test("the panel stops no touch: a swipe on the sheet opens the sidebar, as on the page view", async () => {
  expect(await Bun.file(new URL("./map-composer.tsx", import.meta.url)).text()).not.toContain("onTouchStart={(e) => e.stopPropagation()}");
});
// #endregion

// #region a subagent's container: the same view, over a transcript that takes no message
const subProps = (line = "Running", jump: (() => void) | null = noop) => subViewProps({ title: "Lag hunt", model: "Sonnet", parent: { title: "Long chat", onOpen: noop }, onClose: noop,
  bars: props("panel").bars, status: props("panel").status, thread: props("panel").thread, keys: props("panel").keys, line, jump });
describe("subagent view draws", () => {
  const html = renderToStaticMarkup(React.createElement(ChatView, subProps()));
  test.each(["Lag hunt", "Sonnet", "Long chat", 'class="mc-parent"', 'aria-label="Close"', 'class="ration-bars"', 'class="net-banner"', 'class="scroll"', 'aria-label="Jump to latest"', ">Running<"])("%s", (mark) => expect(html).toContain(mark));
  test.each(["<textarea", "composer-foot", 'aria-label="Rename"', 'aria-label="Browser"', 'aria-label="Terminal"', 'aria-label="Full view"', 'aria-label="Menu"'])("no %s", (mark) => expect(html).not.toContain(mark));
  test("ended: the time, and nothing to jump to at the end", () => {
    const over = renderToStaticMarkup(React.createElement(ChatView, subProps("Ended 18:42", null)));
    expect(over).toContain(">Ended 18:42<");
    expect(over).not.toContain("Jump to latest");
  });
});
const sub = await Bun.file(new URL("./subchat.tsx", import.meta.url)).text();
const subRows = between("// #region thread rows", "// #region thread chunk"), subWiring = between("  const subView = (", "  const ui = (");
const SUB_WIRED: [string, string, string][] = [
  ["tool groups", subRows, "<ToolGroup"],
  ["thinking rows", subRows, "<ThinkingCard"],
  ["the chat's own message blocks", subRows, "<MessageBlock"],
  ["the chat's rows", subRows, "threadRows({ view, busy, convId"],
  ["message menu", subWiring, "onMenu={onSubMenu}"],
  ["read aloud mark", subWiring, "reading={reading}"],
  ["artifacts open", subWiring, "onOpenArtifact={setArtifact}"],
  ["older rows on scroll up", sub, "onScroll={onScroll}"],
  ["follow new text until scrolled up", sub, "{...trail.handlers}"],
  ["scroll keys", sub, "keys: { covered: false, list, box, trail, toTop, toLatest }"],
];
test.each(SUB_WIRED)("for a subagent: %s", (_name, source, mark) => expect(source).toContain(mark));
// #endregion

// #region history on its way
const artifacts = await Bun.file(new URL("./artifacts.tsx", import.meta.url)).text();
const line = (p: { since: number | null; failed?: string; panelChat?: boolean; rows?: boolean }) => {
  const since = p.since, failed = p.failed ?? "", rows = !!p.rows;
  return renderToStaticMarkup(React.createElement(React.Fragment, null,
    React.createElement(LoadStatus, { since, failed, rows, onRetry: noop }),
    rows ? React.createElement("div", { className: "thread" }) : React.createElement(EmptyThread, { since, failed, panelChat: p.panelChat ?? true, children: React.createElement("div", { className: "empty" }, "What can I help with?") })));
};
describe("history on its way", () => {
  test("pending: one line in the body", () => {
    const html = line({ since: Date.now() });
    expect(html).toContain(">Loading conversation<");
    expect(html).not.toContain("load-bar");
    expect(html).not.toContain("What can I help with?");
  });
  test("past 15 s the same line says so", () => {
    expect(line({ since: Date.now() - SLOW_MS })).toContain(">Loading conversation: over 15 s<");
    expect(loadText(SLOW_MS - 1)).toBe("Loading conversation");
  });
  test("the first rows clear it", () => expect(line({ since: null, rows: true })).toBe('<div class="thread"></div>'));
  test("rows read again keep the bar, and say when it takes long", () => {
    expect(line({ since: Date.now(), rows: true })).toContain('class="load-bar"');
    expect(line({ since: Date.now() - SLOW_MS, rows: true })).toContain("over 15 s");
  });
  test("failed: one line with the reason, and no welcome", () => {
    expect(line({ since: null, failed: "timeout", panelChat: false })).toBe('<div class="net-banner warn" role="alert">Load failed: timeout<button type="button" class="load-retry">Retry</button></div>');
  });
  test("loaded with nothing: said in the panel, the welcome on the page", () => {
    expect(line({ since: null })).toContain(">No messages<");
    expect(line({ since: null, panelChat: false })).toContain("What can I help with?");
  });
  test("wired: the thread, the status line, and the load marked before the cache is read", () => {
    expect(thread).toContain("<EmptyThread since={loadSince} failed={loadFailed}");
    expect(main).toContain("<LoadStatus since={loadSince} failed={loadFailed}");
    const load = between("  const loadConv = useCallback", "  loadConvRef.current = loadConv;");
    expect(load.indexOf("s.loadStart()")).toBeGreaterThan(0);
    expect(load.indexOf("s.loadStart()")).toBeLessThan(load.indexOf("offline.getConv"));
    expect(main).toContain("if (!r.ok || !d) throw new Error"); // an error answer is not an empty history
  });
  test("Retry asks again and shows the line", () => {
    expect(main).toContain("loadConv(activeId, undefined, { retry: true })");
    expect(main).toContain("const shown = !resync || !!opts?.retry;");
  });
  test("the history is read with the long limit and asked again once", () => {
    expect(main).toContain("retryTimeout(() => api.conversation(id, since)");
    expect(main).toContain("readTimed(`/app/api/conversation/");
    expect(sub).toContain("readTimed(`/app/api/spawned/transcript?");
  });
  test("a .md link: the viewer opens at the tap and has the line until the file is read", () => {
    expect(artifacts).toContain("src: a.href");
    expect(artifacts).toContain('<LoadLine since={file.since} what="file" />');
    expect(loadText(0, "file")).toBe("Loading file");
    expect(loadText(SLOW_MS, "file")).toBe("Loading file: over 15 s");
  });
  test("a subagent's transcript has the line until it is there", () => expect(sub).toContain("read.failed ? null : <LoadLine since={since} />"));
});
// #endregion

// #region the history request starts at the click
test("nothing is awaited before the history is asked for", () => {
  const load = between("  const loadConv = useCallback", "  loadConvRef.current = loadConv;");
  const asked = load.indexOf("const early = navigator.onLine ? read(asked) : null;");
  expect(asked).toBeGreaterThan(0);
  expect(load.slice(0, asked).replace(/\/\/.*$/gm, "")).not.toContain("await ");
  for (const later of ["offline.getConv", "offline.takePendingEvents", "flushCache()", "setActiveStore(s)"]) expect(load.indexOf(later)).toBeGreaterThan(asked);
});
test("the copy on disk never holds the rows back", () => {
  expect(main).toContain("await Promise.race([copy, new Promise((done) => setTimeout(done, 500))]);");
});
// #endregion

// #region what is opened wins over the pre-load
test("a load holds the pre-load back, and no chat nobody opened is read for a stream", async () => {
  expect(main).toContain("this.opened = preload.opening();");
  expect(main).not.toContain("s.connect(true); void this.seed(s)");
  expect(sub).toContain("preload.opening()");
  const load = between("  const loadConv = useCallback", "  loadConvRef.current = loadConv;");
  expect(load).not.toContain("flushCache(); // snapshot");
  expect(await Bun.file(new URL("./build.ts", import.meta.url)).text()).toContain('"process.env.PRELOAD_WORKER"');
});
// #endregion
