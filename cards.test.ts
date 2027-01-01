// Map widget cards (cards.ts) and bin/ct-card: store, multi-resolution series, caps,
// partial updates, ETA parsing, compact map payloads, chat-map links, and CLI tests.
import { test, expect, mock } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import {
  appendSeriesPoint,
  cardUpdateCommand,
  compactSeries,
  DEFAULT_MINUTES,
  dismissCard,
  initCards,
  listCards,
  MAP_POINTS_MAX,
  MAX_MINUTES,
  MAX_TOTAL_CARDS,
  MIN_ETA_MS,
  parseEta,
  pinCard,
  POINTS_MAX,
  readCardsForMap,
  resetCardsCache,
  toMapCard,
  unpinCard,
  updateCard,
  type CardPoint,
  type MapCard,
  type SeriesMeta,
  type StoredCard,
} from "./cards";
import { needsApproval } from "./plugins";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

if (!process.env.CT_CARDS_CHILD) {
  const tmp = tmpTracker();
  const makeFile = () => join(tmp.dir("ct-cards-"), "claude-app-cards.json");

  // #region store, caps, importance, partial updates, fixed kind
  test("card shape, UUID ids, defaults, 30-day max TTL, and importance ordering", () => {
    const f = makeFile();
    const t = Date.UTC(2027, 0, 1, 17, 0);
    const a = pinCard(f, "c1", { project: "project:coc-bot", kind: "progress", title: "Export", value: 40, max: 100, unit: "%", eta_minutes: 5, tone: "info" }, t);
    const b = pinCard(f, "c1", { project: "coc-bot", kind: "status", title: "Monitor", importance: 3, minutes: 999_999 }, t + 100);
    const c = pinCard(f, "c1", { kind: "number", title: "Low", value: 7, importance: 1, minutes: 10 }, t + 200);
    if ("error" in a || "error" in b || "error" in c) throw new Error("unexpected");

    expect(a.card.id).toMatch(UUID_RE);
    expect(a.card).toMatchObject({
      chat: "c1", project: "project:coc-bot", kind: "progress", title: "Export",
      value: 40, max: 100, unit: "%", eta: t + 300_000, tone: "info",
      importance: 2, at: t, until: t + DEFAULT_MINUTES * 60_000,
    });
    expect(b.card.project).toBe("project:coc-bot");
    expect(b.card.until).toBe(t + 100 + MAX_MINUTES * 60_000); // capped at 43200 min (30 days)
    expect(c.card.project).toBe("project:home");
    expect(listCards(f, t + 500).map((x) => x.id)).toEqual([b.card.id, a.card.id, c.card.id]);
  });

  test("partial pin_card update preserves omitted fields, null clears, and kind is fixed", () => {
    const f = makeFile();
    const t = Date.UTC(2027, 0, 1, 17, 0);
    const r = pinCard(f, "c1", { kind: "progress", title: "Export", text: "Pass 1", value: 40, max: 100, unit: "%", eta_minutes: 10, tone: "info", minutes: 20_000 }, t);
    if ("error" in r) throw new Error(r.error);

    // Partial update: only text changes; value, max, unit, eta, tone, title, until stay intact
    const u1 = pinCard(f, "c1", { id: r.card.id, text: "Pass 2" }, t + 1000);
    if ("error" in u1) throw new Error(u1.error);
    expect(u1.card).toMatchObject({
      kind: "progress", title: "Export", text: "Pass 2", value: 40, max: 100, unit: "%",
      eta: t + 600_000, tone: "info", until: r.card.until,
    });

    // null clears specific optional fields without touching others
    const u2 = pinCard(f, "c1", { id: r.card.id, text: null, eta: null, tone: null }, t + 2000);
    if ("error" in u2) throw new Error(u2.error);
    expect(u2.card.text).toBeUndefined();
    expect(u2.card.eta).toBeUndefined();
    expect(u2.card.tone).toBeUndefined();
    expect(u2.card).toMatchObject({ value: 40, max: 100, unit: "%" });

    // Changing kind on update is refused ("Kind is fixed")
    expect(pinCard(f, "c1", { id: r.card.id, kind: "status", text: "Changed" }, t + 3000)).toEqual({ error: "Kind is fixed" });

    // Series card: changing kind is refused and points are preserved
    const s = pinCard(f, "c1", { kind: "series", title: "Rate", value: 12 }, t + 4000);
    if ("error" in s) throw new Error(s.error);
    expect(pinCard(f, "c1", { id: s.card.id, kind: "number", value: 15 }, t + 5000)).toEqual({ error: "Kind is fixed" });
    expect(listCards(f, t + 5000).find((x) => x.id === s.card.id)?.points).toEqual([{ t: t + 4000, v: 12 }]);
  });

  test("importance 3 cap (1 per chat), per-chat cap (3), and global cap (40 live cards)", () => {
    const f = makeFile();
    const t = Date.UTC(2027, 0, 1, 17, 0);
    const h1 = pinCard(f, "c1", { kind: "status", title: "Main", importance: 3 }, t);
    if ("error" in h1) throw new Error(h1.error);
    expect(pinCard(f, "c1", { kind: "status", title: "Second", importance: 3 }, t + 100))
      .toEqual({ error: `Importance 3 limit: 1 per chat (${h1.card.id})` });

    const m = pinCard(f, "c1", { kind: "status", title: "Med", importance: 2 }, t + 200);
    if ("error" in m) throw new Error(m.error);
    expect(pinCard(f, "c1", { id: m.card.id, importance: 3 }, t + 300))
      .toEqual({ error: `Importance 3 limit: 1 per chat (${h1.card.id})` });
    expect("card" in pinCard(f, "c1", { id: h1.card.id, title: "Main 2" }, t + 400)).toBe(true);

    // Fill up to global cap of 40 across chats
    const fg = makeFile();
    let firstId = "";
    for (let i = 0; i < MAX_TOTAL_CARDS; i++) {
      const r = pinCard(fg, `chat-${Math.floor(i / 3)}`, { kind: "number", title: `N${i}`, value: i }, t + i);
      if ("error" in r) throw new Error(`pin ${i} failed: ${r.error}`);
      if (i === 0) firstId = r.card.id;
    }
    expect(pinCard(fg, "chat-new", { kind: "status", title: "41st" }, t + 1000)).toEqual({ error: `Card limit: ${MAX_TOTAL_CARDS}` });
    // Updating an existing card while at 40 still succeeds
    expect("card" in pinCard(fg, "chat-0", { id: firstId, value: 99 }, t + 1100)).toBe(true);
  });

  test("long monitors: minutes extension, distinct Card expired vs Card not found", () => {
    const f = makeFile();
    const t = Date.UTC(2027, 0, 1, 17, 0);
    const short = pinCard(f, "c1", { kind: "series", title: "Upload", value: 10, minutes: 5 }, t);
    const long = pinCard(f, "c1", { kind: "series", title: "Long", value: 20, minutes: 20_160 }, t);
    if ("error" in short || "error" in long) throw new Error("unexpected");

    // Default 12h does NOT overwrite explicit 14d lifetime on update
    const uLong = updateCard(f, { id: long.card.id, value: 25 }, t + 60_000);
    if ("error" in uLong) throw new Error(uLong.error);
    expect(uLong.card.until).toBe(t + 20_160 * 60_000);

    // Extending lifetime via updateCard minutes works (capped at 30d)
    const ext = updateCard(f, { id: short.card.id, value: 11, minutes: 10 }, t + 4 * 60_000);
    if ("error" in ext) throw new Error(ext.error);
    expect(ext.card.until).toBe(t + 14 * 60_000);

    // Advance past short's expiry and prune via listCards + restart
    const afterPrune = listCards(f, t + 15 * 60_000);
    expect(afterPrune.map((c) => c.id)).toEqual([long.card.id]);
    resetCardsCache(f);

    // Expired card answers 404 "Card expired"; unknown id answers 404 "Card not found"
    expect(updateCard(f, { id: short.card.id, value: 12 }, t + 16 * 60_000)).toEqual({ error: "Card expired", status: 404 });
    expect(updateCard(f, { id: "00000000-0000-4000-8000-000000000000", value: 12 }, t + 16 * 60_000)).toEqual({ error: "Card not found", status: 404 });
    expect(pinCard(f, "c1", { id: short.card.id, value: 12 }, t + 16 * 60_000)).toEqual({ error: "Card expired" });
    expect(pinCard(f, "c1", { id: "00000000-0000-4000-8000-000000000000", value: 12 }, t + 16 * 60_000)).toEqual({ error: "Card not found" });
  });
  // #endregion

  // #region multi-resolution series (14 simulated days at 1/s) and compact map payload
  test("series 1 update/s for 14 simulated days keeps <= 300 points spanning whole life with bounded file size", () => {
    const t0 = Date.UTC(2027, 0, 1, 0, 0, 0);
    const totalSec = 14 * 86_400; // 1,209,600 updates
    let points: CardPoint[] = [];
    const meta: SeriesMeta = { bucketMs: 0, counts: [] };
    let trueMin = Infinity, trueMax = -Infinity;

    for (let s = 0; s < totalSec; s++) {
      const v = 50 + 30 * Math.sin(s / 10_000) + (s === 500_000 ? 100 : 0) - (s === 900_000 ? 45 : 0);
      if (v < trueMin) trueMin = v;
      if (v > trueMax) trueMax = v;
      points = appendSeriesPoint(points, t0 + s * 1000, v, meta);
    }

    expect(points.length).toBeLessThanOrEqual(POINTS_MAX);
    expect(points.length).toBeGreaterThanOrEqual(150);
    // First point within the first hour of life
    expect(points[0].t - t0).toBeLessThan(3_600_000);
    // Last point near day 14
    const tEnd = t0 + (totalSec - 1) * 1000;
    expect(tEnd - points[points.length - 1].t).toBeLessThan(2 * 3_600_000);
    // Min/max envelopes preserved across merges
    const minLo = Math.min(...points.map((p) => p.lo ?? p.v));
    const maxHi = Math.max(...points.map((p) => p.hi ?? p.v));
    expect(minLo).toBeCloseTo(trueMin, 4);
    expect(maxHi).toBeCloseTo(trueMax, 4);

    // Bounded file size when stored on disk
    const f = makeFile();
    const created = pinCard(f, "c1", { project: "project:net", kind: "series", title: "Upload", value: 50, unit: "Mbps", minutes: 43200 }, t0);
    if ("error" in created) throw new Error(created.error);
    writeFileSync(f, JSON.stringify({ cards: [{ ...created.card, points }], expired: {} }));
    const diskBytes = statSync(f).size;
    expect(diskBytes).toBeLessThan(25_000);

    // Compact map representation: <= 120 points, 3 sig figs, seconds offsets, much smaller than raw
    const rawCard = { ...created.card, chatTitle: "Net", points };
    const mapCard = toMapCard(rawCard);
    expect("points" in mapCard).toBe(false);
    expect(mapCard.p).toBeDefined();
    expect(mapCard.p!.t.length).toBeLessThanOrEqual(MAP_POINTS_MAX);
    expect(mapCard.p!.v.length).toBe(mapCard.p!.t.length);
    expect(mapCard.p!.t[0]).toBe(0);
    expect(mapCard.p!.t0).toBe(Math.round(points[0].t));
    const rawBytes = JSON.stringify(rawCard).length;
    const wireBytes = JSON.stringify(mapCard).length;
    expect(wireBytes).toBeLessThan(rawBytes / 5);
  });

  test("compactSeries emits dt when spacing is uniform and rounds values to 3 significant digits", () => {
    const t0 = Date.UTC(2027, 0, 1, 12, 0, 0);
    const pts: CardPoint[] = [
      { t: t0, v: 12.3456 },
      { t: t0 + 60_000, v: 0.0045678 },
      { t: t0 + 120_000, v: 12345.6 },
    ];
    expect(compactSeries(pts)).toEqual({ t0, dt: 60, t: [0, 60, 120], v: [12.3, 0.00457, 12300] });
  });
  // #endregion

  // #region ETA parsing, NaN/Infinity guards, corrupt/invalid logging once
  test("parseEta accepts +MINUTES, epoch ms, epoch seconds, local HH:MM, and refuses pre-2026 or NaN", () => {
    const now = new Date(2027, 0, 1, 14, 30, 0, 0).getTime();
    expect(parseEta("+15", now)).toEqual({ eta: now + 15 * 60_000 });
    const targetMs = Date.UTC(2027, 5, 1, 12, 0, 0);
    expect(parseEta(targetMs, now)).toEqual({ eta: targetMs });
    expect(parseEta(Math.floor(targetMs / 1000), now)).toEqual({ eta: targetMs }); // seconds < 1e11
    expect(parseEta(String(Math.floor(targetMs / 1000)), now)).toEqual({ eta: targetMs });

    // Local HH:MM: later today -> today; earlier today -> tomorrow
    const laterToday = parseEta("16:45", now);
    expect("eta" in laterToday && laterToday.eta).toBe(new Date(2027, 0, 1, 16, 45, 0, 0).getTime());
    const tomorrow = parseEta("09:15", now);
    expect("eta" in tomorrow && tomorrow.eta).toBe(new Date(2027, 0, 2, 9, 15, 0, 0).getTime());

    // Before 2026 and malformed values refused
    expect("error" in parseEta(MIN_ETA_MS - 1000, now)).toBe(true);
    expect("error" in parseEta(1_700_000_000, now)).toBe(true); // 2023 in seconds
    expect("error" in parseEta("25:00", now)).toBe(true);
    expect("error" in parseEta("", now)).toBe(true);
    expect("error" in parseEta(Number.NaN, now)).toBe(true);
    expect("error" in parseEta(Number.POSITIVE_INFINITY, now)).toBe(true);

    // NaN / Infinity rejected in pinCard & updateCard
    const f = makeFile();
    expect("error" in pinCard(f, "c1", { kind: "number", title: "X", value: Number.NaN }, now)).toBe(true);
    expect("error" in pinCard(f, "c1", { kind: "progress", title: "X", max: Number.POSITIVE_INFINITY }, now)).toBe(true);
    expect("error" in pinCard(f, "c1", { kind: "status", title: "X", minutes: Number.NaN }, now)).toBe(true);
    expect("error" in pinCard(f, "c1", { kind: "status", title: "X", eta_minutes: Number.POSITIVE_INFINITY }, now)).toBe(true);
  });

  test("corrupt file logs once per mtime; invalid stored cards log once per id without dropping valid cards", () => {
    const logged: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
    try {
      const bad = makeFile();
      writeFileSync(bad, "{broken");
      expect(readCardsForMap(bad)).toEqual([]);
      expect(readCardsForMap(bad)).toEqual([]);
      expect(readCardsForMap(bad)).toEqual([]);
      expect(logged.filter((l) => l.includes("[cards] read failed:"))).toHaveLength(1);
      expect(readFileSync(bad, "utf8")).toBe("{broken");

      // Touch mtime -> logs once more
      const future = new Date(Date.now() + 5000);
      utimesSync(bad, future, future);
      expect(readCardsForMap(bad)).toEqual([]);
      expect(logged.filter((l) => l.includes("[cards] read failed:"))).toHaveLength(2);

      // Invalid stored card inside valid JSON logs once per id, valid card kept
      const mixed = makeFile();
      const now = Date.UTC(2027, 0, 1, 17, 0);
      const valid: StoredCard = {
        id: crypto.randomUUID(), chat: "c1", project: "project:home", kind: "status",
        title: "Good", importance: 2, at: now, until: now + 60_000,
      };
      writeFileSync(mixed, JSON.stringify({ cards: [valid, { id: "bad-1", chat: "c1", kind: "bogus" }], expired: {} }));
      expect(listCards(mixed, now)).toHaveLength(1);
      resetCardsCache(mixed);
      expect(listCards(mixed, now)).toHaveLength(1);
      expect(logged.filter((l) => l.includes("[cards] dropped invalid stored card bad-1"))).toHaveLength(1);
    } finally {
      console.error = origErr;
    }
  });

  test("cardUpdateCommand returns absolute checkout bin/ct-card path plus non-default URL/owner", () => {
    const f = makeFile();
    initCards(f, undefined, { bin: "/srv/ct/bin/ct-card", url: "http://127.0.0.1:7782/app/api/cards/update", owner: "guest-alex" });
    const cmd = cardUpdateCommand("abc-123");
    expect(cmd).toBe("CT_CARD_URL=http://127.0.0.1:7782/app/api/cards/update CT_OWNER=guest-alex /srv/ct/bin/ct-card abc-123 --value N");
  });

  test("pin_card and unpin_card require no provider tool approval", () => {
    expect(needsApproval({ id: "1", name: "mcp__app-ui__pin_card", kind: "execute", input: {} }, "/work")).toBe(false);
    expect(needsApproval({ id: "2", name: "mcp__app-ui__unpin_card", kind: "execute", input: {} }, "/work")).toBe(false);
  });
  // #endregion

  // #region end-to-end: MCP tools, routes, chat-map, seenOnMap, bin/ct-card (child process)
  test("tools, returned command, routes, chat-map link direction, compact payload, and ct-card validation (child process)", async () => {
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
          const p = await tool("pin_card").handler({ id: targetId, text: "Hijack" }, {});
          toolResults.stealUnpin = { text: u.content[0].text, isError: u.isError };
          toolResults.stealPin = { text: p.content[0].text, isError: p.isError };
        } else {
          const p1 = await tool("pin_card").handler({ kind: "progress", title: "Video export", value: 10, max: 100, unit: "%", importance: 3, tone: "info", eta_minutes: 15 }, {});
          toolResults.pin1 = { text: p1.content[0].text, isError: p1.isError };
          const id1 = p1.content[0].text.split("\n")[0];
          // Partial update via pin_card keeps value/max/unit
          const p1Upd = await tool("pin_card").handler({ id: id1, text: "Encoding pass 1" }, {});
          toolResults.pin1Upd = { text: p1Upd.content[0].text, isError: p1Upd.isError };
          // Kind change refused
          const p1Kind = await tool("pin_card").handler({ id: id1, kind: "status" }, {});
          toolResults.pin1Kind = { text: p1Kind.content[0].text, isError: p1Kind.isError };
          // Second importance-3 refused
          const p1Dup = await tool("pin_card").handler({ kind: "status", title: "Another big", importance: 3 }, {});
          toolResults.pinHighDup = { text: p1Dup.content[0].text, isError: p1Dup.isError };
          // Series card with 14-day lifetime
          const p2 = await tool("pin_card").handler({ kind: "series", title: "Upload speed", value: 42.5, unit: "Mbps", minutes: 20160 }, {});
          toolResults.pin2 = { text: p2.content[0].text, isError: p2.isError };
          const p3 = await tool("pin_card").handler({ kind: "number", title: "Queue", value: 3, unit: "jobs", importance: 1 }, {});
          toolResults.pin3 = { text: p3.content[0].text, isError: p3.isError };
          const id3 = p3.content[0].text.split("\n")[0];
          // 4th card refused
          const p4 = await tool("pin_card").handler({ kind: "status", title: "Over cap" }, {});
          toolResults.pin4 = { text: p4.content[0].text, isError: p4.isError };
          const unpin = await tool("unpin_card").handler({ id: id3 }, {});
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

  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => (await app.appRoutes(req, new URL(req.url).pathname, ctx)) ?? new Response("Not Found", { status: 404 }),
  });
  const cliBin = join(import.meta.dir, "bin", "ct-card");
  cardsMod.initCards(stateFile, (id) => app.cardProject(ctx, id), {
    bin: cliBin,
    url: `http://127.0.0.1:${srv.port}/app/api/cards/update`,
    owner: "tester",
  });

  const route = async (path: string, body?: unknown, user = "tester") =>
    (await app.appRoutes(new Request("http://x" + path, { method: body !== undefined ? "POST" : "GET", headers: { "remote-user": user }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), path.split("?")[0], ctx))!;
  const until = async (check: () => boolean) => { for (let i = 0; !check() && i < 400; i++) await Bun.sleep(10); expect(check()).toBe(true); };

  test("pin_card returned command, partial update, chat-map direction & compact series, ct-card CLI, dismiss", async () => {
    try {
      const c = runner.getOrCreate(null, { cwd: PROJ, spawnName: "export-bot", mcpFile: ctx.mcpFile });
      c.send("start", undefined, true);
      await until(() => !c.statusInfo().busy && !!toolResults.unpin3);

      expect(toolResults.pin1.isError).toBeUndefined();
      const id1 = toolResults.pin1.text.split("\n")[0];
      const id2 = toolResults.pin2.text.split("\n")[0];
      expect(id1).toMatch(UUID_RE);
      expect(toolResults.pin1.text).toContain(cliBin);
      expect(toolResults.pin1.text).toContain(`CT_CARD_URL=http://127.0.0.1:${srv.port}/app/api/cards/update`);
      expect(toolResults.pin1.text).toContain("CT_OWNER=tester");
      expect(toolResults.pin1Upd.isError).toBeUndefined();
      expect(toolResults.pin1Kind).toEqual({ text: "Kind is fixed", isError: true });
      expect(toolResults.pinHighDup).toEqual({ text: `Importance 3 limit: 1 per chat (${id1})`, isError: true });
      expect(toolResults.pin4.isError).toBe(true);
      expect(toolResults.pin4.text).toContain("Card limit: 3 per chat");
      expect(toolResults.unpin3).toEqual({ text: "Unpinned", isError: undefined });

      // Cross-chat protection
      const intruder = runner.getOrCreate(null, { cwd: HOME, spawnName: "intruder", mcpFile: ctx.mcpFile });
      intruder.send(`steal:${id1}`, undefined, true);
      await until(() => !!toolResults.stealPin);
      expect(toolResults.stealUnpin).toEqual({ text: "Card belongs to another chat", isError: true });
      expect(toolResults.stealPin).toEqual({ text: "Card belongs to another chat", isError: true });
      intruder.close();

      // GET /app/api/cards is removed (404); map is the sole reader
      expect((await route("/app/api/cards")).status).toBe(404);

      // Run the EXACT command returned by pin_card (replacing `--value N` with `--value 65`) without ct-card on PATH
      const cmdLine = toolResults.pin1.text.split("\n")[1].replace(/^Update from a job: /, "").replace(/ \[--max.*/, "").replace("--value N", "--value 65 --minutes 120");
      const execReturned = Bun.spawn(["bash", "-c", cmdLine], { env: { PATH: "/usr/bin:/bin:/usr/local/bin:" + join(process.execPath, "..") }, stdout: "pipe", stderr: "pipe" });
      expect(await execReturned.exited).toBe(0);

      // ct-card refuses empty/non-numeric --value and pre-2026 --eta with exit code 2
      const envCli = { ...(process.env as Record<string, string>), CT_URL: `http://127.0.0.1:${srv.port}`, CT_OWNER: "tester" };
      for (const badArgs of [
        [id1, "--value", ""],
        [id1, "--value", "not-a-num"],
        [id1, "--value", "NaN"],
        [id1, "--eta", "1000"],
        [id1, "--eta", ""],
        [id1, "--minutes", "0"],
      ]) {
        const bad = Bun.spawn([cliBin, ...badArgs], { env: envCli, stdout: "pipe", stderr: "pipe" });
        const [code, errText] = await Promise.all([bad.exited, new Response(bad.stderr).text()]);
        expect(code).toBe(2);
        expect(errText.trim().split("\n")).toHaveLength(1);
      }

      // Valid ct-card updates: epoch seconds ETA, HH:MM ETA, series append
      const secEta = Math.floor(Date.UTC(2027, 6, 1, 12, 0, 0) / 1000);
      expect(await Bun.spawn([cliBin, id1, "--eta", String(secEta), "--tone", "ok"], { env: envCli }).exited).toBe(0);
      expect(await Bun.spawn([cliBin, id2, "--value", "55.2"], { env: envCli }).exited).toBe(0);

      // Chat-map: partial update preserved value/unit, compact series p (no raw points), link direction chat -> card
      type MapObj = { id: string; kind: string; label: string; group?: string; weight: number; load?: number; open?: { chat: string }; card?: MapCard & { points?: unknown } };
      type MapRes = { objects: MapObj[]; links: { from: string; to: string; kind: string }[] };
      const map1 = (await app.chatMap(ctx, Date.now())) as unknown as MapRes;
      const obj1 = map1.objects.find((o) => o.id === `card:${id1}`);
      expect(obj1).toMatchObject({
        id: `card:${id1}`, kind: "card", label: "Video export", group: "project:coc-bot", weight: 1, load: 0.65, open: { chat: c.id },
      });
      expect(obj1?.card).toMatchObject({
        id: id1, project: "project:coc-bot", text: "Encoding pass 1", value: 65, max: 100, unit: "%",
        eta: secEta * 1000, tone: "ok", importance: 3, chatTitle: "export-bot",
      });
      const obj2 = map1.objects.find((o) => o.id === `card:${id2}`);
      expect(obj2?.card?.points).toBeUndefined();
      expect(obj2?.card?.p?.v).toEqual([42.5, 55.2]);

      // Link direction: chat -> card (NOT card -> chat)
      expect(map1.links).toContainEqual({ from: c.id, to: `card:${id1}`, kind: "card" });
      expect(map1.links).not.toContainEqual({ from: `card:${id1}`, to: c.id, kind: "card" });
      expect(map1.links).toContainEqual({ from: "project:coc-bot", to: `card:${id1}`, kind: "member" });

      // seenOnMap keeps card place alive
      const cardPlaceKey = `project:coc-bot/card:${id1}`;
      const staleKey = "project:coc-bot/card:old";
      mapPlaces.addMapPlaces(placesFile, { [cardPlaceKey]: [120, 240], [staleKey]: [1, 2] }, Date.now() - mapPlaces.GONE_MS - 10_000);
      await app.chatMapBody(ctx, false, "", () => app.chatMap(ctx, Date.now()));
      const keptPlaces = mapPlaces.readMapPlaces(placesFile);
      expect(keptPlaces.places[cardPlaceKey]).toEqual([120, 240]);
      expect(keptPlaces.places[staleKey]).toBeUndefined();

      // Close chat & restart: card keeps project, no chat->card link
      c.close();
      cardsMod.resetCardsCache(stateFile);
      const mapClosed = (await app.chatMap(ctx, Date.now())) as unknown as MapRes;
      expect(mapClosed.objects.find((o) => o.id === `card:${id1}`)).toMatchObject({ group: "project:coc-bot", kind: "card" });
      expect(mapClosed.links.some((l) => l.to === `card:${id1}` && l.kind === "card")).toBe(false);

      // Dismiss works, unknown id returns 404
      expect((await route("/app/api/cards/dismiss", { id: id2 })).status).toBe(200);
      expect((await route("/app/api/cards/dismiss", { id: id2 })).status).toBe(404);
    } finally {
      srv.stop(true);
    }
  });

  test("card mutation routes enforce owner auth", async () => {
    expect((await route("/app/api/cards/update", { id: "x", value: 1 }, "stranger")).status).toBe(403);
    expect((await route("/app/api/cards/dismiss", { id: "x" }, "stranger")).status).toBe(403);
  });
}
