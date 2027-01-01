import { describe, expect, test } from "bun:test";
import { marked } from "marked";
import { buildMatcher, followChat, linkChats, parseChatHref, setChats, type LinkedChat } from "./chat-links";

marked.setOptions({ gfm: true, breaks: true });
const chat = (id: string, title: string, name = "claude-" + id.slice(0, 8)): LinkedChat => ({ id, title, name, provider: "claude", mtime: 0 });
const A = "aaaaaaaa-1111-4222-8333-444444444444", B = "bbbbbbbb-1111-4222-8333-444444444444", C = "cccccccc-1111-4222-8333-444444444444", D = "dddddddd-1111-4222-8333-444444444444";
const WAR = "War Attack Readiness and Safety";
const matcher = buildMatcher([chat(A, WAR, "war-attack-lead"), chat(B, "Twin title here"), chat(C, "Twin title here"), chat(D, "Fix <b> & \"quotes\""), chat("eeeeeeee-1111", "Bot")]);
const render = (md: string, own: string | null = null): string => linkChats(marked.parse(md) as string, matcher, own, "https://claude.example");
const chips = (html: string): string[] => [...html.matchAll(/data-chat-link="([^"]+)"/g)].map((m) => m[1]!);

describe("link form", () => {
  test("parses", () => {
    expect(parseChatHref(`/app?c=${A}`)).toBe(A);
    expect(parseChatHref(`https://claude.example/app?c=${A}`, "https://claude.example")).toBe(A);
    for (const other of [`https://evil.example/app?c=${A}`, "/app", "/app?c=", "/app?c=../x", `/app/api?c=${A}`, "notes.md"]) expect(parseChatHref(other, "https://claude.example")).toBeNull();
  });
  test("a written link is a chip", () => {
    const html = render(`Answer in [${WAR}](/app?c=${A}).`);
    expect(chips(html)).toEqual([A]);
    expect(html).toContain(`href="/app?c=${A}"`);
    expect(chips(render(`[x](https://claude.example/app?c=${B})`))).toEqual([B]);
    expect(chips(render("[x](https://other.example/page)"))).toEqual([]);
  });
  test("a known chat opens; an unknown id says Chat not found and opens nothing", async () => {
    const real = globalThis.fetch, asked: string[] = [];
    globalThis.fetch = (async (u: string) => { asked.push(u); return Response.json({ chats: [chat(A, WAR)] }); }) as unknown as typeof fetch;
    try {
      setChats([chat(A, WAR)]);
      const opened: string[] = [], said: string[] = [];
      const h = { open: (id: string) => void opened.push(id), missing: (why: string) => void said.push(why) };
      await followChat(A, h);
      await followChat(B, h);
      expect(opened).toEqual([A]);
      expect(said).toEqual(["Chat not found"]);
      expect(asked).toEqual([`/app/api/chat-index?id=${B}`]);
    } finally { globalThis.fetch = real; }
  });
});

describe("a title written out", () => {
  test("exact single match, in quotes, bold and after chat", () => {
    for (const md of [`Answer in "${WAR}".`, `Answer in “${WAR}”.`, `Answer in **${WAR}**.`, `Ask chat ${WAR} today`, `Ask chat war-attack-lead, then wait`, `1. **Yes or no:** answer in "${WAR}".`])
      expect([md, chips(render(md))]).toEqual([md, [A]]);
    expect(render(`In "${WAR}".`)).not.toContain("&quot;");
    expect(chips(render(`See "Fix <b> & "quotes"" now`.replace("<b>", "&lt;b&gt;")))).toEqual([D]);
  });
  test("no fuzzy match: other case, part of it, bare words, a short one", () => {
    for (const md of [`"war attack readiness and safety"`, `"War Attack Readiness"`, `Answer in ${WAR}.`, `"Bot"`, `chat war-attack-leader`, `**${WAR} today**`])
      expect([md, chips(render(md))]).toEqual([md, []]);
  });
  test("two chats with one title: text", () => expect(chips(render('In "Twin title here".'))).toEqual([]));
  test("not in code, not in a link, not the chat's own", () => {
    for (const md of [`\`"${WAR}"\``, `\`\`\`\nchat ${WAR} "${WAR}"\n\`\`\``, `[see "${WAR}"](https://x.example/a)`, `<pre>"${WAR}"</pre>`]) expect([md, chips(render(md))]).toEqual([md, []]);
    expect(chips(render(`I am "${WAR}", chat war-attack-lead`, A))).toEqual([]);
    expect(chips(render(`\`code\` then "${WAR}"`))).toEqual([A]);
  });
});
