// Dashboard cards (cards.ts) and bin/ct-card: store, importance-3 cap, series points,
// 30-day TTL, update route, chat-map integration (objects, links, seenOnMap), and MCP tools.
import { test, expect, mock } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import {
  DEFAULT_MINUTES,
  dismissCard,
  listCards,
  MAX_MINUTES,
  pinCard,
  POINTS_MAX,
  resetCardsCache,
  unpinCard,
  updateCard,
  type Card,
  type StoredCard,
} from "./cards";
import { needsApproval } from "./plugins";

if (!process.env.CT_CARDS_CHILD) {
  const tmp = tmpTracker();
  const makeFile = () => join(tmp.dir("ct-cards-"), "claude-app-cards.json");

  // #region store, caps, importance, series, expiry, update
  test("card shape, defaults, 30-day max TTL, and ordering by importance then recency", () => {
    const f = makeFile();
    const t = 1_000_000;
    const a = pinCard(f, "c1", { project: "project:coc-bot", kind: "progress", title: "Export", value: 40, max: 100, unit: "%", eta: t + 300_000, tone: "info" }, t);
    const b = pinCard(f, "c1", { project: "coc-bot", kind: "status", title: "Monitor", importance: 3, minutes: 999_999 }, t + 100);
    const c = pinCard(f, "c1", { kind: "number", title: "Low", value: 7, importance: 1, minutes: 10 }, t + 200);
    if ("error" in a || "error" in b || "error" in c) throw new Error("unexpected");

    expect(a.card).toMatchObject({
      chat: "c1", project: "project:coc-bot", kind: "progress", title: "Export",
      value: 40, max: 100, unit: "%", eta: t + 300_000, tone: "info",
      importance: 2, at: t, until: t + DEFAULT_MINUTES * 60_000,
    });
    expect("slot" in a.card).toBe(false);
    expect("size" in a.card).toBe(false);
    expect(b.card.project).toBe("project:coc-bot");
    expect(b.card.until).toBe(t + 100 + MAX_MINUTES * 60_000); // capped at 43200 min (30 days)
    expect(c.card.project).toBe("project:home");
    expect(listCards(f, t + 500).cards.map((x) => x.id)).toEqual([b.card.id, a.card.id, c.card.id]);
  });

  test("importance 3 cap: at most one per chat on create and update; another chat gets its own", () => {
    const f = makeFile();
    const t = 2_000_000;
    const h1 = pinCard(f, "c1", { kind: "status", title: "Main", importance: 3 }, t);
    if ("error" in h1) throw new Error(h1.error);

    // Second importance-3 card on same chat is refused
    const h2 = pinCard(f, "c1", { kind: "status", title: "Second", importance: 3 }, t + 100);
    expect(h2).toEqual({ error: `Importance 3 limit: 1 per chat (${h1.card.id})` });

    // Importance 2 card succeeds, but upgrading it to 3 is refused
    const m = pinCard(f, "c1", { kind: "status", title: "Med", importance: 2 }, t + 200);
    if ("error" in m) throw new Error(m.error);
    expect(pinCard(f, "c1", { id: m.card.id, kind: "status", title: "Med", importance: 3 }, t + 300))
      .toEqual({ error: `Importance 3 limit: 1 per chat (${h1.card.id})` });

    // Updating the existing importance-3 card in place succeeds
    expect("card" in pinCard(f, "c1", { id: h1.card.id, kind: "status", title: "Main 2", importance: 3 }, t + 400)).toBe(true);

    // Downgrading h1 to 2 allows upgrading m to 3
    expect("card" in pinCard(f, "c1", { id: h1.card.id, kind: "status", title: "Main 2", importance: 2 }, t + 500)).toBe(true);
    expect("card" in pinCard(f, "c1", { id: m.card.id, kind: "status", title: "Med", importance: 3 }, t + 600)).toBe(true);

    // Another chat can have its own importance-3 card
    expect("card" in pinCard(f, "c2", { kind: "status", title: "Other", importance: 3 }, t + 700)).toBe(true);
  });

  test("kind series appends timestamped points on pin and update, keeping the last 300", () => {
    const f = makeFile();
    const t0 = 5_000_000;
    const created = pinCard(f, "c1", { kind: "series", title: "Upload", value: 12.5, unit: "MB/s", minutes: 20160 }, t0);
    if ("error" in created) throw new Error(created.error);
    expect(created.card.points).toEqual([{ t: t0, v: 12.5 }]);

    // Update text only -> points preserved, until preserved
    const textOnly = updateCard(f, { id: created.card.id, text: "steady" }, t0 + 1000);
    if ("error" in textOnly) throw new Error(textOnly.error);
    expect(textOnly.card.points).toEqual([{ t: t0, v: 12.5 }]);
    expect(textOnly.card.until).toBe(created.card.until);

    // Append 305 more points -> only the last 300 kept
    let last: StoredCard = textOnly.card;
    for (let i = 1; i <= 305; i++) {
      const r = i % 2 === 0
        ? updateCard(f, { id: created.card.id, value: i }, t0 + 1000 + i * 1000)
        : pinCard(f, "c1", { id: created.card.id, kind: "series", title: "Upload", value: i, unit: "MB/s" }, t0 + 1000 + i * 1000);
      if ("error" in r) throw new Error(r.error);
      last = r.card;
    }
    expect(last.points).toHaveLength(POINTS_MAX);
    expect(last.points![0]).toEqual({ t: t0 + 1000 + 6 * 1000, v: 6 });
    expect(last.points![POINTS_MAX - 1]).toEqual({ t: t0 + 1000 + 305 * 1000, v: 305 });
    expect(last.until).toBe(created.card.until); // 14-day TTL preserved across updates without minutes
  });

  test("cap of 3 per chat, ownership, invalid kinds, and partial updates", () => {
    const f = makeFile();
    const t = 3_000_000;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = pinCard(f, "chat-a", { kind: "status", title: `S${i}` }, t + i);
      if ("error" in r) throw new Error(r.error);
      ids.push(r.card.id);
    }
    expect(pinCard(f, "chat-a", { kind: "status", title: "S4" }, t + 10))
      .toEqual({ error: `Card limit: 3 per chat (${ids.join(", ")})` });
    expect(pinCard(f, "chat-b", { id: ids[0], kind: "status", title: "Steal" }, t + 10))
      .toEqual({ error: "Card belongs to another chat" });
    expect(unpinCard(f, "chat-b", ids[0], t + 10))
      .toEqual({ error: "Card belongs to another chat" });
    expect(pinCard(f, "chat-b", { kind: "question", title: "Nope?" }, t + 10))
      .toEqual({ error: "Invalid card kind" });
    expect(pinCard(f, "chat-b", { kind: "text", title: "Old kind" }, t + 10))
      .toEqual({ error: "Invalid card kind" });

    // updateCard partial update and null clear
    const p = pinCard(f, "chat-b", { kind: "progress", title: "Copy", value: 10, max: 100, eta: t + 60_000, tone: "info" }, t + 20);
    if ("error" in p) throw new Error(p.error);
    const u1 = updateCard(f, { id: p.card.id, value: 55, text: "55/100" }, t + 30);
    if ("error" in u1) throw new Error(u1.error);
    expect(u1.card).toMatchObject({ value: 55, max: 100, text: "55/100", eta: t + 60_000, tone: "info", at: t + 30 });
    const u2 = updateCard(f, { id: p.card.id, value: 100, eta: null, tone: "ok" }, t + 40);
    if ("error" in u2) throw new Error(u2.error);
    expect(u2.card.eta).toBeUndefined();
    expect(u2.card.tone).toBe("ok");
    expect(updateCard(f, { id: "missing", value: 1 }, t + 50)).toEqual({ error: "Card not found", status: 404 });
    expect(updateCard(f, { id: p.card.id, tone: "purple" }, t + 50)).toEqual({ error: "Invalid tone", status: 400 });
  });

  test("expiry prunes from disk, atomic write leaves no .tmp, restart preserves state, corrupt file throws", () => {
    const f = makeFile();
    const t = 8_000_000;
    const short = pinCard(f, "c1", { project: "project:alpha", kind: "status", title: "Short", minutes: 5 }, t);
    const long = pinCard(f, "c1", { project: "project:alpha", kind: "number", title: "Long", value: 99, minutes: 20_000 }, t);
    if ("error" in short || "error" in long) throw new Error("unexpected");
    expect(existsSync(f + ".tmp")).toBe(false);

    // Restart reloads state and v
    const vBefore = long.v;
    resetCardsCache(f);
    const reloaded = listCards(f, t + 1000);
    expect(reloaded.v).toBe(vBefore);
    expect(reloaded.cards.map((c) => c.id).sort()).toEqual([short.card.id, long.card.id].sort());

    // After 5 min, short is dropped and pruned from disk
    const afterExp = listCards(f, t + 5 * 60_000);
    expect(afterExp.v).toBe(vBefore + 1);
    expect(afterExp.cards.map((c) => c.id)).toEqual([long.card.id]);
    const onDisk = JSON.parse(readFileSync(f, "utf8")) as { v: number; cards: StoredCard[] };
    expect(onDisk.v).toBe(vBefore + 1);
    expect(onDisk.cards.map((c) => c.id)).toEqual([long.card.id]);

    // Dismiss removes card
    expect(dismissCard(f, long.card.id, t + 6 * 60_000)).toEqual({ ok: true, v: vBefore + 2 });
    expect(dismissCard(f, long.card.id, t + 6 * 60_000)).toEqual({ error: "Card not found", status: 404 });

    // Corrupt file is not overwritten
    const bad = makeFile();
    writeFileSync(bad, "{broken");
    expect(() => listCards(bad)).toThrow();
    expect(readFileSync(bad, "utf8")).toBe("{broken");
  });

  test("pin_card and unpin_card require no provider tool approval", () => {
    expect(needsApproval({ id: "1", name: "mcp__app-ui__pin_card", kind: "execute", input: {} }, "/work")).toBe(false);
    expect(needsApproval({ id: "2", name: "mcp__app-ui__unpin_card", kind: "execute", input: {} }, "/work")).toBe(false);
  });
  // #endregion

  // #region end-to-end: MCP tools, routes, chat-map, seenOnMap, bin/ct-card (child process)
  test("tools, routes, chat-map objects/links/seenOnMap, and bin/ct-card CLI (child process)", async () => {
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
  const PROJ = join(HOME, "my-proj");
  const PROJECTS = join(HOME, ".claude", "projects");
  const STATE = join(HOME, "circle-state");
  const MEMORY = join(HOME, "memory");
  mkdirSync(PROJ, { recursive: true });
  mkdirSync(PROJECTS, { recursive: true });
  mkdirSync(STATE, { recursive: true });
  mkdirSync(MEMORY, { recursive: true });
  writeFileSync(join(HOME, "roots.txt"), `${PROJ} ${HOME}/project-rules/coc-bot/CLAUDE.md\n`);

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
        yield { type: "system", subtype: "init", session_id: sid, cwd: PROJ, mcp_servers: [] };
        if (text.startsWith("steal:")) {
          const targetId = text.slice("steal:".length);
          const u = await tool("unpin_card").handler({ id: targetId }, {});
          const p = await tool("pin_card").handler({ id: targetId, kind: "status", title: "Hijack" }, {});
          toolResults.stealUnpin = { text: u.content[0].text, isError: u.isError };
          toolResults.stealPin = { text: p.content[0].text, isError: p.isError };
        } else {
          const p1 = await tool("pin_card").handler({ kind: "progress", title: "Video export", value: 10, max: 100, unit: "%", importance: 3, tone: "info" }, {});
          toolResults.pin1 = { text: p1.content[0].text, isError: p1.isError };
          // Second importance-3 refused
          const p1Dup = await tool("pin_card").handler({ kind: "status", title: "Another big", importance: 3 }, {});
          toolResults.pinHighDup = { text: p1Dup.content[0].text, isError: p1Dup.isError };
          // Series card with 14-day lifetime
          const p2 = await tool("pin_card").handler({ kind: "series", title: "Upload speed", value: 42.5, unit: "Mbps", minutes: 20160 }, {});
          toolResults.pin2 = { text: p2.content[0].text, isError: p2.isError };
          const p3 = await tool("pin_card").handler({ kind: "number", title: "Queue", value: 3, unit: "jobs", importance: 1 }, {});
          toolResults.pin3 = { text: p3.content[0].text, isError: p3.isError };
          // 4th card refused
          const p4 = await tool("pin_card").handler({ kind: "status", title: "Over cap" }, {});
          toolResults.pin4 = { text: p4.content[0].text, isError: p4.isError };
          const unpin = await tool("unpin_card").handler({ id: p3.content[0].text }, {});
          toolResults.unpin3 = { text: unpin.content[0].text, isError: unpin.isError };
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
  const mapPlaces = await import("./map-places");
  const stateFile = join(HOME, "claude-app-cards.json");
  const readsFile = join(HOME, "claude-app-reads.json");
  const placesFile = join(HOME, "claude-app-map-places.json");
  const ctx = {
    allowed: (r: Request) => r.headers.get("remote-user") === "tester",
    cors: () => ({}),
    dataDir: PROJECTS,
    historyHide: [],
    hideProjectDirs: [],
    claudeDir: join(HOME, ".claude"),
    defaultCwd: HOME,
    mcpFile: join(HOME, "claude-app-mcp.json"),
    readsFile,
    titlesFile: join(HOME, "claude-app-titles.json"),
    autoTitlesFile: join(HOME, "claude-app-autotitles.json"),
    favoritesFile: join(HOME, "claude-app-favorites.json"),
    circles: { roots: join(HOME, "roots.txt"), state: STATE, memory: MEMORY },
  } as unknown as Parameters<typeof app.appRoutes>[2];
  cardsMod.initCards(stateFile, (id) => app.cardProject(ctx, id));

  const route = async (path: string, body?: unknown, user = "tester") =>
    (await app.appRoutes(new Request("http://x" + path, { method: body !== undefined ? "POST" : "GET", headers: { "remote-user": user }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), path.split("?")[0], ctx))!;
  const until = async (check: () => boolean) => { for (let i = 0; !check() && i < 400; i++) await Bun.sleep(10); expect(check()).toBe(true); };

  test("pin_card, unpin_card, /app/api/cards, /update, /dismiss, chat-map, seenOnMap, and bin/ct-card", async () => {
    const c = runner.getOrCreate(null, { cwd: PROJ, spawnName: "export-bot", mcpFile: ctx.mcpFile });
    c.send("start", undefined, true);
    await until(() => !c.statusInfo().busy && !!toolResults.unpin3);

    expect(toolResults.pin1.isError).toBeUndefined();
    expect(toolResults.pinHighDup).toEqual({ text: `Importance 3 limit: 1 per chat (${toolResults.pin1.text})`, isError: true });
    expect(toolResults.pin4.isError).toBe(true);
    expect(toolResults.pin4.text).toContain("Card limit: 3 per chat");
    expect(toolResults.unpin3).toEqual({ text: "Unpinned", isError: undefined });

    // Cross-chat protection through real MCP tools
    const intruder = runner.getOrCreate(null, { cwd: HOME, spawnName: "intruder", mcpFile: ctx.mcpFile });
    intruder.send(`steal:${toolResults.pin1.text}`, undefined, true);
    await until(() => !!toolResults.stealPin);
    expect(toolResults.stealUnpin).toEqual({ text: "Card belongs to another chat", isError: true });
    expect(toolResults.stealPin).toEqual({ text: "Card belongs to another chat", isError: true });
    intruder.close();

    // GET /app/api/cards reflects project:coc-bot, importance ordering, chatTitle
    const r1 = await route("/app/api/cards");
    expect(r1.status).toBe(200);
    const body1 = (await r1.json()) as { cards: Card[]; v: number };
    expect(body1.cards).toHaveLength(2);
    expect(body1.cards[0]).toMatchObject({
      id: toolResults.pin1.text, chat: c.id, chatTitle: "export-bot",
      project: "project:coc-bot", kind: "progress", title: "Video export", value: 10, max: 100, unit: "%", importance: 3,
    });
    expect(body1.cards[1]).toMatchObject({
      id: toolResults.pin2.text, chat: c.id, project: "project:coc-bot", kind: "series", title: "Upload speed", value: 42.5, unit: "Mbps", importance: 2,
    });
    expect(body1.cards[1].points).toHaveLength(1);

    // ?v=<current> returns { v } only
    const unchanged = await route(`/app/api/cards?v=${body1.v}`);
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toEqual({ v: body1.v });

    // POST /app/api/cards/update updates progress + eta and appends series point
    const etaMs = Date.now() + 10 * 60_000;
    const upd1 = await route("/app/api/cards/update", { id: toolResults.pin1.text, value: 65, text: "Encoding", eta: etaMs, tone: "ok" });
    expect(upd1.status).toBe(200);
    const upd1Body = (await upd1.json()) as { ok: true; card: StoredCard; v: number };
    expect(upd1Body.card).toMatchObject({ value: 65, max: 100, text: "Encoding", eta: etaMs, tone: "ok" });

    // Chat-map while chat c is live: card object + member link + card->chat link
    type MapObj = { id: string; kind: string; label: string; group?: string; weight: number; load?: number; open?: { chat: string }; card?: Card };
    type MapRes = { objects: MapObj[]; links: { from: string; to: string; kind: string }[] };
    const map1 = (await app.chatMap(ctx, Date.now())) as unknown as MapRes;
    const cardObj1 = map1.objects.find((o) => o.id === `card:${toolResults.pin1.text}`);
    expect(cardObj1).toMatchObject({
      id: `card:${toolResults.pin1.text}`, kind: "card", label: "Video export",
      group: "project:coc-bot", weight: 1, load: 0.65, open: { chat: c.id },
    });
    expect(cardObj1?.card).toMatchObject({ id: toolResults.pin1.text, project: "project:coc-bot", value: 65, max: 100, eta: etaMs, importance: 3 });
    expect(map1.links).toContainEqual({ from: "project:coc-bot", to: `card:${toolResults.pin1.text}`, kind: "member" });
    expect(map1.links).toContainEqual({ from: `card:${toolResults.pin1.text}`, to: c.id, kind: "card" });
    const allIds1 = new Set(map1.objects.map((o) => o.id));
    for (const l of map1.links) { expect(allIds1.has(l.from)).toBe(true); expect(allIds1.has(l.to)).toBe(true); }

    // seenOnMap keeps the card's map-places entry alive when chatMapBody runs
    const cardPlaceKey = `project:coc-bot/card:${toolResults.pin1.text}`;
    const staleKey = "project:coc-bot/card:gone-long-ago";
    const tPlace = Date.now() - mapPlaces.GONE_MS - 10_000;
    mapPlaces.addMapPlaces(placesFile, { [cardPlaceKey]: [120, 240], [staleKey]: [10, 20] }, tPlace);
    await app.chatMapBody(ctx, false, "", () => app.chatMap(ctx, Date.now()));
    const keptPlaces = mapPlaces.readMapPlaces(placesFile);
    expect(keptPlaces.places[cardPlaceKey]).toEqual([120, 240]);
    expect(keptPlaces.places[staleKey]).toBeUndefined();

    // Rename chat -> chatTitle updates at list time and bumps v
    expect((await route("/app/api/title", { id: c.id, title: "Render Farm" })).status).toBe(200);
    const r2 = await route(`/app/api/cards?v=${upd1Body.v}`);
    const body2 = (await r2.json()) as { cards: Card[]; v: number };
    expect(body2.cards[0].chatTitle).toBe("Render Farm");

    // Close chat & simulate restart: card outlives chat, keeps its project, and has NO card->chat link on map
    c.close();
    cardsMod.resetCardsCache(stateFile);
    const mapClosed = (await app.chatMap(ctx, Date.now())) as unknown as MapRes;
    const closedCard = mapClosed.objects.find((o) => o.id === `card:${toolResults.pin1.text}`);
    expect(closedCard).toMatchObject({ group: "project:coc-bot", kind: "card" });
    expect(mapClosed.objects.some((o) => o.id === "project:coc-bot" && o.kind === "project")).toBe(true);
    expect(mapClosed.links.some((l) => l.from === `card:${toolResults.pin1.text}` && l.kind === "card")).toBe(false);
    const allIdsClosed = new Set(mapClosed.objects.map((o) => o.id));
    for (const l of mapClosed.links) { expect(allIdsClosed.has(l.from)).toBe(true); expect(allIdsClosed.has(l.to)).toBe(true); }

    // bin/ct-card CLI updates both progress (+MINUTES eta) and series card against a real HTTP server
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => (await app.appRoutes(req, new URL(req.url).pathname, ctx)) ?? new Response("Not Found", { status: 404 }),
    });
    try {
      const cli = join(import.meta.dir, "bin", "ct-card");
      const env = { ...(process.env as Record<string, string>), CT_URL: `http://127.0.0.1:${srv.port}`, CT_OWNER: "tester" };
      const beforeCli = Date.now();
      const run1 = Bun.spawn([cli, toolResults.pin1.text, "--value", "90", "--max", "100", "--text", "Muxing", "--eta", "+5", "--tone", "info"], { env, stdout: "pipe", stderr: "pipe" });
      expect(await run1.exited).toBe(0);
      const run2 = Bun.spawn([cli, toolResults.pin2.text, "--value", "55.2"], { env, stdout: "pipe", stderr: "pipe" });
      expect(await run2.exited).toBe(0);
      const badRun = Bun.spawn([cli, "does-not-exist", "--value", "1"], { env, stdout: "pipe", stderr: "pipe" });
      expect(await badRun.exited).toBe(1);

      const afterCli = (await (await route("/app/api/cards")).json()) as { cards: Card[]; v: number };
      const c1 = afterCli.cards.find((x) => x.id === toolResults.pin1.text)!;
      expect(c1).toMatchObject({ value: 90, max: 100, text: "Muxing", tone: "info" });
      expect(c1.eta!).toBeGreaterThanOrEqual(beforeCli + 5 * 60_000 - 1000);
      expect(c1.eta!).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 1000);
      const c2 = afterCli.cards.find((x) => x.id === toolResults.pin2.text)!;
      expect(c2.value).toBe(55.2);
      expect(c2.points).toHaveLength(2);
      expect(c2.points![1].v).toBe(55.2);
    } finally {
      srv.stop(true);
    }

    // Dismiss removes card
    expect((await route("/app/api/cards/dismiss", { id: toolResults.pin2.text })).status).toBe(200);
    const finalList = (await (await route("/app/api/cards")).json()) as { cards: Card[]; v: number };
    expect(finalList.cards.map((x) => x.id)).toEqual([toolResults.pin1.text]);
  });

  test("cards routes enforce owner auth", async () => {
    expect((await route("/app/api/cards", undefined, "stranger")).status).toBe(403);
    expect((await route("/app/api/cards/update", { id: "x", value: 1 }, "stranger")).status).toBe(403);
    expect((await route("/app/api/cards/dismiss", { id: "x" }, "stranger")).status).toBe(403);
  });
}
