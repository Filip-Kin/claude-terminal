// run-invariants.test.ts — seeded randomised interleaving test for Conversation + ChatRegistry invariants.
// Exercises send, send-burst, interrupt, interrupt-waiting, close, reopen, drop (discard),
// reap (reapIfIdle), resume, tell-wake, editTurn, plan-switch (switchTo), hung-recycle,
// dup-outside, alias-collision, stale-ops (every entry on a dropped object), dropped-unclosed-start,
// crash, and yield against a fake SDK query.
// Asserts after every step:
//   1. At most one live process per chat id.
//   2. No process is ever started by a dropped object.
//   3. At most one non-closed Conversation per id in the registry.
//   4. Dropped objects remain closed and not inFlight (and drop-refuse start).
import { test, expect, mock } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_INVARIANTS_CHILD) {
  test("randomised interleavings hold runner and registry invariants (child process)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-inv-home-");
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: home,
      CT_HOST_PLAN_DIR: join(home, "mirror"),
      CT_INVARIANTS_CHILD: "1",
      CT_RATION_DIR: home,
      CLAUDE_CODE_OAUTH_TOKEN: "shared-token",
    };
    const p = Bun.spawn([process.execPath, "test", "./run-invariants.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe", env,
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 30_000);
} else {
  const HOME = process.env.HOME!;
  const mcpFile = join(HOME, ".claude", "claude-app-mcp.json");
  mkdirSync(join(HOME, ".claude", "projects", "p"), { recursive: true });
  mkdirSync(join(HOME, "plans", "workplan"), { recursive: true });
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }));
  writeFileSync(join(HOME, "plans.json"), JSON.stringify({ plans: [{ id: "workplan", name: "Work" }] }));
  writeFileSync(join(HOME, "plans", "workplan", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "work-token", expiresAt: Date.now() + 8 * 3600_000 } }));

  // Mulberry32 deterministic PRNG so every failure reproduces from its printed seed.
  function makeRng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  type Tool = { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[] }> };
  type Server = { instance: { _registeredTools: Record<string, Tool> } };
  type Proc = {
    pid: number;
    sid: string;
    ownerTag: string;
    alive: boolean;
    crash: () => void;
    close: () => void;
    askTool?: Tool;
  };

  let procSeq = 0;
  const procs: Proc[] = [];
  const byTag = new Map<string, import("./app-runner").Conversation>();
  const droppedViolations: string[] = [];
  const dupViolations: string[] = [];

  const sdk = { ...(await import("@anthropic-ai/claude-agent-sdk")) };
  mock.module("@anthropic-ai/claude-agent-sdk", () => ({
    ...sdk,
    query: ({ prompt, options }: {
      prompt: AsyncIterable<{ message: { content: string } }>;
      options: { cwd?: string; sessionId?: string; resume?: string; forkSession?: boolean; env?: Record<string, string>; mcpServers?: Record<string, Server> };
    }) => {
      if (!options.cwd) {
        return { close: () => {}, interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {}, supportedModels: async () => [] };
      }
      const ownerTag = options.env?.CLAUDE_SPAWNED_TAB ?? "";
      const owner = ownerTag ? byTag.get(ownerTag) : undefined;
      // Fork or fresh session (no resume, no sessionId) mints a new session id, as the real SDK does.
      const sid = options.forkSession || (!options.resume && !options.sessionId)
        ? crypto.randomUUID()
        : (options.resume ?? options.sessionId)!;

      if (owner?.dropped) {
        droppedViolations.push(`query() started by dropped object ${ownerTag} (sid=${sid})`);
      }

      let closed = false;
      let crashed = false;
      let stopResolve: () => void = () => {};
      const stopPromise = new Promise<void>((r) => { stopResolve = r; });
      const proc: Proc = {
        pid: ++procSeq,
        sid,
        ownerTag,
        alive: true,
        crash: () => { crashed = true; proc.alive = false; stopResolve(); },
        close: () => { closed = true; proc.alive = false; stopResolve(); },
        askTool: options.mcpServers?.["app-ui"]?.instance?._registeredTools?.ask_user,
      };
      procs.push(proc);

      const liveSame = procs.filter((p) => p.alive && p.sid === sid);
      if (liveSame.length > 1) {
        dupViolations.push(`>1 live process for sid=${sid}: pids=[${liveSame.map((p) => p.pid).join(",")}]`);
      }

      const control = {
        close: () => proc.close(),
        interrupt: async () => {},
        setModel: async () => {},
        applyFlagSettings: async () => {},
        supportedModels: async () => [],
        rewindFiles: async () => ({ canRewind: true, filesChanged: [] }),
      };

      async function* run() {
        try {
          if (closed) return;
          yield { type: "system", subtype: "init", session_id: sid, cwd: HOME, mcp_servers: [] };
          const iter = prompt[Symbol.asyncIterator]();
          for (;;) {
            const next = await Promise.race([
              iter.next(),
              stopPromise.then(() => ({ done: true as const, value: undefined })),
            ]);
            if (crashed) throw new Error("fake process crash");
            if (closed || next.done) return;
            // Hold turn briefly without calling iter.next() so waiter is undefined while running === true,
            // exercising the inFlight guard in startRun when concurrent sends or runs arrive mid-turn.
            await Promise.race([Bun.sleep(1), stopPromise]);
            if (crashed) throw new Error("fake process crash");
            if (closed) return;
            yield { type: "result", subtype: "success", session_id: sid, usage: {}, modelUsage: {} };
          }
        } finally {
          proc.alive = false;
        }
      }
      return Object.assign(run(), control);
    },
  }));

  const runner = await import("./app-runner");
  const app = await import("./app-server");
  const ctx = {
    allowed: () => true,
    cors: () => ({}),
    dataDir: join(HOME, ".claude", "projects"),
    claudeDir: join(HOME, ".claude"),
    defaultCwd: HOME,
    historyHide: [],
    hideProjectDirs: [],
    downloadRoots: [],
    models: [],
    moreModels: [],
    mcpFile,
    titlesFile: join(HOME, "titles.json"),
    autoTitlesFile: join(HOME, "auto.json"),
    favoritesFile: join(HOME, "favs.json"),
  } as unknown as Parameters<typeof app.appRoutes>[2];
  await app.appRoutes(new Request("http://x/app/api/chats"), "/app/api/chats", ctx);

  type ConvInternals = {
    wakeByHook: (text: string) => void;
    recycleHungQuery: () => void;
    lastRecycleAt: number;
    emit: (e: import("./app-runner").AppEvent) => void;
  };

  function ensureTranscript(id: string) {
    writeFileSync(
      join(HOME, ".claude", "projects", "p", `${id}.jsonl`),
      JSON.stringify({ type: "user", uuid: "u1", cwd: HOME, message: { role: "user", content: "hi" } }) + "\n",
    );
  }

  test("seeded random interleavings maintain all process and registry invariants", async () => {
    const baseSeed = process.env.CT_INVARIANTS_SEED ? Number(process.env.CT_INVARIANTS_SEED) : 0x20270101;
    const SEEDS = process.env.CT_INVARIANTS_SEED ? [baseSeed] : Array.from({ length: 10 }, (_, i) => baseSeed + i);
    const STEPS_PER_SEED = 160;
    let objSeq = 0;
    let totalDropped = 0;
    let planSwitches = 0;
    let hungRecycles = 0;
    let dupAttempts = 0;
    let aliasCollisions = 0;

    for (const seed of SEEDS) {
      const rand = makeRng(seed);
      const pick = <T,>(arr: T[]): T => arr[Math.floor(rand() * arr.length)]!;
      const chatIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      for (const id of chatIds) ensureTranscript(id);

      const allConvs: import("./app-runner").Conversation[] = [];
      const droppedConvs: import("./app-runner").Conversation[] = [];
      const history: string[] = [];

      const createConv = (id: string, resume?: string) => {
        const tag = `obj-${++objSeq}`;
        const c = runner.getOrCreate(id, { cwd: HOME, mcpFile, resume, spawnName: tag });
        if (!allConvs.includes(c)) {
          allConvs.push(c);
          byTag.set(tag, c);
        }
        return c;
      };

      const checkInvariants = (step: number, op: string) => {
        const fail = (msg: string): never => {
          throw new Error(`Invariant failed [seed=${seed} step=${step} op=${op}]: ${msg}\nRecent ops: ${history.slice(-15).join(" -> ")}`);
        };
        if (droppedViolations.length) fail(droppedViolations.join("; "));
        if (dupViolations.length) fail(dupViolations.join("; "));

        // 1. At most one live process per chat id.
        const liveBySid = new Map<string, Proc[]>();
        for (const p of procs) {
          if (!p.alive) continue;
          const list = liveBySid.get(p.sid) ?? [];
          list.push(p);
          liveBySid.set(p.sid, list);
        }
        for (const [sid, list] of liveBySid) {
          if (list.length > 1) fail(`chat ${sid} has ${list.length} live processes (${list.map((p) => p.pid).join(",")})`);
        }

        // 2. At most one non-closed Conversation per id in the registry.
        const openById = new Map<string, number>();
        for (const c of runner.openChats()) {
          openById.set(c.id, (openById.get(c.id) ?? 0) + 1);
        }
        for (const [id, n] of openById) {
          if (n > 1) fail(`registry has ${n} non-closed Conversations for id ${id}`);
        }

        // 3. Dropped objects remain closed and never inFlight.
        for (const c of allConvs) {
          if (c.dropped && !droppedConvs.includes(c)) droppedConvs.push(c);
        }
        for (const d of droppedConvs) {
          if (!d.isClosed()) fail(`dropped Conversation ${d.id} is not closed`);
          if (d.inFlight) fail(`dropped Conversation ${d.id} is inFlight`);
        }
      };

      const ops = [
        "send", "send-burst", "interrupt", "interrupt-waiting", "close",
        "reopen", "drop", "reap", "resume", "tell-wake", "editTurn",
        "plan-switch", "hung-recycle", "dup-outside", "alias-collision",
        "stale-ops", "dropped-unclosed-start", "crash", "yield",
      ] as const;

      for (let step = 0; step < STEPS_PER_SEED; step++) {
        const op = pick([...ops]);
        const id = pick(chatIds);
        history.push(`${step}:${op}(${id.slice(0, 6)})`);

        try {
          switch (op) {
            case "send": {
              const c = runner.get(id) ?? createConv(id, id);
              c.send(`msg-${step}`, undefined, false, undefined, true);
              break;
            }
            case "send-burst": {
              const c = runner.get(id) ?? createConv(id, id);
              for (let k = 0; k < 4; k++) c.send(`burst-${step}-${k}`, undefined, false, undefined, true);
              break;
            }
            case "interrupt": {
              const c = runner.get(id);
              if (c) await c.interrupt();
              break;
            }
            case "interrupt-waiting": {
              const c = runner.get(id);
              if (c && !c.isClosed() && !c.dropped) {
                const w = c.requestWidget("echo", "pad", {});
                await c.interrupt();
                expect(c.statusInfo().waiting).toBe(false);
                expect(await w).toEqual({ cancelled: true });
              }
              break;
            }
            case "close": {
              const c = runner.get(id);
              if (c) c.close();
              break;
            }
            case "reopen": {
              const c = runner.get(id);
              if (c) {
                c.close();
                c.send(`reopen-${step}`, undefined, false, undefined, true);
              } else {
                const fresh = createConv(id, id);
                void fresh.run(`reopen-new-${step}`, undefined, false, true);
              }
              break;
            }
            case "drop": {
              runner.discard(id);
              break;
            }
            case "reap": {
              const c = runner.get(id) ?? (allConvs.length ? pick(allConvs) : undefined);
              if (c) runner.reapIfIdle(c);
              break;
            }
            case "resume": {
              const c = createConv(id, id);
              void c.run(`resume-${step}`, undefined, false, true);
              break;
            }
            case "tell-wake": {
              await app.tellChat(ctx, id, `wake-${step}`);
              break;
            }
            case "editTurn": {
              const c = runner.get(id) ?? createConv(id, id);
              const forkAt = rand() < 0.5 ? "u1" : null;
              await c.editTurn(forkAt, null, `edited-${step}`);
              if (!chatIds.includes(c.id)) {
                chatIds.push(c.id);
                ensureTranscript(c.id);
              }
              break;
            }
            case "plan-switch": {
              const c = runner.get(id) ?? createConv(id, id);
              if (!c.isClosed() && !c.dropped) {
                const targetPlan = c.plan === "shared" ? "workplan" : "shared";
                await c.switchTo({ plan: targetPlan });
                // Send immediately so idle live conversations trigger plan-restart (replace: true) on the same sid.
                c.send(`after-plan-${step}`, undefined, false, undefined, true);
                planSwitches++;
              }
              break;
            }
            case "hung-recycle": {
              const c = runner.get(id);
              if (c && !c.isClosed() && !c.dropped && c.inFlight) {
                const internal = c as unknown as ConvInternals;
                internal.lastRecycleAt = 0; // bypass 30s rate limit so recycleHungQuery replaces the live process
                internal.recycleHungQuery();
                hungRecycles++;
              }
              break;
            }
            case "dup-outside": {
              // Second Conversation object for the same live id constructed outside getOrCreate trying to start.
              const live = runner.get(id);
              if (live && !live.isClosed()) {
                if (!live.inFlight) live.send(`ensure-live-${step}`, undefined, false, undefined, true);
                const liveId = live.id;
                const tag = `dup-${++objSeq}`;
                const twin = new runner.Conversation(liveId, { cwd: HOME, mcpFile, resume: liveId, spawnName: tag });
                byTag.set(tag, twin);
                const errs: string[] = [];
                twin.onEvent((e) => { if (e.t === "error") errs.push(e.message); });
                void twin.run(`dup-${step}`, undefined, false, true);
                await Bun.sleep(10);
                checkInvariants(step, op);
                expect(errs).toContain("Send failed: session already running");
                dupAttempts++;
              }
              break;
            }
            case "alias-collision": {
              // Another live Conversation emits init claiming an existing live chat's session id:
              // registry.alias must refuse to displace the live owner.
              const open = runner.openChats();
              if (open.length >= 2) {
                const target = open[0]!;
                const intruder = open[1]!;
                (intruder as unknown as ConvInternals).emit({ t: "init", sessionId: target.id, model: "opus", cwd: HOME });
                expect(runner.get(target.id)).toBe(target);
                aliasCollisions++;
              }
              break;
            }
            case "stale-ops": {
              // Attempt every start/control entry on a dropped Conversation.
              if (droppedConvs.length) {
                const d = pick(droppedConvs);
                void d.run(`stale-run-${step}`, undefined, false, true);
                d.send(`stale-send-${step}`, undefined, false, undefined, true);
                (d as unknown as ConvInternals).wakeByHook(`stale-wake-${step}`);
                await d.bootForRewind();
                await d.editTurn("u1", null, `stale-edit-${step}`);
                expect(await d.inject(`stale-inject-${step}`)).toBe(false);
                d.compact();
                await d.interrupt();
                await Bun.sleep(5);
                checkInvariants(step, op);
              }
              break;
            }
            case "dropped-unclosed-start": {
              // Dropped object that is not closed: directly exercises the dropped guards in startRun/claimRun
              // (cannot be masked by the closed check or top-level send/editTurn guards).
              const ghostId = crypto.randomUUID();
              const tag = `ghost-${++objSeq}`;
              const ghost = new runner.Conversation(ghostId, { cwd: HOME, mcpFile, spawnName: tag });
              ghost.dropped = true;
              byTag.set(tag, ghost);
              void ghost.run(`ghost-run-${step}`, undefined, false, true);
              await Bun.sleep(10);
              checkInvariants(step, op);
              break;
            }
            case "crash": {
              const live = procs.filter((p) => p.alive);
              if (live.length) pick(live).crash();
              break;
            }
            case "yield": {
              await Bun.sleep(rand() < 0.5 ? 0 : 2);
              break;
            }
          }
        } catch (e) {
          throw new Error(`Unexpected throw [seed=${seed} step=${step} op=${op}]: ${(e as Error).message}\nRecent ops: ${history.slice(-15).join(" -> ")}`);
        }

        // Check immediately (synchronous post-op state) and occasionally after a microtask yield.
        checkInvariants(step, op);
        if (rand() < 0.25) {
          await Promise.resolve();
          checkInvariants(step, `${op}+tick`);
        }
      }

      // Let in-flight starts settle, then verify invariants hold after settling too.
      await Bun.sleep(30);
      checkInvariants(STEPS_PER_SEED, "settle");

      totalDropped += droppedConvs.length;
      // Clean up all conversations for this seed before moving to the next seed.
      for (const id of chatIds) runner.discard(id);
      for (const c of allConvs) { c.close(); runner.reapIfIdle(c); }
      for (const p of procs) if (p.alive) p.close();
      await Bun.sleep(10);
      checkInvariants(STEPS_PER_SEED, "cleanup");
    }

    // Confirm every added path actually fired during the run.
    expect(procs.length).toBeGreaterThan(20);
    expect(totalDropped).toBeGreaterThan(5);
    expect(planSwitches).toBeGreaterThan(5);
    expect(hungRecycles).toBeGreaterThan(5);
    expect(dupAttempts).toBeGreaterThan(5);
    expect(aliasCollisions).toBeGreaterThan(5);
  });
}
