// Dashboard cards (cards.ts): slot grid, store persistence, caps, expiry, question sync, and
// end-to-end tool + route tests in a child process with its own HOME.
import { test, expect, mock } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import {
  addCardQuestion,
  compareSlots,
  DEFAULT_MINUTES,
  dismissCard,
  findFreeSlot,
  fitsAt,
  GRID_WIDTH,
  listCards,
  MAX_MINUTES,
  pinCard,
  rectsOverlap,
  removeCardQuestion,
  removeChatCardQuestions,
  resetCardsCache,
  SIZE_DIMS,
  syncCardQuestions,
  unpinCard,
  type CardEntry,
  type CardSize,
  type PlacedRect,
} from "./cards";
import { needsApproval } from "./plugins";

if (!process.env.CT_CARDS_CHILD) {
  const tmp = tmpTracker();
  const makeFile = () => join(tmp.dir("ct-cards-"), "claude-app-cards.json");

  const assertNoOverlaps = (cards: readonly PlacedRect[]) => {
    for (let i = 0; i < cards.length; i++) {
      const a = cards[i], da = SIZE_DIMS[a.size];
      expect(a.slot.x).toBeGreaterThanOrEqual(0);
      expect(a.slot.y).toBeGreaterThanOrEqual(0);
      expect(a.slot.x + da.w).toBeLessThanOrEqual(GRID_WIDTH);
      for (let j = i + 1; j < cards.length; j++) {
        expect(rectsOverlap(a, cards[j])).toBe(false);
      }
    }
  };

  // #region pure slot placement and stability
  test("slot first-fit scans rows top-to-bottom, left-to-right across all sizes", () => {
    const f = makeFile();
    const t = 1_000_000;
    const a = pinCard(f, "c1", { kind: "status", title: "A" }, t);
    const b = pinCard(f, "c1", { kind: "status", title: "B", size: "2x1" }, t);
    const c = pinCard(f, "c1", { kind: "status", title: "C", size: "3x1" }, t);
    const d = pinCard(f, "c2", { kind: "status", title: "D", size: "3x2" }, t);
    const e = pinCard(f, "c2", { kind: "number", title: "E", size: "1x1", value: 42 }, t);
    if ("error" in a || "error" in b || "error" in c || "error" in d || "error" in e) throw new Error("unexpected error");
    expect(a.card.slot).toEqual({ x: 0, y: 0 });
    expect(b.card.slot).toEqual({ x: 1, y: 0 });
    expect(c.card.slot).toEqual({ x: 0, y: 1 });
    expect(d.card.slot).toEqual({ x: 0, y: 2 });
    expect(e.card.slot).toEqual({ x: 0, y: 4 });
    assertNoOverlaps(listCards(f, [], t).cards);
  });

  test("2x1 skips a row with only two non-contiguous 1x1 holes and 3x2 skips a 1-row hole", () => {
    expect(findFreeSlot("2x1", [
      { slot: { x: 0, y: 0 }, size: "1x1" },
      { slot: { x: 2, y: 0 }, size: "1x1" },
    ])).toEqual({ x: 0, y: 1 });

    // Row 0 is empty, row 1 is occupied -> 3x2 cannot fit at y=0 (would overlap y=1), lands at y=2
    const occupied: PlacedRect[] = [{ slot: { x: 0, y: 1 }, size: "3x1" }];
    expect(findFreeSlot("3x2", occupied)).toEqual({ x: 0, y: 2 });
    expect(findFreeSlot("3x1", occupied)).toEqual({ x: 0, y: 0 });
    expect(fitsAt({ x: 2, y: 0 }, "2x1", [])).toBe(false);
  });

  test("slots never move when earlier cards leave, and later cards fill freed holes", () => {
    const f = makeFile();
    const t = 1_000_000;
    const r1 = pinCard(f, "c1", { kind: "status", title: "1" }, t);
    const r2 = pinCard(f, "c1", { kind: "status", title: "2" }, t);
    const r3 = pinCard(f, "c1", { kind: "status", title: "3" }, t);
    const r4 = pinCard(f, "c2", { kind: "status", title: "4" }, t);
    if ("error" in r1 || "error" in r2 || "error" in r3 || "error" in r4) throw new Error("unexpected");
    expect([r1.card.slot, r2.card.slot, r3.card.slot, r4.card.slot]).toEqual([
      { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 0, y: 1 },
    ]);

    // Remove (0,0) and (2,0) -> (1,0) and (0,1) must NOT move
    expect("ok" in unpinCard(f, "c1", r1.card.id, t)).toBe(true);
    expect("ok" in dismissCard(f, r3.card.id, t)).toBe(true);
    const afterRemove = listCards(f, [], t).cards;
    expect(afterRemove.map((c) => [c.id, c.slot])).toEqual([
      [r2.card.id, { x: 1, y: 0 }],
      [r4.card.id, { x: 0, y: 1 }],
    ]);

    // New 1x1 cards fill (0,0) then (2,0), sorted by y then x
    const r5 = pinCard(f, "c2", { kind: "text", title: "5" }, t);
    const r6 = pinCard(f, "c2", { kind: "text", title: "6" }, t);
    if ("error" in r5 || "error" in r6) throw new Error("unexpected");
    expect(r5.card.slot).toEqual({ x: 0, y: 0 });
    expect(r6.card.slot).toEqual({ x: 2, y: 0 });
    expect(listCards(f, [], t).cards.map((c) => [c.title, c.slot])).toEqual([
      ["5", { x: 0, y: 0 }],
      ["2", { x: 1, y: 0 }],
      ["6", { x: 2, y: 0 }],
      ["4", { x: 0, y: 1 }],
    ]);
  });

  test("update keeps slot even with earlier holes; resize keeps slot if it fits else re-places without moving others", () => {
    const f = makeFile();
    const t = 1_000_000;
    const r0 = pinCard(f, "c1", { kind: "status", title: "0", size: "1x1" }, t);
    const r1 = pinCard(f, "c1", { kind: "status", title: "1", size: "1x1" }, t);
    const r2 = pinCard(f, "c2", { kind: "status", title: "2", size: "1x1" }, t);
    const r3 = pinCard(f, "c2", { kind: "progress", title: "3", size: "2x1", value: 10, max: 100 }, t);
    if ("error" in r0 || "error" in r1 || "error" in r2 || "error" in r3) throw new Error("unexpected");
    expect(r3.card.slot).toEqual({ x: 0, y: 1 });

    // Remove (0,0) and (2,0); update r3 without size -> stays 2x1 at (0,1) despite hole at (0,0)
    unpinCard(f, "c1", r0.card.id, t);
    unpinCard(f, "c2", r2.card.id, t);
    const u3 = pinCard(f, "c2", { id: r3.card.id, kind: "progress", title: "3 updated", value: 50, max: 100 }, t + 1000);
    if ("error" in u3) throw new Error(u3.error);
    expect(u3.card.size).toBe("2x1");
    expect(u3.card.slot).toEqual({ x: 0, y: 1 });

    // Grow r1 at (1,0) from 1x1 -> 2x1: (2,0) is free so it keeps (1,0)
    const u1 = pinCard(f, "c1", { id: r1.card.id, kind: "status", title: "1 wider", size: "2x1" }, t + 2000);
    if ("error" in u1) throw new Error(u1.error);
    expect(u1.card.slot).toEqual({ x: 1, y: 0 });

    // Grow r1 from 2x1 at (1,0) -> 3x1: cannot fit at x=1 (1+3 > 3), re-places to first-fit (0,2); r3 stays at (0,1)
    const u1b = pinCard(f, "c1", { id: r1.card.id, kind: "status", title: "1 full", size: "3x1" }, t + 3000);
    if ("error" in u1b) throw new Error(u1b.error);
    expect(u1b.card.slot).toEqual({ x: 0, y: 0 }); // row 0 is completely empty once r1 is excluded!

    // Place a blocker at (2,1) and grow r3 (0,1, 2x1) -> 3x1: overlaps blocker -> re-places to (0,2); blocker stays at (2,1)
    const blocker = pinCard(f, "c3", { kind: "number", title: "B", size: "1x1", value: 7 }, t + 3500);
    if ("error" in blocker) throw new Error(blocker.error);
    expect(blocker.card.slot).toEqual({ x: 2, y: 1 });

    const u3b = pinCard(f, "c2", { id: r3.card.id, kind: "progress", title: "3 full", size: "3x1", value: 80, max: 100 }, t + 4000);
    if ("error" in u3b) throw new Error(u3b.error);
    expect(u3b.card.slot).toEqual({ x: 0, y: 2 });

    // Shrink r1 (0,0, 3x1) -> 1x1: keeps (0,0) and frees (1,0) and (2,0)
    const u1c = pinCard(f, "c1", { id: r1.card.id, kind: "status", title: "1 small", size: "1x1" }, t + 5000);
    if ("error" in u1c) throw new Error(u1c.error);
    expect(u1c.card.slot).toEqual({ x: 0, y: 0 });
    const filler = pinCard(f, "c3", { kind: "status", title: "Fill", size: "2x1" }, t + 5500);
    if ("error" in filler) throw new Error(filler.error);
    expect(filler.card.slot).toEqual({ x: 1, y: 0 });
    assertNoOverlaps(listCards(f, [], t + 6000).cards);
  });

  test("200-step randomized create/update/resize/remove/expire/question sequence never overlaps and never moves untouched cards", () => {
    const f = makeFile();
    let seed = 0x51a7beef;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];
    const chats = ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"];
    const sizes: CardSize[] = ["1x1", "2x1", "3x1", "3x2"];
    const kinds = ["progress", "status", "number", "text"] as const;
    let now = 10_000_000;
    let askSeq = 0;
    const liveAsks: { askId: string; chat: string; title: string; options: string[] }[] = [];

    for (let step = 0; step < 200; step++) {
      now += 60_000;
      const before = listCards(f, liveAsks, now).cards;
      const beforeSlots = new Map(before.map((c) => [c.id, { slot: c.slot, size: c.size }]));
      let resizedId: string | null = null;
      const op = rand();

      if (op < 0.38) {
        // Create
        const chat = pick(chats);
        const size = pick(sizes);
        const mins = Math.floor(rand() * 20) + 1;
        pinCard(f, chat, { kind: pick(kinds), title: `Card ${step}`, size, minutes: mins }, now);
      } else if (op < 0.58) {
        // Update same size
        const pinned = before.filter((c) => c.kind !== "question");
        if (pinned.length) {
          const target = pick(pinned);
          const r = pinCard(f, target.chat, { id: target.id, kind: target.kind, title: `Upd ${step}` }, now);
          expect("card" in r).toBe(true);
        }
      } else if (op < 0.72) {
        // Update with resize
        const pinned = before.filter((c) => c.kind !== "question");
        if (pinned.length) {
          const target = pick(pinned);
          resizedId = target.id;
          const r = pinCard(f, target.chat, { id: target.id, kind: target.kind, title: `Resize ${step}`, size: pick(sizes) }, now);
          expect("card" in r).toBe(true);
        }
      } else if (op < 0.84) {
        // Unpin or dismiss
        const pinned = before.filter((c) => c.kind !== "question");
        if (pinned.length) {
          const target = pick(pinned);
          if (rand() < 0.5) unpinCard(f, target.chat, target.id, now);
          else dismissCard(f, target.id, now);
        }
      } else if (op < 0.93) {
        // Add a live question
        const q = { askId: `ask-${askSeq++}`, chat: pick(chats), title: `Q ${step}?`, options: ["Yes", "No"] };
        liveAsks.push(q);
        addCardQuestion(f, q, now);
      } else {
        // Answer/remove a live question
        if (liveAsks.length) {
          const idx = Math.floor(rand() * liveAsks.length);
          const [gone] = liveAsks.splice(idx, 1);
          removeCardQuestion(f, gone.askId);
        }
      }

      const after = listCards(f, liveAsks, now).cards;
      assertNoOverlaps(after);

      // Strictly sorted by (y, x)
      for (let i = 1; i < after.length; i++) {
        expect(compareSlots(after[i - 1], after[i])).toBeLessThan(0);
      }

      // Per-chat cap <= 3 pinned
      const counts = new Map<string, number>();
      for (const c of after) if (c.kind !== "question") counts.set(c.chat, (counts.get(c.chat) ?? 0) + 1);
      for (const n of counts.values()) expect(n).toBeLessThanOrEqual(3);

      // No existing card (except a card whose size changed) ever moved
      for (const c of after) {
        const prev = beforeSlots.get(c.id);
        if (!prev) continue;
        if (c.id !== resizedId || c.size === prev.size) {
          expect(c.slot).toEqual(prev.slot);
        }
      }
    }
  });
  // #endregion

  // #region caps, ownership, validation, expiry, persistence, questions
  test("cap of 3 per chat refuses 4th with current card ids; ownership and question-kind are enforced", () => {
    const f = makeFile();
    const t = 2_000_000;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = pinCard(f, "chat-a", { kind: "status", title: `S${i}` }, t);
      if ("error" in r) throw new Error(r.error);
      ids.push(r.card.id);
    }
    const fourth = pinCard(f, "chat-a", { kind: "status", title: "S4" }, t);
    expect("error" in fourth).toBe(true);
    if ("error" in fourth) {
      expect(fourth.error).toBe(`Card limit: 3 per chat (${ids.join(", ")})`);
    }

    // Updating one of the 3 still succeeds
    const upd = pinCard(f, "chat-a", { id: ids[1], kind: "status", title: "S1b", tone: "ok" }, t + 1000);
    expect("card" in upd).toBe(true);

    // Chat B has its own quota and cannot touch Chat A's cards
    expect(pinCard(f, "chat-b", { id: ids[0], kind: "status", title: "Steal" }, t)).toEqual({ error: "Card belongs to another chat" });
    expect(unpinCard(f, "chat-b", ids[0], t)).toEqual({ error: "Card belongs to another chat" });
    expect("card" in pinCard(f, "chat-b", { kind: "number", title: "B1", value: 1 }, t)).toBe(true);

    // Question kind cannot be pinned via pin_card
    expect(pinCard(f, "chat-b", { kind: "question", title: "Nope?" }, t)).toEqual({ error: "Questions cannot be pinned" });
  });

  test("expiry defaults to 720 min, caps at 10080 min, prunes from disk, and survives restart before expiry", () => {
    const f = makeFile();
    const t = 5_000_000;
    const def = pinCard(f, "c1", { kind: "text", title: "Default TTL" }, t);
    const short = pinCard(f, "c1", { kind: "text", title: "Short TTL", minutes: 5 }, t);
    const capped = pinCard(f, "c1", { kind: "text", title: "Capped TTL", minutes: 99_999 }, t);
    if ("error" in def || "error" in short || "error" in capped) throw new Error("unexpected");

    expect(def.card.until).toBe(t + DEFAULT_MINUTES * 60_000);
    expect(short.card.until).toBe(t + 5 * 60_000);
    expect(capped.card.until).toBe(t + MAX_MINUTES * 60_000);
    expect(existsSync(f + ".tmp")).toBe(false);

    // Simulate backend restart: clear in-memory cache and read back from disk
    const vBefore = capped.v;
    resetCardsCache(f);
    const afterRestart = listCards(f, [], t + 1000);
    expect(afterRestart.v).toBe(vBefore);
    expect(afterRestart.cards.map((c) => [c.id, c.slot])).toEqual([
      [def.card.id, { x: 0, y: 0 }],
      [short.card.id, { x: 1, y: 0 }],
      [capped.card.id, { x: 2, y: 0 }],
    ]);

    // Advance past short card's expiry: pruned from result AND file, freeing slot (1, 0)
    const afterExpiry = listCards(f, [], t + 5 * 60_000);
    expect(afterExpiry.v).toBe(vBefore + 1);
    expect(afterExpiry.cards.map((c) => c.id)).toEqual([def.card.id, capped.card.id]);
    const onDisk = JSON.parse(readFileSync(f, "utf8")) as { v: number; cards: { id: string }[] };
    expect(onDisk.v).toBe(vBefore + 1);
    expect(onDisk.cards.map((c) => c.id)).toEqual([def.card.id, capped.card.id]);

    // New card fills the freed slot (1, 0)
    const replacement = pinCard(f, "c1", { kind: "status", title: "Refill" }, t + 6 * 60_000);
    if ("error" in replacement) throw new Error(replacement.error);
    expect(replacement.card.slot).toEqual({ x: 1, y: 0 });
  });

  test("corrupt cards file is not overwritten and throws on read", () => {
    const f = makeFile();
    writeFileSync(f, "{not valid json");
    expect(() => listCards(f)).toThrow();
    expect(readFileSync(f, "utf8")).toBe("{not valid json");
  });

  test("question cards share the grid with pinned cards, keep their slot, cannot be dismissed, and leave cleanly", () => {
    const f = makeFile();
    const t = 8_000_000;
    const p1 = pinCard(f, "c1", { kind: "status", title: "P1", size: "1x1" }, t);
    if ("error" in p1) throw new Error(p1.error);
    expect(p1.card.slot).toEqual({ x: 0, y: 0 });

    const q = { askId: "c1-ask-0", chat: "c1", title: "Deploy now?", options: ["Yes", "No"] };
    const qEntry = addCardQuestion(f, q, t + 100);
    expect(qEntry).toMatchObject({ kind: "question", size: "3x1", slot: { x: 0, y: 1 }, askId: "c1-ask-0", options: ["Yes", "No"] });

    // A 3x1 pinned card must not overlap the question at y=1 -> goes to y=2
    const p2 = pinCard(f, "c2", { kind: "text", title: "P2", size: "3x1" }, t + 200);
    if ("error" in p2) throw new Error(p2.error);
    expect(p2.card.slot).toEqual({ x: 0, y: 2 });

    // Removing P1 frees row 0, but question keeps its slot (0, 1)
    unpinCard(f, "c1", p1.card.id, t + 300);
    const snap = listCards(f, [q], t + 400);
    expect(snap.cards.find((c) => c.kind === "question")?.slot).toEqual({ x: 0, y: 1 });

    // Dismiss refuses question cards (by card id or askId)
    expect(dismissCard(f, qEntry.id, t + 400)).toEqual({ error: "Question cannot be dismissed", status: 400 });
    expect(dismissCard(f, q.askId, t + 400)).toEqual({ error: "Question cannot be dismissed", status: 400 });

    // Question leaves via sync or removeChatCardQuestions -> frees row 1, P2 stays at row 2
    removeChatCardQuestions(f, "c1");
    const afterQ = listCards(f, [], t + 500);
    expect(afterQ.cards.map((c) => [c.id, c.slot])).toEqual([[p2.card.id, { x: 0, y: 2 }]]);
    syncCardQuestions(f, [], t + 600);
    expect(listCards(f, [], t + 600).v).toBe(afterQ.v); // no spurious v bump
  });

  test("pin_card and unpin_card require no provider tool approval", () => {
    expect(needsApproval({ id: "1", name: "mcp__app-ui__pin_card", kind: "execute", input: {} }, "/work")).toBe(false);
    expect(needsApproval({ id: "2", name: "mcp__app-ui__unpin_card", kind: "execute", input: {} }, "/work")).toBe(false);
  });
  // #endregion

  // #region end-to-end tools, routes, questions and restart (child process with own HOME)
  test("tools, routes, ?v polling, dismiss, ask_user questions, and closed-chat persistence (child process)", async () => {
    const home = tmp.dir("ct-cards-home-");
    const p = Bun.spawn([process.execPath, "test", "./cards.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CT_CARDS_CHILD: "1", CT_RATION_DIR: home, CT_HOST_PLAN_DIR: join(home, "mirror") },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 60_000);
  // #endregion
} else {
  const HOME = process.env.HOME!;
  mkdirSync(join(HOME, ".claude", "projects"), { recursive: true });
  type Tool = { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };
  type Server = { instance: { _registeredTools: Record<string, Tool> } };
  const toolResults: Record<string, { text: string; isError?: boolean }> = {};
  const sdk = { ...(await import("@anthropic-ai/claude-agent-sdk")) };
  const fakeQuery = ({ prompt, options }: { prompt: AsyncIterable<{ message?: { content?: string } }>; options: { mcpServers?: Record<string, Server>; sessionId?: string } }) => {
    const sid = options.sessionId ?? crypto.randomUUID();
    const tool = (name: string) => options.mcpServers!["app-ui"].instance._registeredTools[name];
    async function* run() {
      for await (const m of prompt) {
        const text = String(m?.message?.content ?? "").split("\n")[0].trim();
        yield { type: "system", subtype: "init", session_id: sid, cwd: HOME, mcp_servers: [] };
        if (text.startsWith("ask-only")) {
          const ans = await tool("ask_user").handler({ question: text, options: [{ label: "A" }, { label: "B" }] }, {});
          toolResults[text] = { text: ans.content[0].text, isError: ans.isError };
        } else if (text.startsWith("steal:")) {
          const targetId = text.slice("steal:".length);
          const u = await tool("unpin_card").handler({ id: targetId }, {});
          const p = await tool("pin_card").handler({ id: targetId, kind: "status", title: "Hijack" }, {});
          toolResults.stealUnpin = { text: u.content[0].text, isError: u.isError };
          toolResults.stealPin = { text: p.content[0].text, isError: p.isError };
        } else {
          const p1 = await tool("pin_card").handler({ kind: "progress", title: "Build", value: 25, max: 100, unit: "%", size: "2x1", tone: "info" }, {});
          toolResults.pin1 = { text: p1.content[0].text, isError: p1.isError };
          const p1Upd = await tool("pin_card").handler({ id: p1.content[0].text, kind: "progress", title: "Build", value: 75, max: 100, unit: "%", tone: "ok" }, {});
          toolResults.pin1Upd = { text: p1Upd.content[0].text, isError: p1Upd.isError };
          const p2 = await tool("pin_card").handler({ kind: "status", title: "Tests", text: "Passing" }, {});
          toolResults.pin2 = { text: p2.content[0].text, isError: p2.isError };
          const p3 = await tool("pin_card").handler({ kind: "number", title: "Queue", value: 4, unit: "jobs" }, {});
          toolResults.pin3 = { text: p3.content[0].text, isError: p3.isError };
          const p4 = await tool("pin_card").handler({ kind: "text", title: "Over cap" }, {});
          toolResults.pin4 = { text: p4.content[0].text, isError: p4.isError };
          const unpin = await tool("unpin_card").handler({ id: p3.content[0].text }, {});
          toolResults.unpin3 = { text: unpin.content[0].text, isError: unpin.isError };
          // Ask a question that blocks until answered via /app/api/ask-answer
          const ans = await tool("ask_user").handler({ question: "Ship release?", options: [{ label: "Ship" }, { label: "Hold" }] }, {});
          toolResults.ask = { text: ans.content[0].text, isError: ans.isError };
        }
        yield { type: "assistant", session_id: sid, parent_tool_use_id: null, message: { id: "m1", content: [{ type: "text", text: "Done." }] } };
        yield { type: "result", subtype: "success", session_id: sid, usage: {}, modelUsage: {} };
      }
    }
    return Object.assign(run(), { close: () => {}, interrupt: async () => {} });
  };
  mock.module("@anthropic-ai/claude-agent-sdk", () => ({ ...sdk, query: fakeQuery }));

  const app = await import("./app-server");
  const runner = await import("./app-runner");
  const cardsMod = await import("./cards");
  const stateFile = join(HOME, "claude-app-cards.json");
  cardsMod.initCards(stateFile);
  const ctx = {
    allowed: (r: Request) => r.headers.get("remote-user") === "tester",
    cors: () => ({}),
    dataDir: join(HOME, ".claude", "projects"),
    claudeDir: join(HOME, ".claude"),
    defaultCwd: HOME,
    mcpFile: join(HOME, "claude-app-mcp.json"),
    readsFile: join(HOME, "claude-app-reads.json"),
    titlesFile: join(HOME, "claude-app-titles.json"),
    autoTitlesFile: join(HOME, "claude-app-autotitles.json"),
    favoritesFile: join(HOME, "claude-app-favorites.json"),
  } as unknown as Parameters<typeof app.appRoutes>[2];

  const route = async (path: string, body?: unknown, user = "tester") =>
    (await app.appRoutes(new Request("http://x" + path, { method: body !== undefined ? "POST" : "GET", headers: { "remote-user": user }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), path.split("?")[0], ctx))!;
  const until = async (check: () => boolean) => { for (let i = 0; !check() && i < 400; i++) await Bun.sleep(10); expect(check()).toBe(true); };

  test("pin_card, unpin_card, ask_user, GET /app/api/cards (?v), dismiss, rename, and closed chat survival", async () => {
    const c = runner.getOrCreate(null, { cwd: HOME, spawnName: "release-bot", mcpFile: ctx.mcpFile });
    c.send("start", undefined, true);
    await until(() => c.listPendingAsks().length === 1);

    // Tool behavior checks
    expect(toolResults.pin1.isError).toBeUndefined();
    expect(toolResults.pin1Upd.text).toBe(toolResults.pin1.text);
    expect(toolResults.pin4.isError).toBe(true);
    expect(toolResults.pin4.text).toContain("Card limit: 3 per chat");
    expect(toolResults.pin4.text).toContain(toolResults.pin1.text);
    expect(toolResults.unpin3).toEqual({ text: "Unpinned", isError: undefined });

    // GET /app/api/cards returns 2 pinned cards + 1 question card, sorted by slot.y then slot.x
    const r1 = await route("/app/api/cards");
    expect(r1.status).toBe(200);
    const body1 = (await r1.json()) as { cards: (CardEntry & { chatTitle: string })[]; v: number };
    expect(body1.cards).toHaveLength(3);
    expect(body1.cards.map((x) => [x.kind, x.title, x.size, x.slot])).toEqual([
      ["progress", "Build", "2x1", { x: 0, y: 0 }],
      ["status", "Tests", "1x1", { x: 2, y: 0 }],
      ["question", "Ship release?", "3x1", { x: 0, y: 1 }],
    ]);
    const qCard = body1.cards[2];
    expect(qCard.options).toEqual(["Ship", "Hold"]);
    expect(qCard.askId).toBeTruthy();
    expect(qCard.chat).toBe(c.id);
    expect(qCard.chatTitle).toBe("release-bot");

    // Another chat cannot touch c's pinned cards via MCP tools
    const other = runner.getOrCreate(null, { cwd: HOME, spawnName: "intruder", mcpFile: ctx.mcpFile });
    other.send(`steal:${toolResults.pin1.text}`, undefined, true);
    await until(() => !!toolResults.stealPin);
    expect(toolResults.stealUnpin).toEqual({ text: "Card belongs to another chat", isError: true });
    expect(toolResults.stealPin).toEqual({ text: "Card belongs to another chat", isError: true });
    other.close();

    // ?v=<current> returns { v } only with 200
    const unchanged = await route(`/app/api/cards?v=${body1.v}`);
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toEqual({ v: body1.v });

    // Dismissing a question is refused
    const badDismiss = await route("/app/api/cards/dismiss", { id: qCard.id });
    expect(badDismiss.status).toBe(400);

    // Answering the question via existing /app/api/ask-answer removes the question card
    const ansRes = await route("/app/api/ask-answer", { id: c.id, askId: qCard.askId, answer: "Ship", human: true });
    expect(ansRes.status).toBe(200);
    expect(await ansRes.json()).toEqual({ ok: true });
    await until(() => !c.statusInfo().busy);
    expect(toolResults.ask.text).toBe("Ship");

    const r2 = await route(`/app/api/cards?v=${body1.v}`);
    const body2 = (await r2.json()) as { cards: (CardEntry & { chatTitle: string })[]; v: number };
    expect(body2.v).toBeGreaterThan(body1.v);
    expect(body2.cards.map((x) => x.kind)).toEqual(["progress", "status"]);

    // Renaming the chat updates chatTitle at list time and bumps v
    expect((await route("/app/api/title", { id: c.id, title: "Release Pipeline" })).status).toBe(200);
    const r3 = await route(`/app/api/cards?v=${body2.v}`);
    const body3 = (await r3.json()) as { cards: (CardEntry & { chatTitle: string })[]; v: number };
    expect(body3.cards.every((x) => x.chatTitle === "Release Pipeline")).toBe(true);

    // Close the chat and simulate backend restart: pinned cards survive with their slots and chatTitle
    c.close();
    cardsMod.resetCardsCache(stateFile);
    const r4 = await route("/app/api/cards");
    const body4 = (await r4.json()) as { cards: (CardEntry & { chatTitle: string })[]; v: number };
    expect(body4.cards).toHaveLength(2);
    expect(body4.cards[0].chatTitle).toBe("Release Pipeline");

    // User dismisses one pinned card
    const disRes = await route("/app/api/cards/dismiss", { id: toolResults.pin2.text });
    expect(disRes.status).toBe(200);
    const body5 = (await (await route("/app/api/cards")).json()) as { cards: CardEntry[]; v: number };
    expect(body5.cards.map((x) => x.id)).toEqual([toolResults.pin1.text]);

    // Question card leaves on interrupt and on chat close
    const cInt = runner.getOrCreate(null, { cwd: HOME, spawnName: "interrupted-chat", mcpFile: ctx.mcpFile });
    cInt.send("ask-only interrupt?", undefined, true);
    await until(() => cInt.listPendingAsks().length === 1);
    const withInt = (await (await route("/app/api/cards")).json()) as { cards: CardEntry[]; v: number };
    expect(withInt.cards.some((x) => x.kind === "question" && x.title === "ask-only interrupt?")).toBe(true);
    await cInt.interrupt();
    await until(() => cInt.listPendingAsks().length === 0);
    const afterInt = (await (await route(`/app/api/cards?v=${withInt.v}`)).json()) as { cards: CardEntry[]; v: number };
    expect(afterInt.cards.some((x) => x.kind === "question")).toBe(false);
    cInt.close();

    const cClose = runner.getOrCreate(null, { cwd: HOME, spawnName: "closing-chat", mcpFile: ctx.mcpFile });
    cClose.send("ask-only close?", undefined, true);
    await until(() => cClose.listPendingAsks().length === 1);
    const withClose = (await (await route("/app/api/cards")).json()) as { cards: CardEntry[]; v: number };
    expect(withClose.cards.some((x) => x.kind === "question" && x.title === "ask-only close?")).toBe(true);
    cClose.close();
    const afterClose = (await (await route(`/app/api/cards?v=${withClose.v}`)).json()) as { cards: CardEntry[]; v: number };
    expect(afterClose.cards.some((x) => x.kind === "question")).toBe(false);
  });

  test("cards routes enforce owner auth", async () => {
    expect((await route("/app/api/cards", undefined, "stranger")).status).toBe(403);
    expect((await route("/app/api/cards/dismiss", { id: "x" }, "stranger")).status).toBe(403);
  });
}
