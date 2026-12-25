// Gemini on a Google AI plan through the Antigravity CLI (`agy acp`), with its web search.
import { existsSync, mkdirSync, rmSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { PluginCtx, ProviderModel } from "../../plugins";
import { AcpClient, arr, obj, str } from "./acp";
import { geminiDirOf, planEnv, prepare, publishShared, sharedProblem, signedIn, signinFlow, usage, type AuthDeps } from "./auth";
import { GEMINI_ICON, OPENAI_ICON } from "./icons";
import { INIT, acpArgs, appId, childEnv, geminiQuery, type ChatDeps } from "./chat";

const MODELS_TTL = 10 * 60_000, EMPTY_TTL = 60_000, PUBLISH_MS = 5 * 60_000;
let publisher: ReturnType<typeof setInterval> | undefined; // one per process: a reload replaces it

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
    sharedMount: str(ctx.config.sharedMount) || "/gemini-shared",
    loginTimeoutMs: num(ctx.config.loginTimeoutMs, 60_000),
  };
  const startTimeoutMs = num(ctx.config.startTimeoutMs, 60_000);
  const probeTimeoutMs = num(ctx.config.probeTimeoutMs, 10_000);
  const modelRetries = num(ctx.config.modelRetries, 2); // agy retries a quota error with growing waits

  const shareDir = str(ctx.config.guestShareDir) || "/var/lib/claude-terminal/gemini-shared";
  if (publisher) clearInterval(publisher);
  const refresh = () => publishShared(shareDir, auth);
  publisher = setInterval(() => void refresh(), PUBLISH_MS);
  publisher.unref?.();
  await refresh(); // the plan list asks signedIn() straight away

  // #region models
  type Cache = { at: number; list: ProviderModel[] };
  const cache = new Map<string, Cache>();
  const loading = new Map<string, Promise<ProviderModel[]>>();

  // The plan serves other makers' models too: each row shows its maker's mark (Gemini's is the provider's).
  const maker = (id: string): { icon?: string } => (id.startsWith("claude-") ? { icon: ctx.claudeIcon } : id.startsWith("gpt-") ? { icon: OPENAI_ICON } : {});
  const remember = (home: string | null, available: unknown): ProviderModel[] => {
    const list = arr(available).map(obj).filter((m) => str(m.modelId)).map((m) => ({ id: appId(str(m.modelId)), label: str(m.name) || str(m.modelId), ...maker(str(m.modelId)) }));
    if (list.length) cache.set(home ?? "", { at: Date.now(), list });
    return list;
  };

  // ACP reports the models a login can use, with a new session.
  const fromAcp = async (path: string, home: string | null): Promise<ProviderModel[]> => {
    const cwd = join(ctx.stateDir, "probe");
    mkdirSync(cwd, { recursive: true });
    const dir = prepare(home, auth);
    const c = new AcpClient({ bin: path, cwd, env: childEnv({ ...process.env, ...planEnv() }, modelRetries), args: acpArgs(geminiDirOf(dir)), log: ctx.log });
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
    if (!path || !signedIn(home, auth)) { cache.delete(key); return []; }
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
  void models(); // the first page load finds them ready
  // #endregion

  const deps: ChatDeps = {
    auth, stateDir: ctx.stateDir, log: ctx.log, startTimeoutMs, modelRetries,
    heartbeatMs: num(ctx.config.heartbeatMs, 20_000),
    onModels: (home, m) => { remember(home, m); },
  };
  ctx.provider({
    id: "gemini",
    label: "Gemini",
    icon: GEMINI_ICON,
    plans: {
      signedIn: (home) => signedIn(home, auth),
      signin: signinFlow(auth),
      env: () => planEnv(),
      problem: () => sharedProblem(shareDir, auth),
      limitGroup: (model) => (model.startsWith("agy-") ? "other" : "gemini"),
      limits: (home, model) => usage(home, !model?.startsWith("agy-"), auth),
    },
    models,
    owns: (m) => m.startsWith("gemini-") || m.startsWith("agy-"),
    query: (args) => geminiQuery(args, deps),
  });
}
