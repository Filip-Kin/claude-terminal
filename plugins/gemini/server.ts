// Gemini on a Google AI plan through the Antigravity CLI (`agy acp`), with its web search.
import { existsSync, rmSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { PluginCtx, ProviderModel } from "../../plugins";
import { AcpClient, arr, obj, str } from "./acp";
import { geminiDirOf, linkShared, planEnv, prepare, signedIn, signinFlow, unlinkShared, usage, type AuthDeps } from "./auth";
import { hostSide } from "./shared-host";
import { GEMINI_ICON } from "./icons";
import { modelRows, OFFERED } from "./models";
import { geminiShare } from "./share";
import { quietDir, startupCommands } from "./startup";
import { INIT, acpArgs, appId, childEnv, geminiQuery, sessionMapFile, type ChatDeps } from "./chat";

const MODELS_TTL = 10 * 60_000, EMPTY_TTL = 60_000;

export default async function (ctx: PluginCtx) {
  const num = (v: unknown, d: number) => (typeof v === "number" && v > 0 ? v : d);
  const bin = (): string | null => {
    const set = str(ctx.config.bin) || process.env.AGY_BIN;
    if (set) return existsSync(set) ? set : null;
    const local = join(homedir(), ".local", "bin", "agy"); // a service PATH often lacks it
    return Bun.which("agy") ?? (existsSync(local) ? local : null);
  };
  const auth: AuthDeps = {
    bin, stateDir: ctx.stateDir, log: ctx.log,
    loginTimeoutMs: num(ctx.config.loginTimeoutMs, 60_000),
  };
  const startTimeoutMs = num(ctx.config.startTimeoutMs, 60_000);
  const probeTimeoutMs = num(ctx.config.probeTimeoutMs, 10_000);
  const modelRetries = num(ctx.config.modelRetries, 2); // agy retries a quota error with growing waits

  // #region models
  type Cache = { at: number; list: ProviderModel[] };
  const cache = new Map<string, Cache>();
  const loading = new Map<string, Promise<ProviderModel[]>>();

  const remember = (home: string | null, available: unknown): ProviderModel[] => {
    const list = modelRows(arr(available).map(obj).filter((m) => str(m.modelId)).map((m) => ({ id: appId(str(m.modelId)), name: str(m.name) || str(m.modelId) })));
    if (list.length) cache.set(home ?? "", { at: Date.now(), list });
    return list;
  };

  // ACP reports the models a login can use, with a new session.
  const fromAcp = async (path: string, home: string | null): Promise<ProviderModel[]> => {
    const cwd = quietDir(ctx.stateDir);
    const dir = prepare(home, auth);
    const c = new AcpClient({ bin: path, cwd, env: childEnv({ ...process.env, ...planEnv(home) }, modelRetries), args: acpArgs(geminiDirOf(dir)), log: ctx.log });
    let sid = "";
    try {
      await c.request("initialize", INIT, probeTimeoutMs);
      const res = await c.request("session/new", { cwd, mcpServers: [] }, probeTimeoutMs);
      sid = str(res.sessionId);
      return remember(home, obj(res.models).availableModels);
    } finally {
      c.kill();
      // the probe's empty conversation
      if (/^[A-Za-z0-9-]{8,}$/.test(sid)) for (const ext of [".db", ".db-shm", ".db-wal", ".pb"]) rmSync(join(geminiDirOf(dir), "antigravity-cli", "conversations", sid + ext), { force: true });
    }
  };

  const models = async (home: string | null = null): Promise<ProviderModel[]> => {
    const path = bin(), key = home ?? "";
    if (!path || !signedIn(home)) { cache.delete(key); return []; }
    const have = cache.get(key);
    if (have && Date.now() - have.at < (have.list.length ? MODELS_TTL : EMPTY_TTL)) return have.list;
    let run = loading.get(key);
    if (!run) {
      run = fromAcp(path, home)
        .catch((e) => { ctx.log("models:", e instanceof Error ? e.message : e); return [] as ProviderModel[]; })
        .then((list) => { if (!list.length) cache.set(key, { at: Date.now(), list: have?.list ?? [] }); return cache.get(key)?.list ?? list; })
        .finally(() => { loading.delete(key); });
      loading.set(key, run);
    }
    return have?.list.length ? have.list : run; // a stale list answers while it refreshes
  };
  // #endregion

  const deps: ChatDeps = {
    auth, stateDir: ctx.stateDir, log: ctx.log, startTimeoutMs, modelRetries,
    heartbeatMs: num(ctx.config.heartbeatMs, 20_000),
    subagentPollMs: num(ctx.config.subagentPollMs, 2000),
    onModels: (home, m) => { remember(home, m); },
  };
  unlinkShared(); // a reload links again below
  ctx.provider({
    id: "gemini",
    label: "Gemini",
    icon: GEMINI_ICON,
    plans: {
      signedIn: (home) => signedIn(home),
      signin: signinFlow(auth),
      env: (home) => planEnv(home),
      sharedInGuests: false, // the box's Google login never goes into a guest's container
      // a guest uses the shared plan through the host, which holds the login
      sharedProxy: { ...hostSide(auth), guest: (link) => linkShared(link, ctx.stateDir) },
      limits: (home) => usage(home, auth),
      share: geminiShare,
    },
    models,
    offlineModels: () => modelRows(OFFERED),
    setupModel: { id: "gemini-4-neon", effort: "low" }, // sorting, not deep reasoning
    setupLines: [
      "You have none of Claude Code's tools (Task, TodoWrite, AskUserQuestion, Monitor, background Bash). Claude's skills are loaded. A rule that depends on one applies reworded, or does not apply.",
      "The command hooks of Claude's settings run on your prompts, tools, subagents and turn ends as they do for Claude: a hook that refuses tells you why. Verdict for each such hook: it runs for you, no rule needed. Write a rule only for one that depends on a tool you lack.",
    ],
    startupCommands,
    rewind: true,
    cut: (sid) => rmSync(sessionMapFile(ctx.stateDir, sid), { force: true }),
    owns: (m) => m.startsWith("gemini-") || m.startsWith("agy-"),
    query: (args) => geminiQuery(args, deps),
  });
  void models(); // the first page load finds them ready; after provider(), which links a guest's shared plan
}
