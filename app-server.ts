// app-server.ts
// HTTP routes for the chat-app front-end (the "looks like the Claude app" interface).
// Kept in its own module so the shared server.ts gains only a one-line hook (same tactic
// as cost.ts). Every route here is owner-gated. Reached at /app* (the router sends /app*
// to this sidecar, and /_ct/app* strips to the same). Returns a Response for an app route,
// or null to let server.ts keep matching its own routes.

import { addMapPlaces, readMapPlaces, seenOnMap } from "./map-places.ts";
import { clearProjectLook, describeLook, handleProjectIconRoute, loadLooks, projectIconFields, projectIconsFile, projectIconsFoundFile, projectIconStore, projectNotFound, recordMaskResult, requireColor, resolveProject, setProjectColor, setProjectIconFromPath, setProjectIconSvg, setProjectIconsHost, type KnownProject } from "./project-icons.ts";
import { dismissCard, initCards, readCardsForMap, toMapCard, updateCard, type Card, type CardImportance, type MapCard, type StoredCard } from "./cards.ts";
import { browserRoute } from "./browser.ts";
import { terminalRoute } from "./terminal.ts";
import { compareVersions } from "./app/updates.ts";
import { basename, dirname, join, resolve } from "path";
import { homedir } from "os";
import { existsSync, readdirSync, statSync, unlinkSync, rmSync, readFileSync, writeFileSync, mkdirSync, truncateSync } from "fs";
import { readOrSeedAppSessions, startCwd, spawnName } from "./app-sessions";
import { loadMcp, upsertServer, removeServer, mcpServersForQuery } from "./app-mcp";
import { listMemory, readMemory, writeMemory, listSkills, readSkill, writeSkill, setSkillEnabled, type MemSkillCtx } from "./app-mem-skills";
import { listSpawned, getSpawnedTranscript, type SpawnedCtx } from "./spawned";
import { wrappedApi } from "./wrapped";
import { HIDDEN_STRIP, shortTitle, stripQuotes } from "./user-rows";
import { dropCheckpoints, setCheckpointDir } from "./provider-checkpoints";
import { createHandoff, deleteHandoff, listHandoffs, readHandoff, setHandoffDir } from "./provider-handoff";
import { readRation, rationLine } from "./ration";
import { bypassUntil, cachedLimits, canBypass, dropLimits, providerRationRefusal, startBypass, startProviderRation } from "./provider-ration";
import { addPlan, applyPlanEnv, cancelSignin, defaultName, drawsOnRation, finishProviderSignin, finishSignin, isLoginPlan, pendingProviderSignin, planHome, providerSigninState, planName, plansOf, readPlan, removePlan, renamePlan, setPlan, signinMode, startProviderSignin, startSignin, usablePlan, usableProviderPlan, validateToken, hostUserName } from "./plan";

applyPlanEnv(); // new Claude children inherit the active plan's token
// A login plan's token is refreshed by the CLI during its usage query; poll every 5 min, then re-read the token for new children.
setInterval(() => { void refreshLoginPlans().then(() => applyPlanEnv()).catch(() => {}); }, 5 * 60_000);
import { cursorOf, eventsAfter } from "./chat-cursor";
import { setupMessage, setupNeeded, setupStore } from "./provider-setup";
import { writeDigest } from "./setup-digest";
import { configDir } from "./provider-instructions";
import { lastRanModel } from "./tab-model";
import { accountModel, onUnnamedModel, getOrCreate, get, discard, liveStatuses, replayTranscript, decorateVoiceTurn, cleanDictation, warmDictation, getSubscriptionUsage, getPlanUsage, planUsageRefreshing, refreshLoginPlans, dropPlanUsage, getSupportedModels, resolveEditPoints, runningConversations, onModelChoice, setStartupStore, setSetupChats, setSetupDigests, onPlanChoice, onEffortChoice, asEffort, probedModel, startedChats, onAppSession, onProviderTitle, openChats, BUILTIN_MCP_NAMES, type AppEvent, type AskNotifier, type Conversation } from "./app-runner";
import { chatName, familyOf, refQuotes, recentTraffic, setChatsHost, type ChatModel, type ChatPlan, type ChatRow, type SpawnRequest, type SwitchPicks, type SwitchTarget, type Traffic } from "./chats";
import { chatRecord, emptyRecord, saidIn, type Said } from "./user-asks";
import { noteTap, useQuoteFile } from "./user-quotes";
import { sessionHolders, heldMessage } from "./session-lock";
import { folded, typedStore, type TypedStore } from "./app-typed";
import { appNotices } from "./chat-notices.ts";
import { family, parentOf } from "./self-usage.ts";
import { HOME_ID, circleContext, circleInfo, circleOf, dirCircle, folderLinks, ownFolders, circlePaths, readNotes, readRoots, recentNotes, recordStore, setCircleContext, stateRoots, projectAt, type CircleConfig, type CircleDef } from "./circles.ts";
import type { ChatTail } from "./chat-tail.ts";
import { chatScan, workStore } from "./map-scan.ts";
import { failed, ok } from "./map-run.ts";
import { treeName, repoStore, type RepoState } from "./map-git.ts";
import { repoMap, thin } from "./map-repos.ts";
import { machineMap, resolveChats, machineStore, type MapHosts, type Snapshot } from "./map-machines.ts";
import { UNTITLED } from "./app/artifact-parse.ts";
import { searchByName, type SearchHit } from "./map-search.ts";
import { ITEMS_MAX, stackOf, type StackItem, type Stacked } from "./map-run.ts";
import { innerStore } from "./map-inner.ts";
import { STACK_LINES, weightOf, type MapData, type MapEvent, type MapLink, type MapObject } from "./app/map-model.ts";
import { newState, readAppended, type ReadState } from "./transcript-lines";
import { backgroundIndex, type BackgroundIndex, type IndexedChat, savedReads, type SavedRead } from "./search-index";
import { metaLine } from "./chat-meta";
export { metaLine };
import { gzip } from "zlib";
import { promisify } from "util";
import { MAX_UPLOAD_BYTES, FILE_TOO_LARGE, INCOMPLETE_STATUS } from "./app/limits";
import { streamToFile, safeUploadName, declaredSize, UploadTooLarge, UploadIncomplete } from "./upload-stream";
import { pluginInfos, pluginRoute, pluginAsset, installPlugin, updatePlugin, removePlugin, setPluginEnabled, WIDGET_DATA_MAX, providerTranscriptRoots, providerModels, providerForModel, providerForSession, providerList, providerById, sharedPlan, type LoadedProvider, type ModelEffort } from "./plugins";

// Curated Kokoro voices (validated against the local TTS sidecar). Default af_heart matches the
// sidecar's own default. The picker in Settings lets the user switch male/female/accent.
const TTS_VOICES = [
  { id: "af_heart", label: "Female · Heart (default)" },
  { id: "af_bella", label: "Female · Bella" },
  { id: "af_nicole", label: "Female · Nicole" },
  { id: "am_michael", label: "Male · Michael" },
  { id: "am_adam", label: "Male · Adam" },
  { id: "am_fenrir", label: "Male · Fenrir" },
  { id: "bf_emma", label: "British female · Emma" },
  { id: "bm_george", label: "British male · George" },
];

export interface AppCtx {
  allowed: (req: Request) => boolean;
  cors: (req: Request) => Record<string, string>;
  publicDir: string; // PUBLIC_DIR; SPA lives in <publicDir>/app
  dataDir: string; // ~/.claude/projects
  historyHide: string[]; // cwds to hide (from cfg.historyHide)
  hideProjectDirs: string[]; // absolute project-dir paths to exclude wholesale (agents billed to
  // extraUsers, e.g. stonkbot/sleeper). Matched on the DIR, not the transcript, so their thousands
  // of automated runs never even get read — cheap, and they can't swamp the recent window.
  defaultCwd: string; // cwd for a brand-new chat (cfg.spawnCwd || HOME)
  downloadRoots: string[]; // extra roots /app/api/download may read from, on top of the chat's own
  // cwd. Claude routinely writes to a path outside the directory the chat was started in (a render
  // into a project folder while the chat sits in $HOME), and restricting reads to the cwd made every
  // one of those a 403: inline images rendered as a broken box with alt text, download cards 404'd.
  models: { id: string; label: string }[]; // quick picks
  moreModels: { id: string; label: string }[]; // the "Other…" dialog list
  favoritesFile: string; // JSON array of favorited session ids (server-side so it syncs across devices)
  titlesFile: string; // JSON map {sessionId: customTitle} — user-renamed conversations
  readsFile: string;  // JSON map {sessionId: lastReadMs} — per-conversation read marker, server-side so unread syncs across devices
  autoTitlesFile: string; // JSON map {sessionId: aiTitle} — Haiku-generated conversation titles, cached so each is generated once
  searchDb?: string; // the sidebar search's word index (search-index.ts); derived, safe to delete
  mcpFile: string; // JSON map {name: McpServerConfig} — MCP servers the SDK connects for /app chats
  claudeDir: string; // ~/.claude — for memory (CLAUDE.md) + skills management
  sttUrl?: string; // local Whisper service base URL (loopback); enables hands-free voice in
  ttsUrl?: string; // local Kokoro service base URL (loopback); enables voice out
  notifyAsk?: AskNotifier; // push a PWA notification when Claude asks and no client is watching
  ownerUsage?: () => { output5h: number; url: string } | null; // rolling 5h output + link to the usage page
  activeUsers?: () => number | null; // local users active on this box in the last ~15 min (null = unknown, e.g. guest sidecar with no DB)
  configPath?: string; // config.json this server loaded; the Wrapped scan reads the same file
  circles?: CircleConfig; // where the chat map's circles come from (config.circles); unset: under $HOME
  hosts?: MapHosts; // the chat map's machines and devices (config.machines, config.devices); unset: this host only
  subscriptionWarnPct?: number; // 5-hour utilisation at/above which the shared-limit toast fires (config.subscriptionWarnPct)
}

// #region send idempotency — dedupe a retried/redelivered turn by its client-supplied cid, so a flaky
// link (a timeout requeue, the offline drain, or Background Sync) can never post the same message
// twice. In-memory + short TTL: a redelivery only races within a few seconds of the original.
const seenSends = new Map<string, { at: number; id: string }>();
// Where delete-from keeps the transcript tail it cut off, one file per delete (outside the projects
// dir so no collector or conversation list ever reads it).
const DELETED_DIR = join(process.env.HOME || "/home/filip", ".local/state/claude-terminal/deleted");
const SEND_DEDUP_TTL_MS = 2 * 60 * 1000;
// The last model a transcript ran on (replayTranscript ends with one). Sent as `model` for a chat
// with no stored choice, so a cached reload that fetches a delta with no events still shows it.
function lastModelEvent(events: AppEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) { const e = events[i]; if (e.t === "model") return e.model; }
  return null;
}
function dedupSeen(cid: unknown): { id: string } | null {
  if (typeof cid !== "string" || !cid) return null;
  const now = Date.now();
  for (const [k, v] of seenSends) if (now - v.at > SEND_DEDUP_TTL_MS) seenSends.delete(k); // prune stale
  const hit = seenSends.get(cid);
  return hit ? { id: hit.id } : null;
}
function dedupRecord(cid: unknown, id: string) { if (typeof cid === "string" && cid) seenSends.set(cid, { at: Date.now(), id }); }
// #endregion

// #region chosen model per conversation — what the selector shows and what a resume runs on.
// The transcript only records the concrete model each turn ran on ("claude-opus-4-8"), never the
// alias the user picked ("opus"), so a reopened chat used to show and re-pin the concrete one.
// "default" was a pick until 2026-12-29: such a chat has no pick and goes on with the model it last ran on.
let modelChoices: Record<string, string> | null = null;
let modelChoicesFile = "";
async function loadModelChoices(file: string): Promise<Record<string, string>> {
  if (modelChoices && modelChoicesFile === file) return modelChoices;
  modelChoicesFile = file;
  try { const o = JSON.parse(await Bun.file(file).text()); modelChoices = o && typeof o === "object" ? Object.fromEntries(Object.entries(o as Record<string, string>).filter(([, m]) => m !== "default")) : {}; }
  catch { modelChoices = {}; }
  return modelChoices!;
}
// The model a new chat starts on when nobody picked one: the CLI's setting in ~/.claude/settings.json, so one
// setting drives the terminal and the app, else what the account runs by itself, named.
function newChatModel(ctx: AppCtx): string {
  try { const m = (JSON.parse(readFileSync(join(ctx.claudeDir, "settings.json"), "utf8")) as { model?: unknown }).model; if (typeof m === "string" && m && m !== "default") return m; } catch { /* no settings */ }
  return accountModel() ?? "opus";
}
// The model of a chat without a pick: the one its last reply came from, by its menu name.
function unpickedModel(ctx: AppCtx, id?: string): string {
  const found = id ? findTranscript(ctx, id) : null;
  let ran: string | null = null;
  if (found) try { ran = lastRanModel(found.path); } catch (e) { console.error(`[model] ${id} not read:`, (e as Error).message); }
  return ran ? probedModel(ran)?.id ?? ran : newChatModel(ctx);
}
// #region provider plans
// The provider a chat runs on: the live chat's, else the one holding its transcript.
const chatProvider = (id: string): string => {
  const live = get(id)?.providerId() ?? providerForSession(id)?.spec.id;
  if (live) return live;
  const copied = readHandoff(id); // carried over and not started yet
  return (copied && providerForModel(copied.model)?.spec.id) || "claude";
};
// A provider chat whose history cannot be cut at a message.
const noRewind = (id: string): boolean => { const p = providerForSession(id); return !!p && !p.spec.rewind; };
// The plan a chat of a provider starts on: its own pick, else the provider's selection.
function chatPlan(provider: string, choice: string | undefined): string {
  const plan = choice ?? readPlan(undefined, provider);
  return provider === "claude" ? usablePlan(plan) : usableProviderPlan(plan, provider, hasShared(provider));
}
const hasShared = (provider: string): boolean => { const p = providerById(provider); return !p || sharedPlan(p); };
// A provider chat with no plan to run on: the line that leads to connecting one.
function noPlan(provider: string, choice: string | undefined): string | null {
  return provider !== "claude" && chatPlan(provider, choice) === "shared" && !hasShared(provider) ? `Connect a ${providerById(provider)?.spec.label ?? provider} plan in Settings` : null;
}
// The ration line for a message on another provider's shared plan, or null.
const providerRefusal = (provider: string, model: string, choice: string | undefined): string | null =>
  provider !== "claude" && chatPlan(provider, choice) === "shared" ? providerRationRefusal(provider, model) : null;
// The 429 body of a provider's ration refusal. `bypass`: this server may switch the ration off.
const rationBody = (provider: string, model: string, error: string) => ({ error, code: "ration", provider, model, bypass: canBypass() });
// Why a message on this provider, model and plan would not run, or null. A connected plan never draws
// on a shared ration. Shared Claude: the weekly track, and the Fable track for a Fable model. Another
// provider's shared plan: its own weekly window (provider-ration.ts).
function messageRefusal(provider: string, model: string, choice: string | undefined): { body: { error: string; [k: string]: unknown }; status: number } | null {
  const refusal = providerRefusal(provider, model, choice);
  if (refusal) return { body: rationBody(provider, model, refusal), status: 429 };
  const connect = noPlan(provider, choice);
  if (connect) return { body: { error: connect, code: "plan", provider }, status: 409 };
  const tracks = drawsOnRation(provider, choice) ? readRation()?.tracks : null;
  if (tracks?.weekly?.active && tracks.weekly.spent) return { body: { error: rationLine(tracks.weekly) }, status: 429 };
  if (/fable/i.test(model) && tracks?.fable?.active && tracks.fable.spent) return { body: { error: rationLine(tracks.fable, "Fable ration") }, status: 429 };
  return null;
}
// A provider's plans as the client lists them. Shared is listed only when the provider's own login exists.
function providerPlanBody(p: LoadedProvider) {
  const id = p.spec.id, shared = sharedPlan(p), error = p.spec.plans!.problem?.();
  return {
    ...(error ? { error } : {}),
    id, label: p.spec.label, signin: true,
    plans: [...(shared ? [{ id: "shared", label: "Shared" }] : []), ...plansOf(id).map((x) => ({ id: x.id, label: x.name, login: p.spec.plans!.signedIn(planHome(x.id)) }))],
    plan: chatPlan(id, undefined),
  };
}
// A provider plan's limit windows, from the cache provider-ration.ts keeps (the ration samples it too).
function providerUsage(p: LoadedProvider, asked: string | null, model: string) {
  const id = p.spec.id, plan = chatPlan(id, asked || undefined);
  const name = plan === "shared" ? "Shared" : planName(plan) ?? "Plan";
  const until = plan === "shared" ? bypassUntil(id) : null;
  const head = { plan, name, ...(until ? { bypassedUntil: until } : {}) };
  if (!p.spec.plans?.limits) return { ...head, error: "Plan limits unavailable" };
  const { value, running } = cachedLimits(p, plan, planHome(plan), model);
  if (value === undefined) return { ...head, pending: true };
  // refreshing: a newer reading is on its way, the page asks again soon
  return value ? { ...head, ...value, ...(running ? { refreshing: true } : {}) } : { ...head, error: "Plan limits unavailable" };
}
startProviderRation();
// #endregion

function saveModelChoice(id: string, model: string) {
  const file = modelChoicesFile;
  void loadModelChoices(file).then((m) => {
    if (m[id] === model) return;
    m[id] = model;
    return Bun.write(file, JSON.stringify(m));
  }).catch((e) => console.error("[model] not saved:", e));
}
// The plan each chat's next turn starts on, by session id: same shape and place as the model choices.
// Read at boot, written on a pick and at each process start.
let planChoices: Record<string, string> = {};
let planChoicesFile = "";
function savePlanChoice(id: string, plan: string) {
  if (planChoices[id] === plan) return;
  planChoices[id] = plan;
  void Bun.write(planChoicesFile, JSON.stringify(planChoices)).catch(() => {});
}
// #region effort per conversation: only a level is stored, auto is no entry
let effortChoices: Record<string, string> = {};
let effortChoicesFile = "";
const effortChoice = (id: string) => asEffort(effortChoices[id]);
function saveEffortChoice(id: string, effort: string | undefined) {
  if (effortChoices[id] === effort) return;
  if (effort) effortChoices[id] = effort; else delete effortChoices[id];
  void Bun.write(effortChoicesFile, JSON.stringify(effortChoices)).catch((e) => console.error("[effort] not saved:", e));
}
// #endregion

// #region provider setup chat (provider-setup.ts)
let setups: ReturnType<typeof setupStore>;
// The row and the model id that run a provider's setup chat: its setupModel, else its first model.
async function setupModelOf(p: LoadedProvider): Promise<{ id: string; label: string } | null> {
  const home = planHome(chatPlan(p.spec.id, undefined));
  let rows = await Promise.resolve(p.spec.models(home)).catch((e) => { console.error(`[setup] ${p.spec.id} models:`, e); return []; });
  if (!rows.length) rows = p.spec.offlineModels?.() ?? [];
  const want = p.spec.setupModel;
  const row = (want && rows.find((m) => m.id === want.id || m.efforts?.some((e) => e.model === want.id))) || rows[0];
  if (!row) return null;
  const effort = row.efforts?.find((e) => e.id === (want?.effort ?? row.effort)) ?? row.efforts?.[0];
  return { id: effort?.model ?? row.id, label: row.label };
}
const setupRow = async (p: LoadedProvider) => ({ id: p.spec.id, label: p.spec.label, model: await setupModelOf(p), needed: setupNeeded(p.spec.id, setups.answered(p.spec.id)) });
// #endregion

function ensureModelChoices(ctx: AppCtx) {
  if (modelChoicesFile) return;
  const file = join(dirname(ctx.mcpFile), "claude-app-models.json"); // beside the other claude-app-* state
  modelChoicesFile = file;
  planChoicesFile = join(dirname(ctx.mcpFile), "claude-app-plans.json");
  try { const o = JSON.parse(readFileSync(planChoicesFile, "utf8")); if (o && typeof o === "object") planChoices = o; } catch { /* none yet */ }
  onPlanChoice(savePlanChoice);
  onUnnamedModel((id) => unpickedModel(ctx, id));
  effortChoicesFile = join(dirname(ctx.mcpFile), "claude-app-efforts.json");
  effortChoices = {};
  try { const o = JSON.parse(readFileSync(effortChoicesFile, "utf8")); if (o && typeof o === "object") effortChoices = o; } catch { /* none yet */ }
  onEffortChoice(saveEffortChoice);
  setHandoffDir(join(dirname(ctx.mcpFile), "claude-app-handoffs"));
  setCheckpointDir(join(dirname(ctx.mcpFile), "claude-app-checkpoints"));
  setups = setupStore(join(dirname(ctx.mcpFile), "claude-app-provider-setup.json"));
  setSetupChats(setups.chatProvider);
  setSetupDigests(setups.chatDigest);
  const startupFile = join(dirname(ctx.mcpFile), "claude-app-folder-hooks.json");
  let startup: Record<string, string> = {};
  try { const o = JSON.parse(readFileSync(startupFile, "utf8")); if (o && typeof o === "object") startup = o; } catch { /* none yet */ }
  setStartupStore({ allowed: (id) => startup[id], allow: (id, hash) => { startup[id] = hash; void Bun.write(startupFile, JSON.stringify(startup)).catch((e) => console.error("[approval] folder hooks not saved:", e)); } });
  onProviderTitle((id, title) => {
    void loadAutoTitles(ctx.autoTitlesFile).then(async (m) => {
      if (m[id]) return; // the first name stays
      m[id] = title;
      await saveAutoTitles(ctx.autoTitlesFile);
      notifyListChanged();
    }).catch((e) => console.error("[title] provider title not saved:", e));
  });
  onModelChoice(saveModelChoice);
}
// #endregion

// #region app sessions: which SDK transcripts are chats
// Apps on this box (email agent, classifiers, wiki sync) run their own SDK or `claude -p` sessions.
// Their transcripts stay in ~/.claude/projects because the usage leaderboard bills the owner from
// there, so hiding them by folder (extraUsers) would also move the billing. Instead a transcript is a
// chat when it is an interactive terminal tab (entrypoint "cli"), has no entrypoint (older CLI), or
// its session id was started by this runner (recorded here at init, forks included). A missing list
// is seeded with every existing transcript (app-sessions.ts).
let appSessions: Set<string> | null = null;
let appSessionsFile = "";
function loadAppSessions(ctx: AppCtx): Set<string> {
  if (appSessions) return appSessions;
  appSessionsFile = join(dirname(ctx.mcpFile), "claude-app-sessions.json"); // beside the other claude-app-* state
  appSessions = readOrSeedAppSessions(appSessionsFile, ctx.dataDir);
  onAppSession((id) => {
    const s = loadAppSessions(ctx);
    if (s.has(id)) return;
    s.add(id);
    try { writeFileSync(appSessionsFile, JSON.stringify([...s])); } catch (e) { console.error("[app-sessions] write failed:", e); }
  });
  return appSessions;
}
// #region spawned chats — claude-spawn starts an ordinary /app chat (POST /sessions/spawn)
// Until 2026-11-21 a spawn was a terminal tab in tmux. The chat page listed it and, on a typed
// message, resumed its id in a second process. Now the server owns the only process from the start.
// id -> spawn name, kept so a resume (restart-wake, a reopen) runs with CLAUDE_SPAWNED_TAB again.
let spawned: Record<string, string> | null = null;
const spawnedFile = (ctx: AppCtx) => join(dirname(ctx.mcpFile), "claude-app-spawned.json"); // beside the other claude-app-* state
function loadSpawned(ctx: AppCtx): Record<string, string> {
  if (spawned) return spawned;
  spawned = {};
  try { const o: unknown = JSON.parse(readFileSync(spawnedFile(ctx), "utf8")); if (o && typeof o === "object" && !Array.isArray(o)) spawned = o as Record<string, string>; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[app-spawned] read failed:", e); }
  return spawned;
}
// id -> the name a chat chose for itself (chats.ts). Apart from the spawn names: those set CLAUDE_SPAWNED_TAB.
let chosen: Record<string, string> | null = null;
const chosenFile = (ctx: AppCtx) => join(dirname(ctx.mcpFile), "claude-app-chat-names.json");
function chosenNames(ctx: AppCtx): Record<string, string> {
  if (chosen) return chosen;
  chosen = {};
  try { const o: unknown = JSON.parse(readFileSync(chosenFile(ctx), "utf8")); if (o && typeof o === "object" && !Array.isArray(o)) chosen = o as Record<string, string>; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[chat-names] read failed:", e); }
  return chosen;
}
export function startSpawned(ctx: AppCtx, o: { prompt: string; cwd: string; name?: unknown; model?: string; plan?: string; effort?: string; fromChat?: boolean; head?: (id: string) => string }): { id: string; name: string } {
  loadAppSessions(ctx); // registers the hook that lists this chat
  ensureModelChoices(ctx);
  registerChats(ctx); // a spawned chat can be the first one after a restart
  const name = spawnName(o.name);
  const conv = getOrCreate(null, { cwd: o.cwd, model: o.model, plan: o.plan, effort: asEffort(o.effort), spawnName: name, notifier: ctx.notifyAsk, mcpFile: ctx.mcpFile });
  const m = loadSpawned(ctx);
  m[conv.id] = name;
  try { writeFileSync(spawnedFile(ctx), JSON.stringify(m)); } catch (e) { console.error("[app-spawned] write failed:", e); }
  tlog("accept", { route: "spawn", conv: conv.id, name, chars: o.prompt.length, cwd: o.cwd });
  conv.brief = stripQuotes(o.prompt);
  void conv.run((o.head?.(conv.id) ?? "") + o.prompt, undefined, false, o.fromChat); // a brief is not a person typing: it renders as a notice
  notifyListChanged();
  return { id: conv.id, name };
}
// A provider's first message is refused here as /app/api/start refuses it (its CLI has no prompt hook).
export function spawnRefusal(model: string | undefined): { error: string; status: number } | null {
  const provider = providerForModel(model)?.spec.id;
  if (!provider) return null;
  const refusal = providerRefusal(provider, model ?? "", undefined);
  if (refusal) return { error: refusal, status: 429 };
  const connect = noPlan(provider, undefined);
  return connect ? { error: connect, status: 409 } : null;
}
// #endregion

// #region chat registry (chats.ts): every chat open on this server, on any provider. Each server, the
// owner's and each guest's, holds only its own.
// Asked on the selected plan first, then the person's other plans of that provider.
const planHomes = (id: string): (string | null)[] => {
  const shared = hasShared(id), first = usableProviderPlan(readPlan(undefined, id), id, shared);
  return [...new Set([first, "shared", ...plansOf(id).map((p) => p.id)])].filter((p) => shared || p !== "shared").map((p) => planHome(p));
};
async function chatTitle(ctx: AppCtx, c: Conversation): Promise<string> {
  const id = c.id;
  const found = findTranscript(ctx, id);
  const meta: ConvMeta = found ? await convMeta(found.path) : { title: null, cwd: null };
  const [titles, autoTitles] = await Promise.all([loadTitles(ctx.titlesFile), loadAutoTitles(ctx.autoTitlesFile)]);
  const cur = get(id) ?? c;
  if (cur.providerId() !== "claude" && !meta.first) meta.first = cur.firstText ?? cur.brief; // its transcript has no user row yet
  const title = pickTitle(id, meta, titles, autoTitles) ?? cur.firstText ?? cur.brief ?? cur.spawnName ?? "Chat";
  return cleanTitle(title);
}
const cleanTitle = (title: string): string => title.replace(HIDDEN_TAG, "").replace(/\s+/g, " ").replace(/^(?:From chat "[^"]*": )+/, "").trim().slice(0, 120);
export async function chatRows(ctx: AppCtx): Promise<ChatRow[]> {
  return Promise.all(openChats().reverse().map(async (c) => {
    const id = c.id;
    const title = await chatTitle(ctx, c);
    const cur = get(id) ?? c;
    const s = cur.statusInfo();
    return { id: cur.id, title, provider: cur.providerId(), model: cur.model ?? "", busy: s.busy, waiting: s.waiting, cwd: cur.cwd, name: chatName(cur) };
  }));
}
// #region chat index (app/chat-links.ts): what a link to a chat shows, and the titles a chat's name is found by
export type ChatIndexRow = { id: string; title: string; name: string; provider: string; mtime: number };
const INDEX_TTL = 20_000;
const indexCache = new WeakMap<AppCtx, { at: number; rows: Promise<ChatIndexRow[]> }>();
// One of this server's chats as the chat list would show it; null: no such chat, or one the list leaves out.
async function indexRow(ctx: AppCtx, id: string, ends: typeof endsRead): Promise<ChatIndexRow | null> {
  const found = transcriptOf(ctx, id);
  if (!found) return null;
  const meta = await endsMeta(found.path, ends), titles = await loadTitles(ctx.titlesFile);
  if (ctx.historyHide.some((h) => (meta.cwd || "").startsWith(h)) || ctx.hideProjectDirs.some((d) => found.path.startsWith(d + "/"))) return null;
  if (!isChat(id, meta.entry, ctx) && !titles[id]) return null;
  const provider = providerList().find((p) => found.path.startsWith(p.transcriptDir + "/"))?.spec.id ?? "claude";
  const title = pickTitle(id, meta, titles, await loadAutoTitles(ctx.autoTitlesFile), provider);
  if (!title) return null;
  let mtime = 0;
  try { mtime = statSync(found.path).mtimeMs; } catch (e) { console.error(`[chat-index] ${found.path}:`, (e as Error).message); }
  const name = loadSpawned(ctx)[id] ?? chosenNames(ctx)[id] ?? `${provider}-${id.slice(0, 8)}`;
  return { id, title: cleanTitle(title), name, provider, mtime };
}
const indexEnds = new WeakMap<AppCtx, typeof endsRead>();
const endsOf = (ctx: AppCtx): typeof endsRead => { let m = indexEnds.get(ctx); if (!m) indexEnds.set(ctx, (m = new Map())); return m; };
async function indexAll(ctx: AppCtx): Promise<ChatIndexRow[]> {
  useSavedReads(ctx); // a server just started: what the search index read of each chat is not read again
  const ids = new Set([...loadAppSessions(ctx), ...Object.keys(await loadTitles(ctx.titlesFile))]);
  const out: ChatIndexRow[] = [];
  let n = 0;
  for (const id of ids) {
    if (++n % 50 === 0) await new Promise((go) => setImmediate(go)); // requests run between
    const row = await indexRow(ctx, id, endsOf(ctx));
    if (row) out.push(row);
  }
  return out;
}
// Every chat, with `asked` ones looked up even where the list of app chats does not hold them (a terminal's).
export async function chatIndex(ctx: AppCtx, asked: string[] = [], open?: ChatRow[]): Promise<ChatIndexRow[]> {
  let k = indexCache.get(ctx);
  if (!k || Date.now() - k.at > INDEX_TTL) {
    const rows = indexAll(ctx);
    indexCache.set(ctx, (k = { at: Date.now(), rows }));
    rows.catch(() => indexCache.delete(ctx));
  }
  const byId = new Map((await k.rows).map((r) => [r.id, r]));
  for (const id of asked) {
    if (byId.has(id)) continue;
    const row = await indexRow(ctx, id, endsOf(ctx));
    if (row) byId.set(id, row);
  }
  // the running ones as they are now: one started since the last read is there too
  for (const r of open ?? await chatRows(ctx)) byId.set(r.id, { id: r.id, title: r.title, name: r.name, provider: r.provider, mtime: byId.get(r.id)?.mtime ?? Date.now() });
  return [...byId.values()];
}
// #endregion

// #region chat map (app/chatmap.tsx): projects, their chats and notes, and the last hour of messages between them
const MAP_WINDOW_MS = 60 * 60_000;
// Lines of a chat's window on the map. A large one has room for many more: those of the chat asked for
// (`focus`) and of the other chats in its project get TAIL_FULL. Not all, the map is polled.
const TAIL_LINES = 12, TAIL_FULL = 48;
const NOTES_SHOWN = 8; // per project; the rest is one stack
const ranModels = new Map<string, { mtimeMs: number; model: string }>(); // a closed chat's transcript is read once
const MAP_PATHS_MAX = 2000;
function closedModel(path: string): string {
  try {
    const { mtimeMs } = statSync(path), hit = ranModels.get(path);
    if (hit?.mtimeMs === mtimeMs) return hit.model;
    const model = lastRanModel(path) ?? "";
    if (ranModels.size >= MAP_PATHS_MAX) ranModels.clear();
    ranModels.set(path, { mtimeMs, model });
    return model;
  } catch (e) { console.error(`[chat-map] model not read: ${path}`, (e as Error).message); return ""; }
}
// #region circles of the map (circles.ts)
let circleRecords: { file: string; store: ReturnType<typeof recordStore> } | null = null;
function circlesOfChats(ctx: AppCtx) {
  const file = join(dirname(ctx.mcpFile), "claude-app-circles.json"); // beside the other claude-app-* state
  if (circleRecords?.file !== file) circleRecords = { file, store: recordStore(file) };
  return circleRecords.store;
}
let closedWork: { file: string; store: ReturnType<typeof workStore> } | null = null;
function workOfClosed(ctx: AppCtx) {
  const file = join(dirname(ctx.mcpFile), "claude-app-work.json");
  if (closedWork?.file !== file) closedWork = { file, store: workStore(file) };
  return closedWork.store;
}
// The circle of a chat: `cwd` answers for the chats whose folder is known without reading a transcript.
// Which unlisted folders are circles, worked out again only when a count changed.
const owned = new WeakMap<ReturnType<typeof workStore>, { key: string; own: (folder: string) => boolean }>();
function ownedFolders(store: ReturnType<typeof workStore>, defs: CircleDef[], homes: string[]): (folder: string) => boolean {
  const key = `${store.version()} ${dirLinks.version()} ${defs.map((d) => d.id).join(" ")}`;
  let k = owned.get(store);
  if (k?.key !== key) owned.set(store, (k = { key, own: ownFolders(store.works(), defs, (c) => dirLinks.same(c, defs, homes)) }));
  return k.own;
}
// One folder under two paths is one circle (circles.ts). Resolved off the poll: this starts what is not known.
const dirLinks = folderLinks();
const wantFolders = (ctx: AppCtx, cwds: readonly (string | undefined)[] = []): Promise<void> | null => {
  const homes = circleHomes(ctx);
  return dirLinks.want(new Set([...workOfClosed(ctx).works().flatMap((w) => Object.keys(w)), ...circlesOfChats(ctx).circles(),
    ...cwds.flatMap((cwd) => dirCircle(cwd ?? null, homes) ?? [])]));
};
// A chat that is not on the map has its count looked at this often.
const RECOUNT_MS = 10 * 60_000;
// The folders that are no topic themselves: what is in them is.
const circleHomes = (ctx: AppCtx) => [...new Set([process.env.HOME ?? "", ctx.defaultCwd ?? ""].filter(Boolean))];
function circleResolver(ctx: AppCtx, defs: CircleDef[], cwd: (id: string) => string | null | undefined, records: Record<string, string> = {}, folderOf?: (id: string) => Promise<string | null>) {
  const paths = circlePaths(ctx.circles), store = circlesOfChats(ctx), counts = workOfClosed(ctx);
  const homes = circleHomes(ctx), own = ownedFolders(counts, defs, homes); // one answer for all the chats filed with it
  const sources = {
    defs, homes,
    same: (circle: string) => dirLinks.same(circle, defs, homes),
    record: (id: string) => records[id] ?? store.get(id),
    roots: (id: string) => stateRoots(paths.state, id),
    work: counts.get,
    own,
    cwd: async (id: string) => {
      const known = cwd(id);
      if (known !== undefined) return known;
      if (folderOf) return folderOf(id);
      const found = findTranscript(ctx, id);
      return found ? (await convMeta(found.path)).cwd : null;
    },
    parent: parentOf,
  };
  return (id: string) => circleOf(id, sources);
}
// Closed chats per circle, newest first: the dim chips. Built off the whole list, so it is kept for
// PAST_TTL and rebuilt behind the next poll, not in it.
type PastChat = { id: string; circle: string; title: string; mtime: number };
const PAST_SHOWN = 5, PAST_SPARE = 12, PAST_FOLDERS = 600, PAST_TTL = 60_000, PAST_WAIT = 800;
const PAST_KEPT = PAST_SHOWN + ITEMS_MAX + PAST_SPARE; // spare: some are open or talking
// total: every closed chat of a circle, kept or not. all: every one by name, for the search ("" circle: an old
// chat known by its title only)
type Past = { chats: PastChat[]; total: Map<string, number>; all: PastChat[] };
// What a closed chat's chip needs, from the two ends of its transcript: hundreds of closed chats are
// gigabytes, so none is read whole for the map.
const HEAD_BYTES = 256 * 1024, END_BYTES = 128 * 1024;
let endsRead = new Map<string, { key: string; meta: ConvMeta }>();
async function endsMeta(path: string, next: typeof endsRead): Promise<ConvMeta> {
  if (metaCache.has(path) || saved?.(path)) return convMeta(path); // read before: only what was appended since
  let st: ReturnType<typeof statSync>;
  try { st = statSync(path); } catch { return noMeta(); } // gone while listing
  const key = `${st.size} ${st.mtimeMs}`, hit = next.get(path) ?? endsRead.get(path);
  if (hit?.key === key) { next.set(path, hit); return hit.meta; }
  const meta = noMeta(), file = Bun.file(path);
  try {
    const head = await file.slice(0, HEAD_BYTES).text();
    for (const line of head.split("\n")) if (line) metaLine(meta, line);
    if (st.size > HEAD_BYTES) for (const line of (await file.slice(Math.max(HEAD_BYTES, Number(st.size) - END_BYTES)).text()).split("\n").slice(1)) if (line) metaLine(meta, line);
    // a first line too long for the head (a pasted screenshot) still states its folder
    meta.cwd ??= /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head)?.[1] ?? null;
    next.set(path, { key, meta }); // only what was read whole: a failed read is tried again at the next scan
  } catch (e) { console.error(`[chat-map] past chat not read: ${path}`, (e as Error).message); return endsRead.get(path)?.meta ?? meta; }
  return meta;
}
const pastCache = new Map<string, { at: number; asked: number; busy: Promise<void> | null; past: Past | null }>();
async function scanPast(ctx: AppCtx): Promise<Past> {
  const paths = circlePaths(ctx.circles), defs = readRoots(paths.roots);
  const titles = await loadTitles(ctx.titlesFile), autoTitles = await loadAutoTitles(ctx.autoTitlesFile);
  const out: PastChat[] = [], all: PastChat[] = [], count = new Map<string, number>();
  const agents = { ...chosenNames(ctx), ...loadSpawned(ctx) }, typed = typedChats(ctx);
  const rows = await listConversations(ctx);
  const homes = circleHomes(ctx), next: typeof endsRead = new Map(), paths_ = new Map(rows.map((r) => [r.sessionId, r.path]));
  await wantFolders(ctx);
  const circleFor = circleResolver(ctx, defs, () => undefined, {}, async (id) => {
    const p = paths_.get(id), cwd = p ? (await endsMeta(p, next)).cwd : null;
    await dirLinks.want([dirCircle(cwd, homes) ?? ""]);
    return cwd;
  });
  // one listing of the hook's folder, not a failed stat per chat
  let touchedRoots = new Set<string>();
  try { touchedRoots = new Set(readdirSync(paths.state)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[chat-map] not listed: ${paths.state}`, (e as Error).message); }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (i % 50 === 49) await new Promise((go) => setImmediate(go));
    // an old chat that touched no project root would cost a transcript read to place it: left out
    if (i >= PAST_FOLDERS && !touchedRoots.has(r.sessionId) && !circlesOfChats(ctx).get(r.sessionId)) {
      const name = titles[r.sessionId] || autoTitles[r.sessionId] || agents[r.sessionId];
      if (name) all.push({ id: r.sessionId, circle: "", title: cleanTitle(name), mtime: r.mtime });
      continue;
    }
    const meta = await endsMeta(r.path, next);
    if (ctx.historyHide.some((h) => (meta.cwd || "").startsWith(h))) continue;
    if (!isChat(r.sessionId, meta.entry, ctx) && !titles[r.sessionId]) continue;
    // filed by where it worked: counted behind this, used from the next scan
    if (!circlesOfChats(ctx).get(r.sessionId)) workOfClosed(ctx).later(r.sessionId, r.path, defs, homes, RECOUNT_MS);
    const circle = await circleFor(r.sessionId);
    const title = pickTitle(r.sessionId, meta, titles, autoTitles);
    if (!title) continue;
    const label = mapLabel({ id: r.sessionId, provider: chatProvider(r.sessionId), meta, titles, autos: autoTitles, title: cleanTitle(title), agent: agents[r.sessionId], typed: typed.has(r.sessionId) });
    const n = (count.get(circle) ?? 0) + 1;
    count.set(circle, n);
    all.push({ id: r.sessionId, circle, title: label, mtime: r.mtime });
    if (n <= PAST_KEPT) out.push({ id: r.sessionId, circle, title: label, mtime: r.mtime });
  }
  endsRead = next; // only what this scan looked at is kept
  return { chats: out, total: count, all };
}
// `wait`: how long a caller with nothing yet waits for the first scan (seconds on a cold start); the next poll has it.
async function pastChats(ctx: AppCtx, now: number, wait = Infinity): Promise<Past> {
  const key = `${ctx.dataDir} ${ctx.mcpFile}`;
  const k = pastCache.get(key) ?? { at: 0, asked: Date.now(), busy: null, past: null };
  pastCache.set(key, k);
  if (!k.busy && (!k.past || now - k.at > PAST_TTL)) {
    k.busy = new Promise<void>((go) => setTimeout(go, 0)).then(() => scanPast(ctx)).then((past) => { k.past = past; k.at = now; }).catch((e) => console.error("[chat-map] past chats not read:", e)).finally(() => { k.busy = null; });
  }
  const left = wait === Infinity ? wait : k.asked + wait - Date.now(); // a poll waits only for the first picture
  if (!k.past && k.busy && left > 0) await (left === Infinity ? k.busy : Promise.race([k.busy, new Promise((done) => setTimeout(done, left))]));
  return k.past ?? { chats: [], total: new Map(), all: [] };
}
// What POST /app/api/start needs for a chat started in a circle; null: no such circle.
export async function circleStart(ctx: AppCtx, wanted: string): Promise<{ id: string; cwd: string; block: string } | null> {
  const paths = circlePaths(ctx.circles), defs = readRoots(paths.roots);
  const info = circleInfo(wanted, defs, ctx.defaultCwd);
  if (!info) return null;
  try { if (!statSync(info.root).isDirectory()) return null; }
  catch (e) { console.error(`[circles] root of ${wanted}: ${info.root}`, (e as Error).message); return null; }
  const notes = (readNotes(paths.memory, defs).get(info.id) ?? []).map((n) => join(paths.memory, n.file));
  const index = join(paths.memory, "MEMORY.md");
  const rules = (defs.find((d) => d.id === info.id)?.rules ?? []).filter((f) => existsSync(f));
  const chats = (await pastChats(ctx, Date.now())).chats.filter((c) => c.circle === info.id).slice(0, 8).map((c) => c.title);
  return { id: info.id, cwd: info.root, block: circleContext({ name: info.name, root: info.root, rules, notes, index: existsSync(index) ? index : null, chats }) };
}
// #endregion

const scanned = chatScan(), repos = repoStore(), inner = innerStore(), projectIcons = projectIconStore();
// The project circles of each user's last map, with their roots (null: no folder of its own). The icon routes
// and the chat's look tool answer for these only.
const mapProjects = new WeakMap<AppCtx, Map<string, string | null>>();
// findTranscript looks through every project folder; the map asks for each of its chats at every poll.
const transcripts = new Map<string, { at: number; found: ReturnType<typeof findTranscript> }>();
const MISS_MS = 10_000;
function transcriptOf(ctx: AppCtx, id: string): ReturnType<typeof findTranscript> {
  const key = `${ctx.dataDir} ${id}`, hit = transcripts.get(key);
  if (hit && (hit.found ? existsSync(hit.found.path) : Date.now() - hit.at < MISS_MS)) return hit.found;
  const found = findTranscript(ctx, id);
  if (transcripts.size >= MAP_PATHS_MAX) transcripts.clear();
  transcripts.set(key, { at: Date.now(), found });
  return found;
}
// When a chat was first asked for: a poll waits for its transcript only then, later reads go on behind it.
const firstScans = new Map<string, number>();
function firstLook(key: string): boolean {
  if (firstScans.size >= MAP_PATHS_MAX) firstScans.clear();
  const at = firstScans.get(key);
  if (at === undefined) firstScans.set(key, Date.now());
  return at === undefined || Date.now() - at < ARTIFACT_WAIT;
}
const hostStores = new WeakMap<AppCtx, ReturnType<typeof machineStore>>();
const hostStore = (ctx: AppCtx) => {
  let s = hostStores.get(ctx);
  if (!s) hostStores.set(ctx, (s = machineStore(ctx.hosts, { sessionsDir: join(ctx.claudeDir, "sessions") })));
  return s;
};
const HOST_WAIT = 800;
const REPO_WAIT = 800; // a first read of a repository goes on behind the poll
const ARTIFACT_WAIT = 800, ARTIFACT_DIM_MS = 24 * 60 * 60_000; // a first read of long chats goes on behind the poll
const stackRows = new WeakMap<AppCtx, Map<string, StackItem[]>>(); // of the last map built
// Every member of one stack, newest first; null: no such stack. Builds the map where the last one is old.
export async function chatMapStack(ctx: AppCtx, id: string): Promise<StackItem[] | null> {
  await chatMapBody(ctx, false, "");
  return stackRows.get(ctx)?.get(id) ?? null;
}
const mapRepos = new WeakMap<AppCtx, Map<string, RepoState>>(); // hub -> repository, of the last map built
// Every branch and past chat by name, from what the last map was built of. Builds one only where none was.
export async function mapSearch(ctx: AppCtx, query: string): Promise<SearchHit[]> {
  if (!query.trim()) return [];
  if (!mapRepos.has(ctx)) await chatMapBody(ctx, false, "");
  const past = pastCache.get(`${ctx.dataDir} ${ctx.mcpFile}`)?.past ?? await pastChats(ctx, Date.now());
  const items: SearchHit[] = [];
  for (const [hub, repo] of mapRepos.get(ctx) ?? []) {
    const key = hub.slice(hub.indexOf(":") + 1), at = new Map(repo.branches.map((b) => [b.name, b.at]));
    for (const name of new Set([...at.keys(), ...repo.worktrees.map(treeName)])) items.push({ id: `branch:${key}:${name}`, kind: "branch", label: name, group: hub, at: at.get(name) ?? 0 });
  }
  for (const c of past.all) if (!get(c.id)) items.push({ id: c.id, kind: "past-chat", label: c.title, group: c.circle ? hubId(c.circle) : "", at: Math.round(c.mtime) });
  return searchByName(items, query);
}
export const chatArtifact = (chat: string, key: string) => scanned.list(chat).find((m) => m.key === key)?.artifact ?? null;
export type ChatMapSources = {
  rows?: ChatRow[]; // the open chats
  edges?: Traffic[];
  records?: Record<string, string>; // chat -> circle, over claude-app-circles.json
  tail?: (id: string, lines: number) => ChatTail | null;
  hosts?: Snapshot | null; // over the probes; null: no machines on the map
};
const PHASE_LABELS: Record<string, string> = { starting: "Starting", waiting: "Sent", thinking: "Thinking", writing: "Writing", tool: "Tool", retrying: "Retrying", limited: "Rate limited", compacting: "Compacting" };
// What a chat is called on the map: its title as the sidebar shows it. A spawned worker that has no title of
// its own, only the first words of its brief, goes by its agent name unless a person writes to it.
function mapLabel(o: { id: string; provider: string; meta: ConvMeta | null; titles: Record<string, string>; autos: Record<string, string>; title: string; agent?: string; typed: boolean }): string {
  const { id, meta } = o;
  const own = o.titles[id] || (o.provider === "claude" ? meta?.aiTitle || o.autos[id] || meta?.title : o.autos[id] || meta?.aiTitle || meta?.title);
  if (own) return cleanTitle(own);
  if (o.agent && !o.typed) return o.agent;
  return shortTitle(o.title) || o.title;
}
// The model's family as the small label under a chat's name: "Opus", "Fable".
const familyLabel = (model: string) => familyOf(model).replace(/\b[a-z]/g, (c) => c.toUpperCase());
const hubId = (circle: string) => `project:${circle}`;
const ARTIFACT_LABELS: Record<string, string> = { ...UNTITLED, react: "Component" };
// The map's objects, links and events (app/map-model.ts): a project per circle, its chats and notes.
export async function chatMap(ctx: AppCtx, now = Date.now(), from: ChatMapSources = {}, tails = false, asked = ""): Promise<MapData> { // asked: a chat to show even if it is old
  const rows = new Map((from.rows ?? await chatRows(ctx)).map((r) => [r.id, r]));
  const edges = from.edges ?? recentTraffic(now - MAP_WINDOW_MS);
  const names = { ...chosenNames(ctx), ...loadSpawned(ctx) };
  const ids = new Set([...rows.keys(), ...edges.flatMap((e) => [e.from, e.to])]);
  if (asked && !ids.has(asked) && transcriptOf(ctx, asked)) ids.add(asked);
  // one with a notice or a question nobody has seen is a chat of its own while it has it, not one of "Past chats"
  for (const n of appNotices()?.since(0).notices ?? []) if (!n.seen && !ids.has(n.chat) && transcriptOf(ctx, n.chat)) ids.add(n.chat);
  for (const id of ids) { // a Set also visits what is added on the way: the whole chain above
    const p = parentOf(id);
    if (p && !ids.has(p) && (names[p] || transcriptOf(ctx, p))) ids.add(p);
  }
  // machines, containers and processes are the owner's to turn on (config.json `machines`/`devices`)
  const store_ = from.hosts === undefined && ctx.claudeDir && (ctx.hosts?.machines || ctx.hosts?.devices) ? hostStore(ctx) : null;
  // who holds a device or waits for it is on the map, open or not; by id, also where the file has a name
  const chatRef = (ref: string): string => [...rows.values()].find((r) => r.name === ref)?.id ?? savedId(ctx, ref) ?? ref;
  const hostsNow = (): Snapshot | null => { const s = from.hosts === undefined ? store_?.peek() ?? null : from.hosts; return s && resolveChats(s, chatRef); };
  for (const d of hostsNow()?.states?.values() ?? []) {
    for (const id of [d.holder, ...d.queue]) if (id && !ids.has(id) && transcriptOf(ctx, id)) ids.add(id);
  }
  const traffic = new Map<string, number>();
  for (const e of edges) for (const id of [e.from, e.to]) traffic.set(id, (traffic.get(id) ?? 0) + 1);
  const titles = await loadTitles(ctx.titlesFile), autoTitles = await loadAutoTitles(ctx.autoTitlesFile);
  await loadModelChoices(join(dirname(ctx.mcpFile), "claude-app-models.json"));
  const store = typedChats(ctx);
  const paths = circlePaths(ctx.circles), defs = readRoots(paths.roots);
  const tail = from.tail ?? ((id: string, lines: number) => get(id)?.tail(lines) ?? null);
  const weigh = (o: Stacked): MapObject => ({ ...o, weight: o.weight ?? weightOf({ status: o.status as MapObject["status"], direct: o.direct, idleMs: o.at === undefined ? 0 : now - o.at, events: traffic.get(o.id) }) }) as MapObject;
  const scans: Promise<void>[] = [];
  const chats = await Promise.all([...ids].map(async (id): Promise<{ object: MapObject; circle: string; named: Omit<Parameters<typeof mapLabel>[0], "typed"> }> => {
    const row = rows.get(id), found = transcriptOf(ctx, id);
    if (found) {
      const counted = circlesOfChats(ctx).get(id) ? undefined : workOfClosed(ctx).now(id, found.path, defs, circleHomes(ctx));
      const reading = Promise.all([scanned.scan(id, found.path), store.scan(id, found.path), counted]).then(() => {});
      if (firstLook(found.path)) scans.push(reading);
    }
    // last activity as the conversations list has it: the page marks a result nobody has read with it
    let at: number | undefined;
    if (found) try { const st = statSync(found.path); at = Date.now() - st.mtimeMs < RECENT_MS ? await lastActivityMs(found.path, st.size, st.mtimeMs) : st.mtimeMs; }
    catch (e) { console.error(`[chat-map] activity not read: ${found.path}`, (e as Error).message); }
    const provider = row?.provider ?? chatProvider(id);
    const name = row?.name ?? names[id] ?? `${provider}-${id.slice(0, 8)}`;
    const meta = found ? await convMeta(found.path) : null;
    const title = row?.title ?? cleanTitle((meta ? pickTitle(id, meta, titles, autoTitles, provider) : titles[id]) ?? name);
    const model = row ? row.model : modelChoices?.[id] ?? (found ? closedModel(found.path) : "");
    const lines = row && tails ? tail(id, TAIL_LINES) : null, phase = lines ? PHASE_LABELS[lines.phase] : undefined;
    return { circle: HOME_ID, named: { id, provider, meta, titles, autos: autoTitles, title, agent: names[id] }, object: weigh({
      id, kind: "chat", label: title, icon: provider, ...(model ? { sub: familyLabel(model) } : {}),
      status: row?.waiting ? "waiting" : row?.busy ? "busy" : row ? "idle" : "off",
      open: { chat: id }, ...(store.has(id) ? { direct: true } : {}), ...(at ? { at } : {}),
      ...(lines ? { detail: { lines: lines.lines, ...(lines.ops?.some(Boolean) ? { ops: lines.ops } : {}), ...(phase ? { rows: [{ label: phase, value: lines.detail }] } : {}) } } : {}),
    }) };
  }));
  const objects = chats.map((c) => c.object);
  // the subagents of the open chats
  const running: string[] = [];
  for (const id of rows.keys()) {
    const found = transcriptOf(ctx, id);
    if (!found) continue;
    running.push(id);
    const first = inner.read(id, found.path);
    if (first && firstLook(`inner ${found.path}`)) scans.push(first);
  }
  const resolving = wantFolders(ctx, [...rows.values()].map((r) => r.cwd));
  if (resolving) scans.push(resolving);
  if (scans.length) await Promise.race([Promise.all(scans), new Promise((done) => setTimeout(done, ARTIFACT_WAIT))]);
  // filed once the transcripts are read: where a chat worked is in them
  const circleFor = circleResolver(ctx, defs, (id) => rows.get(id)?.cwd, from.records);
  for (const c of chats) { c.circle = await circleFor(c.object.id); c.object.group = hubId(c.circle); c.object.label = mapLabel({ ...c.named, typed: store.has(c.object.id) }); }
  const read = chats.find((c) => c.object.id === asked)?.object.group; // the project being read
  if (tails && read) for (const { object } of chats) {
    const lines = object.group === read && rows.has(object.id) ? tail(object.id, TAIL_FULL) : null;
    if (lines) object.detail = { ...object.detail, lines: lines.lines, ...(lines.ops?.some(Boolean) ? { ops: lines.ops } : {}) };
  }
  for (const { object } of chats) if (!object.direct && store.has(object.id)) Object.assign(object, weigh({ ...object, direct: true, weight: undefined }));
  // each is drawn as a chat, in its parent's project, wired to its parent
  const agents = running.flatMap((chat) => inner.list(chat, now).map((a) => ({ ...a, chat, id: `sub:${chat}:${a.agent}` })));
  const spawnLinks: MapLink[] = [], spoke: MapData["events"] = [];
  for (const a of agents) {
    const parent = objects.find((o) => o.id === a.chat)!, ended = a.endedAt !== undefined;
    const kept = read && parent.group === read ? TAIL_FULL : TAIL_LINES, ops = a.ops.slice(-kept);
    objects.push(weigh({
      id: a.id, kind: "chat", label: a.label, icon: parent.icon, ...(a.model ? { sub: familyLabel(a.model) } : {}), group: parent.group,
      status: ended ? "off" : "busy", inner: true, open: { chat: a.chat, spawned: a.key }, at: a.at, ...(ended ? { dim: true } : {}),
      ...(tails ? { detail: { lines: a.lines.slice(-kept), ...(ops.some(Boolean) ? { ops } : {}) } } : {}),
    }));
    spawnLinks.push({ from: a.chat, to: a.id, kind: "parent" });
    spoke.push({ ts: a.startedAt, from: a.chat, to: a.id, kind: "message" }, ...(ended ? [{ ts: a.endedAt!, from: a.id, to: a.chat, kind: "message" }] : []));
  }
  const writes = chats.flatMap(({ object: chat }) => scanned.list(chat.id).map((m) => {
    const id = `art:${chat.id}:${m.key}`;
    objects.push(weigh({ id, kind: "artifact", label: m.artifact.title, sub: ARTIFACT_LABELS[m.artifact.kind], group: chat.group, at: m.at, ...(now - m.at > ARTIFACT_DIM_MS ? { dim: true } : {}), open: { chat: chat.id, artifact: m.key } }));
    return { ts: m.at, from: chat.id, to: id, kind: "write" };
  }));
  const past = new Map<string, PastChat[]>(), circles = new Set([...defs.map((d) => d.id), HOME_ID, ...chats.map((c) => c.circle)]);
  const closed = await pastChats(ctx, now, PAST_WAIT), total = new Map(closed.total);
  for (const c of closed.chats) {
    if (ids.has(c.id)) total.set(c.circle, total.get(c.circle)! - 1); // open or talking: a chat of its own
    else { const list = past.get(c.circle); if (list) list.push(c); else past.set(c.circle, [c]); }
  }
  for (const [circle, list] of past) {
    circles.add(circle);
    for (const c of list.slice(0, PAST_SHOWN)) objects.push(weigh({ id: c.id, kind: "past-chat", label: c.title, icon: chatProvider(c.id), group: hubId(circle), status: "off", dim: true, open: { chat: c.id }, ...(store.has(c.id) ? { direct: true } : {}), at: c.mtime }));
    const rest = list.slice(PAST_SHOWN);
    if (rest.length) objects.push(weigh({ id: `past:${circle}`, kind: "past-stack", label: "Past chats", group: hubId(circle), dim: true, ...stackOf(rest.map((c) => ({ id: c.id, label: c.title, at: Math.round(c.mtime), open: { chat: c.id } })), total.get(circle)! - PAST_SHOWN) }));
  }
  // one hub per repository: the first circle whose root is in it, listed projects before folders
  const wanted = [...circles].filter((c) => c !== HOME_ID).sort((a, b) => Number(a.startsWith("dir:")) - Number(b.startsWith("dir:")))
    .flatMap((circle) => { const info = circleInfo(circle, defs, ctx.defaultCwd); return info ? [{ circle, root: info.root }] : []; });
  const reads = wanted.map((w) => ({ ...w, done: repos.read(w.root).done }));
  await Promise.race([Promise.all(reads.map((r) => r.done)), new Promise((done) => setTimeout(done, REPO_WAIT))]);
  const byHub = new Map<string, RepoState>(), seen = new Set<string>();
  for (const r of reads) {
    const state = repos.peek(r.root);
    if (state && !seen.has(state.common)) { seen.add(state.common); byHub.set(hubId(r.circle), state); }
  }
  mapRepos.set(ctx, byHub);
  const git = repoMap(byHub, [...chats.map((c) => ({ id: c.object.id, cwd: rows.get(c.object.id)?.cwd, touches: scanned.touches(c.object.id) })), ...agents.map((a) => ({ id: a.id, cwd: a.cwd ?? undefined, touches: a.touches }))], now, MAP_WINDOW_MS);
  objects.push(...git.objects.map(weigh));
  const notes = recentNotes(paths.memory, defs);
  for (const circle of circles) {
    const list = notes.get(circle) ?? [], rest = list.slice(NOTES_SHOWN);
    for (const n of list.slice(0, NOTES_SHOWN)) objects.push(weigh({ id: `note:${n.file}`, kind: "note", label: n.label, group: hubId(circle), dim: true, ...(n.description ? { detail: { rows: [{ label: n.label, value: n.description }] } } : {}) }));
    // drawn as the branch stack is: a window of names in the files layer
    // a note is opened by nothing of its own: its id carries its file
    if (rest.length) objects.push(weigh({ id: `notes:${circle}`, kind: "branch-stack", label: "Notes", group: hubId(circle), dim: true, ...stackOf(rest.map((n) => ({ id: `note:${n.file}`, label: n.label, at: n.at, ...(n.description ? { sub: n.description.slice(0, 80) } : {}) }))) }));
  }
  const hosted: MapLink[] = [];
  const probing = store_?.read().done;
  if (probing) await Promise.race([probing, new Promise((done) => setTimeout(done, HOST_WAIT))]);
  const snap = hostsNow();
  if (snap) {
    // every root of a listed project (a worktree folder is one), and the folder of a folder's own circle
    const roots = [...circles].flatMap((c) => {
      const all = c === HOME_ID ? [] : defs.find((d) => d.id === c)?.roots ?? [circleInfo(c, defs, ctx.defaultCwd)?.root ?? ""];
      return all.filter(Boolean).map((root) => ({ hub: hubId(c), root }));
    });
    const labels = new Map(objects.filter((o) => o.kind === "chat").map((o) => [o.id, o.label]));
    const found = machineMap(snap, store_?.devices ?? [], roots, ids, (id) => labels.get(id) ?? names[id]);
    hosted.push(...found.links);
    const inside = new Map<string, number>();
    for (const o of found.objects) if (o.group) inside.set(o.group, (inside.get(o.group) ?? 0) + 1);
    objects.push(...found.objects.map((o) => (o.group ? weigh(o) : { ...o, weight: weightOf({ status: o.status, members: inside.get(o.id) }) })));
  }
  // live widget cards: placed under their project hub, linked from their chat when that chat is on the map
  const liveCards = readCardsForMap(cardsFile(ctx), now);
  if (liveCards.length) {
    const mapTitles = new Map(objects.filter((o) => o.kind === "chat" || o.kind === "past-chat").map((o) => [o.id, o.label]));
    const resolved = new Map<string, Promise<string>>();
    const titleOf = (id: string) => {
      const known = mapTitles.get(id);
      if (known) return Promise.resolve(known);
      let p = resolved.get(id);
      if (!p) { p = cardChatTitle(ctx, id); resolved.set(id, p); }
      return p;
    };
    for (const c of liveCards) {
      const circle = dirLinks.same(c.project.startsWith("project:") ? c.project.slice(8) : c.project, defs, circleHomes(ctx));
      circles.add(circle);
      const full: Card = { ...c, chatTitle: await titleOf(c.chat) };
      objects.push(cardMapObject(full, hubId(circle)));
    }
  }
  const chatNodes = new Set(objects.filter((o) => o.kind === "chat" || o.kind === "past-chat").map((o) => o.id));
  const links: MapLink[] = [...objects.filter((o) => o.group).map((o) => ({ from: o.group!, to: o.id, kind: "member" })), ...git.links, ...hosted, ...spawnLinks];
  for (const o of objects) {
    if (o.kind === "artifact") { links.push({ from: o.open!.chat, to: o.id, kind: "made" }); continue; }
    if (o.kind === "card") { if (o.open?.chat && chatNodes.has(o.open.chat)) links.push({ from: o.open.chat, to: o.id, kind: "card" }); continue; }
    const p = o.open ? parentOf(o.id) : null;
    if (p && p !== o.id && ids.has(p)) links.push({ from: p, to: o.id, kind: "parent" });
  }
  const members = new Map<string, number>();
  for (const o of objects) if (o.group && !o.dim) members.set(o.group, (members.get(o.group) ?? 0) + 1);
  const iconsOverrideFile = iconsFile(ctx), looks = await loadLooks(iconsOverrideFile), shown = new Map<string, string | null>();
  mapProjects.set(ctx, shown);
  if (iconsOverrideFile) await projectIcons.restore(projectIconsFoundFile(iconsOverrideFile));
  for (const circle of circles) {
    const id = hubId(circle); // a recorded circle whose project left the list keeps its id as name
    const info = circleInfo(circle, defs, ctx.defaultCwd);
    // a project whose folders are gone falls back to the home folder, whose icon is not the project's
    const root = circle === HOME_ID || info?.root === ctx.defaultCwd ? null : info?.root ?? null;
    shown.set(circle, root);
    const customIcon = projectIconFields(projectIcons, looks, iconsOverrideFile, circle, root);
    objects.push({ id, kind: "project", label: info?.name ?? circle, weight: weightOf({ members: members.get(id) }), ...customIcon });
  }
  const there = new Set(objects.map((o) => o.id));
  const full = new Map<string, StackItem[]>();
  for (const o of objects as Stacked[]) if (o.items) { full.set(o.id, o.items); o.items = o.items.slice(0, STACK_LINES); }
  stackRows.set(ctx, full);
  const sent: MapEvent[] = edges.map(({ ts, from: a, to: b, kind }) => ({ ts, from: a, to: b, kind }));
  sent.push(...(snap?.locks ?? []).filter((e) => e.ts >= now - MAP_WINDOW_MS && there.has(e.from) && there.has(e.to)));
  return { objects, links, events: [...sent, ...thin([...spoke, ...writes, ...git.events].filter((w) => w.ts >= now - MAP_WINDOW_MS))], now };
}
// Every open page polls: those that ask alike within MAP_TTL_MS, or while one is being built, get one answer.
// the map's places are kept beside the read marks: one file per user (map-places.ts)
const placesFile = (ctx: AppCtx): string => join(dirname(ctx.readsFile), "claude-app-map-places.json");
const iconsFile = (ctx: AppCtx): string => (ctx.readsFile || ctx.mcpFile ? projectIconsFile(ctx.readsFile || ctx.mcpFile) : "");
// The projects a chat can name: those on the user's last map, the listed ones, and Home.
function knownProjects(ctx: AppCtx, defs: CircleDef[]): KnownProject[] {
  const ids = new Set<string>([HOME_ID, ...defs.map((d) => d.id), ...(mapProjects.get(ctx)?.keys() ?? [])]);
  return [...ids].map((id) => {
    const def = defs.find((d) => d.id === id);
    const label = id === HOME_ID || id.startsWith("dir:") ? circleInfo(id, defs, ctx.defaultCwd)?.name ?? id : id;
    const folders = def ? def.roots.map((r) => basename(r)) : id.startsWith("dir:") ? [basename(id.slice(4))] : [];
    return { id, label, folders };
  });
}
const cardsFile = (ctx: AppCtx): string => join(dirname(ctx.readsFile || ctx.mcpFile), "claude-app-cards.json");

const CARD_WEIGHT: Record<CardImportance, number> = { 1: 0.25, 2: 0.6, 3: 1 };
type CardMapObject = MapObject & { card: MapCard };

function cardSummary(c: StoredCard): string | undefined {
  const u = c.unit ? ` ${c.unit}` : "";
  if (c.kind === "progress" && c.value !== undefined && c.max !== undefined) return `${c.value}/${c.max}${u}`;
  if ((c.kind === "number" || c.kind === "series") && c.value !== undefined) return `${c.value}${u}`;
  if (c.text) return c.text.slice(0, 80);
  return undefined;
}

function cardMapObject(c: Card, group: string): CardMapObject {
  const rows: { label: string; value: string }[] = [];
  const sub = cardSummary(c);
  if (c.text) rows.push({ label: "Status", value: c.text });
  if (c.value !== undefined) {
    const val = c.max !== undefined ? `${c.value}/${c.max}` : String(c.value);
    rows.push({ label: "Value", value: c.unit ? `${val} ${c.unit}` : val });
  }
  if (c.tone) rows.push({ label: "Tone", value: c.tone });
  const load = c.kind === "progress" && c.value !== undefined && c.max !== undefined && c.max > 0
    ? Math.max(0, Math.min(1, c.value / c.max))
    : undefined;
  return {
    id: `card:${c.id}`,
    kind: "card",
    label: c.title,
    ...(sub ? { sub } : {}),
    group,
    weight: CARD_WEIGHT[c.importance],
    ...(load !== undefined ? { load } : {}),
    at: c.at,
    until: c.until,
    open: { chat: c.chat },
    ...(rows.length ? { detail: { rows } } : {}),
    card: toMapCard(c),
  };
}

export async function cardProject(ctx: AppCtx, chatId: string): Promise<string> {
  try {
    const paths = circlePaths(ctx.circles);
    const defs = readRoots(paths.roots);
    const live = get(chatId);
    const resolveCircle = circleResolver(ctx, defs, (id) => (id === chatId && live ? live.cwd : get(id)?.cwd));
    return hubId(await resolveCircle(chatId));
  } catch (e) {
    console.error("[cards] project not resolved:", chatId, e);
    return hubId(HOME_ID);
  }
}

async function cardChatTitle(ctx: AppCtx, id: string): Promise<string> {
  try {
    const c = get(id);
    if (c) return await chatTitle(ctx, c);
    const found = findTranscript(ctx, id);
    const meta: ConvMeta = found ? await convMeta(found.path) : { title: null, cwd: null };
    const [titles, autoTitles] = await Promise.all([
      ctx.titlesFile ? loadTitles(ctx.titlesFile) : Promise.resolve<Record<string, string>>({}),
      ctx.autoTitlesFile ? loadAutoTitles(ctx.autoTitlesFile) : Promise.resolve<Record<string, string>>({}),
    ]);
    const title = pickTitle(id, meta, titles, autoTitles) ?? loadSpawned(ctx)[id] ?? chosenNames(ctx)[id] ?? "Chat";
    return cleanTitle(title);
  } catch (e) {
    console.error("[cards] title not read:", id, e);
    return loadSpawned(ctx)[id] ?? "Chat";
  }
}
// The shared places ride on the poll when the page has another version of them.
export function withPlaces(file: string, body: string, have: number): string {
  try {
    const p = readMapPlaces(file);
    return p.v === have ? body : `${body.slice(0, -1)},"shared":${JSON.stringify(p)}}`;
  } catch (e) { console.error("[map-places]", e); return body; }
}
const MAP_TTL_MS = 1000, MAP_KEYS = 8;
type Poll = { at: number; body: string; busy: Promise<string> | null };
const polls = new WeakMap<AppCtx, Map<string, Poll>>();
export function chatMapBody(ctx: AppCtx, tails: boolean, focus: string, build: () => Promise<MapData> = () => chatMap(ctx, Date.now(), {}, tails, focus)): Promise<string> {
  let mine = polls.get(ctx);
  if (!mine) polls.set(ctx, (mine = new Map()));
  const key = `${tails ? 1 : 0} ${focus}`, k = mine.get(key) ?? { at: 0, body: "", busy: null };
  if (k.busy) return k.busy;
  if (k.body && Date.now() - k.at < MAP_TTL_MS) return Promise.resolve(k.body);
  mine.delete(key);
  mine.set(key, k);
  for (const [old, p] of mine) { if (mine.size <= MAP_KEYS) break; if (!p.busy) mine.delete(old); }
  return (k.busy = build().then((map) => { ok("chat-map", "poll"); k.at = Date.now();
    if (ctx.readsFile) try { seenOnMap(placesFile(ctx), map.objects.map((o) => (o.group ? `${o.group}/${o.id}` : o.id))); } catch (e) { console.error("[map-places]", e); }
    return (k.body = JSON.stringify(map)); })
    .catch((e) => { // the page keeps the last picture, else an empty one
      failed("chat-map", "poll", (e as Error).stack ?? (e as Error).message);
      return k.body || JSON.stringify({ objects: [], links: [], events: [], now: Date.now() } satisfies MapData);
    }).finally(() => { k.busy = null; }));
}
// The first list of chats and the first map read hundreds of MB of transcripts. Done once at server start,
// the first page that asks finds them read.
export async function warmApp(ctx: AppCtx): Promise<void> {
  const from = Date.now();
  useSavedReads(ctx);
  await Promise.all([conversationPage(ctx, 0, 40), chatMapBody(ctx, false, "")]); // a file both want is read once
  console.log(`[warm] chat list and map read in ${Date.now() - from} ms`);
}
// #endregion
async function chatModels(ctx: AppCtx): Promise<ChatModel[]> {
  let claude: { id: string; label: string }[] = await getSupportedModels();
  if (!claude.length) claude = ctx.models;
  const out: ChatModel[] = [...claude, ...ctx.moreModels].map((m) => ({ id: m.id, label: m.label, provider: "claude" }));
  for (const m of (await providerModels(planHomes)).models) {
    if (m.efforts?.length) for (const e of m.efforts) out.push({ id: e.model, label: `${m.label} (${e.label})`, provider: m.provider });
    else out.push({ id: m.id, label: m.label, provider: m.provider });
  }
  return out.filter((m, i) => out.findIndex((x) => x.id === m.id) === i);
}
// The id that runs a model: a provider's row id ("gemini-helium") stands for its default effort level.
export async function runnableModel(id: string): Promise<string | null> {
  const provider = providerForModel(id)?.spec.id;
  if (!provider) return id;
  const rows = (await providerModels(planHomes, 10_000)).models.filter((m) => m.provider === provider);
  if (!rows.length) return id; // no login to ask: the plan check answers
  for (const m of rows) {
    if (m.efforts?.some((e) => e.model === id)) return id;
    if (m.id === id) return (m.efforts?.find((e) => e.id === m.effort) ?? m.efforts?.[0])?.model ?? id;
  }
  return null;
}
// The id that runs a model a chat named, or null.
async function knownModel(ctx: AppCtx, id: string): Promise<string | null> {
  if (providerForModel(id)) return runnableModel(id);
  if ([...ctx.models, ...ctx.moreModels].some((m) => m.id === id)) return id;
  await getSupportedModels();
  return probedModel(id) ? id : null;
}
async function spawnForChat(ctx: AppCtx, o: SpawnRequest): Promise<{ id: string; name: string } | { error: string }> {
  const model = await knownModel(ctx, o.model.trim());
  if (!model) return { error: `Unknown model: ${o.model}` };
  try { if (!statSync(o.cwd).isDirectory()) return { error: `Not a directory: ${o.cwd}` }; }
  catch (e) { console.error(`[chats] cwd ${o.cwd}:`, (e as Error).message); return { error: `Not a directory: ${o.cwd}` }; }
  const provider = providerForModel(model)?.spec.id ?? "claude";
  if (o.effort && provider !== "claude") return { error: "Effort not supported for this model" };
  const refused = messageRefusal(provider, model, o.plan);
  if (refused) return { error: refused.body.error };
  return startSpawned(ctx, { prompt: o.prompt, head: o.head, cwd: o.cwd, name: o.name, model, plan: o.plan, effort: o.effort, fromChat: true });
}
// #region switch_chat: a chat's plan, model and effort, open or saved
const savedId = (ctx: AppCtx, ref: string): string | null =>
  Object.entries({ ...loadSpawned(ctx), ...chosenNames(ctx) }).filter(([, name]) => name === ref).at(-1)?.[0]
    ?? (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref) ? ref : null);
const chatPlans = (provider: string): ChatPlan[] => [...(hasShared(provider) ? [{ id: "shared", name: "Shared" }] : []), ...plansOf(provider).map((p) => ({ id: p.id, name: p.name }))];
async function switchTarget(ctx: AppCtx, ref: string): Promise<SwitchTarget | null> {
  const id = get(ref)?.id ?? savedId(ctx, ref), c = id ? get(id) : undefined;
  if (c && !c.isClosed()) return { id: c.id, name: chatName(c), provider: c.providerId(), plan: c.usable(c.planChoice), model: c.model ?? "", effort: c.effort ?? "auto" };
  if (!id || !findTranscript(ctx, id)) return null;
  const provider = chatProvider(id);
  // by its name also when it was asked for by id: the person's words name a chat, never its id
  const name = loadSpawned(ctx)[id] ?? chosenNames(ctx)[id] ?? `${provider}-${id.slice(0, 8)}`;
  return { id, name, provider, plan: chatPlan(provider, planChoices[id]), model: (await loadModelChoices(modelChoicesFile))[id] ?? (provider === "claude" ? unpickedModel(ctx, id) : ""), effort: effortChoice(id) ?? "auto" };
}
async function switchChat(ctx: AppCtx, t: SwitchTarget, o: SwitchPicks): Promise<string | null> {
  if (o.effort && t.provider !== "claude") return "Effort not supported for this model";
  const refused = messageRefusal(t.provider, o.model ?? t.model, o.plan ?? t.plan); // a spent ration on the target
  if (refused) return refused.body.error;
  const c = get(t.id);
  if (c && !c.isClosed()) { await c.switchTo(o); return null; }
  await c?.switchTo({ ...o, next: undefined }); // closed but still held here: a message reopens this one
  if (o.plan) savePlanChoice(t.id, o.plan);
  if (o.effort) saveEffortChoice(t.id, asEffort(o.effort));
  if (o.model) saveModelChoice(t.id, o.model);
  if (!o.next) return null;
  const woken = await wakeForChat(ctx, t.id, () => o.next!, false);
  return !woken ? `No chat "${t.name}"` : "error" in woken ? woken.error : null;
}
async function saidTo(ctx: AppCtx, c: Conversation): Promise<Said[]> {
  return saidOf(ctx, c.id);
}
async function saidOf(ctx: AppCtx, id: string): Promise<Said[]> {
  const found = findTranscript(ctx, id);
  return [...(found ? await saidIn(found.path) : []), ...(get(id)?.said ?? [])];
}
// #endregion
// A message to a chat that is not open: resumed as a typed message resumes it (/app/api/start).
async function wakeForChat(ctx: AppCtx, ref: string, compose: (id: string) => string, fromChat = true): Promise<{ conv: Conversation } | { error: string } | null> {
  const id = savedId(ctx, ref);
  const found = id ? findTranscript(ctx, id) : null;
  if (!id || !found) return null;
  const held = sessionHolders(id);
  if (held.length) return { error: heldMessage(held[0]) };
  const provider = providerForSession(id)?.spec.id ?? "claude";
  const [meta, choices] = [await convMeta(found.path), await loadModelChoices(modelChoicesFile)];
  const model = choices[id], refused = messageRefusal(provider, model ?? "", planChoices[id]);
  if (refused) return { error: refused.body.error };
  const open = get(id); // reopened by someone else meanwhile
  if (open) { open.send(compose(id), undefined, false, undefined, fromChat); return { conv: open }; }
  const conv = getOrCreate(id, { cwd: startCwd({ resume: true, transcriptCwd: meta.cwd || null, defaultCwd: ctx.defaultCwd }), model, plan: planChoices[id], effort: effortChoice(id), resume: id, spawnName: loadSpawned(ctx)[id], notifier: ctx.notifyAsk, mcpFile: ctx.mcpFile });
  const text = compose(id);
  tlog("accept", { route: "chat-message", conv: id, chars: text.length, mode: "resume" });
  void conv.run(text, undefined, false, fromChat);
  return { conv };
}
// A trigger's text for a chat that runs no turn (self-usage.ts). null: it has it; else why not, "gone" when the chat is.
export async function tellChat(ctx: AppCtx, id: string, text: string): Promise<string | null> {
  ensureModelChoices(ctx); registerChats(ctx); // it can be the first thing after a restart
  const open = get(id);
  if (!open || open.isClosed()) { const woken = await wakeForChat(ctx, id, () => text); return !woken ? "gone" : "error" in woken ? woken.error : null; }
  const refused = messageRefusal(open.providerId(), open.model ?? "", open.planChoice);
  if (refused) return refused.body.error;
  open.send(text, undefined, false, undefined, true);
  return null;
}
// A message a person sent from the page: the messages its references point at go with it (chats.ts).
async function attachRefs(ctx: AppCtx, c: Conversation, text: string): Promise<void> {
  const id = c.id;
  registerChats(ctx);
  try {
    const block = await refQuotes(c, text);
    const cur = get(id) ?? (c.dropped ? undefined : c);
    if (cur && !cur.dropped) cur.attachRefs(text, block);
  }
  catch (e) { console.error("[quotes] references not resolved:", e); } // the message still goes
}
function registerChats(ctx: AppCtx) {
  useQuoteFile(join(dirname(ctx.mcpFile), "claude-app-quotes.jsonl"));
  setChatsHost({
    list: () => chatRows(ctx),
    open: openChats,
    chat: get,
    names: () => chosenNames(ctx),
    setName: (id, name) => {
      chosenNames(ctx)[id] = name;
      try { writeFileSync(chosenFile(ctx), JSON.stringify(chosenNames(ctx))); } catch (e) { console.error("[chat-names] write failed:", e); }
    },
    models: () => chatModels(ctx),
    spawn: (o) => spawnForChat(ctx, o),
    wake: (ref, text) => wakeForChat(ctx, ref, text),
    saidOf: (id) => saidOf(ctx, id),
    record: async (id) => { const found = findTranscript(ctx, id); return found ? chatRecord(found.path) : emptyRecord(); },
    title: (c) => chatTitle(ctx, c),
    titleOf: async (id) => {
      const open = get(id);
      if (open) return chatTitle(ctx, open);
      const found = findTranscript(ctx, id);
      return found ? pickTitle(id, await convMeta(found.path), await loadTitles(ctx.titlesFile), await loadAutoTitles(ctx.autoTitlesFile)) ?? "Chat" : null;
    },
    userName: () => { const n = hostUserName() ?? "The user"; return n[0].toUpperCase() + n.slice(1); },
    model: (id) => knownModel(ctx, id),
    providerOf: (model) => providerForModel(model)?.spec.id ?? "claude",
    plans: chatPlans,
    startPlan: (provider) => chatPlan(provider, undefined),
    target: (ref) => switchTarget(ctx, ref),
    switchTo: (t, o) => switchChat(ctx, t, o),
    said: (c) => saidTo(ctx, c),
    refusal: (c) => messageRefusal(c.providerId(), c.model ?? "", c.planChoice)?.body.error ?? null,
  });
  setProjectIconsHost({
    setLook: async (convId, cwd, args) => {
      try {
        const defs = readRoots(circlePaths(ctx.circles).roots), known = knownProjects(ctx, defs);
        let circleId: string;
        const named = args.project?.trim();
        if (named) {
          const found = resolveProject(named, known);
          if (!found) return { error: projectNotFound(named, known) };
          circleId = found;
        } else {
          const circleFor = circleResolver(ctx, defs, (id) => (id === convId ? cwd : get(id)?.cwd));
          circleId = await circleFor(convId);
        }
        const file = iconsFile(ctx);
        if (!file) return { error: "Look not saved: icons store unavailable" };
        const name = known.find((k) => k.id === circleId)?.label ?? circleId;
        if (args.clear) {
          const r = await clearProjectLook(file, circleId);
          polls.get(ctx)?.clear();
          return { ok: true, text: r.cleared ? `Cleared look for ${name}` : `No custom look set for ${name}` };
        }
        if (args.path !== undefined && args.svg !== undefined) {
          return { error: "Provide either path or svg, not both" };
        }
        if (args.path === undefined && args.svg === undefined && args.color === undefined) {
          const mapped = mapProjects.get(ctx)?.get(circleId);
          const root = mapped !== undefined ? mapped : defs.find((d) => d.id === circleId)?.roots[0] ?? (circleId.startsWith("dir:") ? circleId.slice(4) : null); // no stat: the scan has a time limit
          return { ok: true, text: `${name}\n${await describeLook(projectIcons, file, circleId, root)}` };
        }
        if (args.color !== undefined) requireColor(args.color); // refused before anything is written
        const parts: string[] = [];
        if (args.path !== undefined) {
          await setProjectIconFromPath(file, circleId, args.path, cwd || ctx.defaultCwd);
          parts.push("icon");
        } else if (args.svg !== undefined) {
          await setProjectIconSvg(file, circleId, args.svg);
          parts.push("svg icon");
        }
        if (args.color !== undefined) {
          const r = await setProjectColor(file, circleId, args.color);
          parts.push(`color ${r.color}`);
        }
        polls.get(ctx)?.clear();
        const check = args.path !== undefined || args.svg !== undefined ? ". The map checks the silhouette when it next draws it: call again with only project to read the result" : "";
        return { ok: true, text: `Updated ${name}: ${parts.join(", ")}${check}` };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    },
  });
}
// #endregion

function isChat(id: string, entry: string | null | undefined, ctx: AppCtx): boolean {
  return !entry || entry === "cli" || loadAppSessions(ctx).has(id);
}
// #endregion

// #region notices (chat-notices.ts): what this server knows of a chat for them
export async function noticeTitle(ctx: AppCtx, id: string): Promise<string> {
  const c = get(id);
  try { if (c) return await chatTitle(ctx, c); } catch (e) { console.error("[notices] title not read:", id, e); }
  return loadSpawned(ctx)[id] ?? "Chat";
}
// A worker the sidebar folds under another chat raises no notice of its own without its bell.
export async function workerChat(ctx: AppCtx, id: string): Promise<boolean> {
  return folded(!!parentOf(id) || id in loadSpawned(ctx), typedChats(ctx).has(id), (await loadFavs(ctx.favoritesFile)).has(id));
}
// #endregion

// #region favorites (starred conversations) — server-side, shared across the owner's devices
let favSet: Set<string> | null = null;
async function loadFavs(file: string): Promise<Set<string>> {
  if (favSet) return favSet;
  try { const arr = JSON.parse(await Bun.file(file).text()); favSet = new Set(Array.isArray(arr) ? arr.map(String) : []); }
  catch { favSet = new Set(); }
  return favSet;
}
async function saveFavs(file: string) { if (favSet) await Bun.write(file, JSON.stringify([...favSet])); }
// #endregion

// #region read markers (per-conversation lastRead ms) — server-side so unread state syncs across
// devices. Reading a chat on the phone clears its unread dot on the laptop, instead of every device
// keeping its own localStorage marker and lighting up phantom unreads on the others.
let readMap: Record<string, number> | null = null;
async function loadReads(file: string): Promise<Record<string, number>> {
  if (readMap) return readMap;
  try { const o = JSON.parse(await Bun.file(file).text()); readMap = o && typeof o === "object" ? o : {}; }
  catch { readMap = {}; }
  return readMap!;
}
async function saveReads(file: string) { if (readMap) await Bun.write(file, JSON.stringify(readMap)); }
// #endregion

// #region AI conversation titles — a short Haiku summary instead of the first line of the message.
// Generated once per conversation (in the background off the list path) and cached server-side so it
// syncs across devices and never regenerates. A user rename still wins over it.
const HIDDEN_TAG = HIDDEN_STRIP;
let autoTitleMap: Record<string, string> | null = null;
const titleInFlight = new Set<string>();
async function loadAutoTitles(file: string): Promise<Record<string, string>> {
  if (autoTitleMap) return autoTitleMap;
  try { const o = JSON.parse(await Bun.file(file).text()); autoTitleMap = o && typeof o === "object" ? o : {}; }
  catch { autoTitleMap = {}; }
  return autoTitleMap!;
}
async function saveAutoTitles(file: string) { if (autoTitleMap) await Bun.write(file, JSON.stringify(autoTitleMap)); }

// Effective sidebar title: a user rename wins, then the cached AI title, then the CLI summary, then
// the stripped first line. Never null for a conversation that has any user text.
// A provider chat: the plug-in's title (kept in the same cache) goes before a <title> found in a reply,
// which is only old transcripts' own or one quoted in an answer; the last resort is a few first words.
function pickTitle(id: string, meta: ConvMeta, titles: Record<string, string>, autos: Record<string, string>, provider?: string): string | null {
  if (titles[id]) return titles[id];
  if ((provider ?? chatProvider(id)) === "claude") return meta.aiTitle || autos[id] || meta.title || meta.first || null;
  const first = meta.short || meta.first;
  return autos[id] || meta.aiTitle || meta.title || (first ? shortTitle(first) : null);
}
// #endregion (title generation now rides the first turn inline; see app-runner TITLE_DIRECTIVE)

// #region custom titles (renamed conversations) — server-side map, syncs across devices
let titleMap: Record<string, string> | null = null;
async function loadTitles(file: string): Promise<Record<string, string>> {
  if (titleMap) return titleMap;
  try { const o = JSON.parse(await Bun.file(file).text()); titleMap = o && typeof o === "object" ? o : {}; }
  catch { titleMap = {}; }
  return titleMap;
}
async function saveTitles(file: string) { if (titleMap) await Bun.write(file, JSON.stringify(titleMap)); }
// #endregion

const enc = (s: string) => encodeURIComponent(s);

// A finished sign-in only stores the token; every running chat still holds the server as needs-auth
// until it reconnects, so the status and the red dot stayed stale. Reconnect it everywhere.
async function reconnectEverywhere(name: string): Promise<string[]> {
  const errors: string[] = [];
  for (const id of runningConversations().map((c) => c.id)) {
    const c = get(id);
    if (!c || c.dropped) continue;
    try { await c.mcpReconnect(name); } catch (e: any) { errors.push(String(e?.message || e)); }
  }
  return errors;
}

// MCP sign-ins in flight, by the OAuth state in their URL: which chat started it, for which server.
// In memory: a restart drops them, and the sign-in is simply started again.
const mcpAuthPending = new Map<string, { conv: string; name: string; at: number }>();
const mcpAuthLast = new Map<string, string>(); // server name -> chat of its latest sign-in (pasted-URL path)

function jsonRes(body: unknown, ctx: AppCtx, req: Request, status = 200) {
  return Response.json(body, { status, headers: { ...ctx.cors(req), "Cache-Control": "no-store" } });
}

const gzipAsync = promisify(gzip);
// A long transcript is megabytes of JSON: 7.0 MB for a five-day chat, 2.0 MB compressed (off the main thread).
async function bigJsonRes(body: unknown, ctx: AppCtx, req: Request) {
  const text = JSON.stringify(body);
  if (text.length < 64 * 1024 || !/\bgzip\b/.test(req.headers.get("accept-encoding") || "")) return new Response(text, { headers: { ...ctx.cors(req), "Content-Type": "application/json;charset=utf-8", "Cache-Control": "no-store" } });
  return new Response(await gzipAsync(text, { level: 4 }), { headers: { ...ctx.cors(req), "Content-Type": "application/json;charset=utf-8", "Content-Encoding": "gzip", "Cache-Control": "no-store" } });
}

// #region conversation listing (scans the same .jsonl store as the terminal history)
interface ConvRow { sessionId: string; title: string; cwd: string | null; mtime: number; project: string; parent?: string; typed?: boolean; spawned?: boolean }

let typed: TypedStore | null = null;
const typedChats = (ctx: AppCtx) => (typed ??= typedStore(join(dirname(ctx.mcpFile), "claude-app-typed.json"))); // beside the other claude-app-* state

// A conversation's "last activity" is the timestamp of its last user/assistant message — NOT the
// file's mtime. An idle Claude Code session keeps rewriting trailing bookkeeping entries
// (stop_hook_summary / turn_duration / away_summary) into its transcript, which bumps the file mtime
// (and only the mtime — same size, no new message) long after the real conversation ended. Trusting
// mtime made those idle sessions float to the top, group under "Today", and read as permanently
// unread. So for recently-touched files we read the tail and recover the real last-message time;
// older files (never touched again once their session ended) keep their mtime, which already matches.
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const activityCache = new Map<string, { size: number; ts: number }>();

async function lastActivityMs(path: string, size: number, fallbackMtimeMs: number): Promise<number> {
  // Cache by (path,size): an idle bump doesn't change the size, so subsequent polls are free.
  const cached = activityCache.get(path);
  if (cached && cached.size === size) return cached.ts;
  let ts = 0;
  try {
    // The last real message sits just before the small trailing bookkeeping entries, so a bounded
    // tail is enough. The slice may begin mid-line; scanning from the end skips that partial line.
    const start = Math.max(0, size - 262144);
    const text = await Bun.file(path).slice(start).text();
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let o: any; try { o = JSON.parse(line); } catch { continue; }
      if ((o.type === "user" || o.type === "assistant") && o.timestamp) {
        const t = Date.parse(o.timestamp);
        if (t) { ts = t; break; }
      }
    }
  } catch {}
  if (!ts) ts = fallbackMtimeMs; // no parseable message in the tail — fall back to the file clock
  activityCache.set(path, { size, ts });
  return ts;
}

async function listConversations(ctx: AppCtx): Promise<{ path: string; sessionId: string; project: string; mtime: number }[]> {
  const rows: { path: string; sessionId: string; project: string; mtime: number; size: number; statMtime: number }[] = [];
  // Claude Code's projects dir, plus each plug-in provider's transcript dir (same JSONL layout).
  const pdirs: { project: string; pdir: string }[] = [];
  for (const root of [ctx.dataDir, ...providerTranscriptRoots()]) {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { if (root === ctx.dataDir) return []; continue; }
    for (const project of names) pdirs.push({ project, pdir: join(root, project) });
  }
  let listed = 0;
  for (const { project, pdir } of pdirs) {
    if (project.startsWith("-tmp-")) continue; // scratch/ephemeral cwds
    // Skip whole agent/automation project dirs (billed to a non-owner extraUser). This is the same
    // exclusion the terminal /history drawer already applies, mirrored here for the chat app.
    if (ctx.hideProjectDirs.some((d) => pdir === d || pdir.startsWith(d + "/"))) continue;
    let files: string[] = [];
    try { files = readdirSync(pdir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      if (++listed % 500 === 0) await new Promise((go) => setImmediate(go)); // thousands of files: requests run between
      const p = join(pdir, f);
      let st; try { st = statSync(p); } catch { continue; }
      rows.push({ path: p, sessionId: f.slice(0, -6), project, mtime: st.mtimeMs, size: st.size, statMtime: st.mtimeMs });
    }
  }
  // Only recently-touched files can be misdated by an idle bump (bumps move mtime forward, never
  // back), so only those need a tail read; the rest keep their mtime. Cache-misses read in parallel.
  const now = Date.now();
  await Promise.all(rows.map(async (r) => {
    if (now - r.statMtime < RECENT_MS) r.mtime = await lastActivityMs(r.path, r.size, r.statMtime);
  }));
  rows.sort((a, b) => b.mtime - a.mtime);
  return rows;
}

// Whether a person typed in a worker chat is read off its whole transcript, gigabytes over all of them. A page
// waits TYPED_WAIT_MS in all; what is found later folds through the list's own refresh (the `convs` event).
const TYPED_WAIT_MS = 300;
let typedQueue: Promise<void> = Promise.resolve();
async function typedSoon(store: TypedStore, id: string, path: string, until: number): Promise<void> {
  let late = false;
  const read = (typedQueue = typedQueue.then(() => store.scan(id, path))).then(() => { if (late && store.has(id)) notifyListChanged(); });
  const left = until - Date.now();
  late = !(left > 0 && await Promise.race([read.then(() => true), new Promise<false>((done) => setTimeout(done, left, false))]));
}
// One page of the sidebar's chat list.
async function conversationPage(ctx: AppCtx, offset: number, limit: number) {
  const rows = await listConversations(ctx);
  const titles = await loadTitles(ctx.titlesFile);
  const autoTitles = await loadAutoTitles(ctx.autoTitlesFile);
  const out: ConvRow[] = [];
  // `limit` counts the rows the sidebar shows at top level. A worker comes along without taking a place, so a
  // swarm never leaves a page of a few rows. Whether a person typed in a child is read off its transcript.
  const favIds = await loadFavs(ctx.favoritesFile);
  const store = typedChats(ctx);
  // Spawned with no recorded starter and no workers of its own: a worker too (the sidebar's Workers group).
  const spawnedIds = loadSpawned(ctx);
  const loose = (id: string) => id in spawnedIds && !parentOf(id) && family(id).length === 1;
  const until = Date.now() + TYPED_WAIT_MS;
  const isFolded = async (id: string, path?: string) => {
    const worker = !!parentOf(id) || loose(id);
    if (worker && path && !store.has(id)) await typedSoon(store, id, path, until);
    return folded(worker, store.has(id), favIds.has(id));
  };
  // A row for a chat this page's walk does not reach: a favorite, or the chat a worker sits under.
  const rowOf = async (id: string): Promise<ConvRow | null> => {
    const t = findTranscript(ctx, id);
    if (!t) return null;
    const meta = await convMeta(t.path);
    const title = pickTitle(id, meta, titles, autoTitles);
    if (!title) return null;
    let mtime = 0;
    try {
      const st = statSync(t.path);
      mtime = Date.now() - st.mtimeMs < RECENT_MS ? await lastActivityMs(t.path, st.size, st.mtimeMs) : st.mtimeMs;
    } catch {}
    return { sessionId: id, title, cwd: meta.cwd, mtime, project: t.project };
  };
  let i = offset;
  for (let top = 0; i < rows.length && top < limit; i++) {
    const r = rows[i];
    const meta = await convMeta(r.path);
    if (ctx.historyHide.some((h) => (meta.cwd || "").startsWith(h))) continue;
    if (!isChat(r.sessionId, meta.entry, ctx) && !titles[r.sessionId]) continue; // another app's SDK run
    const title = pickTitle(r.sessionId, meta, titles, autoTitles);
    if (!title) continue;
    out.push({ sessionId: r.sessionId, title, cwd: meta.cwd, mtime: r.mtime, project: r.project });
    if (!(await isFolded(r.sessionId, r.path))) top++;
  }
  const hasMore = i < rows.length;
  // A chat exists from the moment its first message is sent: until its transcript has a title of
  // its own, the first page lists it under that message.
  if (offset === 0) {
    const present = new Set(out.map((o) => o.sessionId));
    for (const c of startedChats()) {
      if (present.has(c.id) || ctx.historyHide.some((h) => (c.cwd || "").startsWith(h))) continue;
      const t = findTranscript(ctx, c.id);
      if (t && pickTitle(c.id, await convMeta(t.path), titles, autoTitles)) continue; // listed from its transcript, on its own page
      const title = chatProvider(c.id) === "claude" ? c.text.replace(HIDDEN_TAG, "").replace(/\s+/g, " ").trim().slice(0, 400)
        : pickTitle(c.id, { title: null, cwd: c.cwd, first: c.text }, titles, autoTitles);
      if (title) out.push({ sessionId: c.id, title, cwd: c.cwd, mtime: c.at, project: "" });
    }
    for (const h of listHandoffs()) {
      if (present.has(h.id) || out.some((o) => o.sessionId === h.id) || findTranscript(ctx, h.id) || ctx.historyHide.some((d) => h.cwd.startsWith(d))) continue;
      out.push({ sessionId: h.id, title: titles[h.id] ?? h.title, cwd: h.cwd, mtime: h.createdAt, project: "" });
    }
    out.sort((a, b) => b.mtime - a.mtime);
  }
  // First page always carries the favorited conversations too — even if a starred chat has aged
  // out of the recent window it must never vanish from the Favorites section.
  let favorites: ConvRow[] = [];
  if (offset === 0) {
    const present = new Set(out.map((o) => o.sessionId));
    for (const id of favIds) {
      if (present.has(id)) continue;
      const row = await rowOf(id);
      if (row) favorites.push(row);
    }
  }
  // The chats above this page's workers come with it, however old: without them a worker has no row to sit under.
  const listed = new Set([...out, ...favorites].map((r) => r.sessionId));
  for (const r of [...out]) {
    let id = r.sessionId;
    while (await isFolded(id, findTranscript(ctx, id)?.path)) {
      const parent = parentOf(id);
      if (!parent || listed.has(parent)) break; // its own chain is walked from its own row
      const row = await rowOf(parent);
      if (!row || ctx.historyHide.some((h) => (row.cwd || "").startsWith(h))) break;
      out.push(row);
      listed.add(parent);
      id = parent;
    }
  }
  // Who started each chat, and whether a person typed in it.
  for (const r of [...out, ...favorites]) {
    const parent = parentOf(r.sessionId);
    if (parent) r.parent = parent;
    if (loose(r.sessionId)) r.spawned = true;
    if (store.has(r.sessionId)) r.typed = true;
  }
  return { conversations: out, favorites, nextOffset: i, hasMore };
}

// Pull a title + cwd from a transcript. Cached on size+mtime: the conversations list calls this
// for up to 40 files on every refresh and the conversation route on every delta fetch, and each
// call read and JSON-parsed the whole file (see the replay cache note in app-runner.ts for what
// that churn did to the process). One small object per file, so no bound is needed.
type ConvMeta = { title: string | null; cwd: string | null; first?: string | null; aiTitle?: string | null; entry?: string | null; short?: string | null }; // short: shortTitle of the first message, its lines still apart
// Every field but `title` is set once, by the first line that has it, so what was read stays true and only appended lines are looked at
// (transcript-lines.ts). A line is parsed only while a field it can set is open.
interface MetaState { st: ReadState; size: number; mtimeMs: number; meta: Required<ConvMeta>; busy: Promise<unknown> }
const metaCache = new Map<string, MetaState>();
const noMeta = (): Required<ConvMeta> => ({ title: null, cwd: null, first: null, aiTitle: null, entry: null, short: null });
// The search index's reads outlive a restart: without them the first list reads gigabytes of transcripts.
let savedIn = "", saved: ((path: string) => SavedRead | null) | null = null;
function useSavedReads(ctx: AppCtx): void {
  if (ctx.searchDb && ctx.searchDb !== savedIn) saved = savedReads(savedIn = ctx.searchDb);
}
function metaState(path: string): MetaState {
  let k = metaCache.get(path);
  if (k) return k;
  const was = saved?.(path);
  k = was ? { ...was, meta: { ...noMeta(), ...was.meta }, busy: Promise.resolve() } : { st: newState(), size: -1, mtimeMs: -1, meta: noMeta(), busy: Promise.resolve() };
  metaCache.set(path, k);
  return k;
}
export async function convMeta(path: string): Promise<ConvMeta> {
  const k = metaState(path);
  const me = k;
  const run = me.busy.catch(() => {}).then(async () => { // one reader per file
    let size = -1, mtimeMs = -1;
    try { const st = statSync(path); size = st.size; mtimeMs = st.mtimeMs; } catch { metaCache.delete(path); return noMeta(); }
    if (me.size === size && me.mtimeMs === mtimeMs) return { ...me.meta };
    let tail = "";
    try { tail = await readAppended(path, me.st, (l) => metaLine(me.meta, l), () => { me.meta = noMeta(); }); } catch { metaCache.delete(path); return { ...me.meta }; }
    me.size = size; me.mtimeMs = mtimeMs;
    if (!tail) return { ...me.meta };
    const m = { ...me.meta }; metaLine(m, tail); // not finished yet: read again next time
    return m;
  });
  me.busy = run;
  return run;
}
export function findTranscript(ctx: AppCtx, sessionId: string): { path: string; project: string } | null {
  if (!/^[A-Za-z0-9-]{6,}$/.test(sessionId)) return null;
  for (const root of [ctx.dataDir, ...providerTranscriptRoots()]) {
    let projects: string[] = [];
    try { projects = readdirSync(root); } catch { continue; }
    for (const project of projects) {
      const p = join(root, project, sessionId + ".jsonl");
      try { statSync(p); return { path: p, project }; } catch {}
    }
  }
  return null;
}
// #endregion

// #region sidebar search (search-index.ts)
let searchIndex: BackgroundIndex | null = null;
let searchSynced = 0;
function syncSearch(search: BackgroundIndex) {
  searchSynced = Date.now();
  void search.sync().catch((e) => console.error("[search] index run failed:", e));
}
// Opens the index; a worker thread keeps it current. null: this server has none.
export function startSearch(ctx: AppCtx): BackgroundIndex | null {
  if (searchIndex || !ctx.searchDb) return searchIndex;
  const search = searchIndex = backgroundIndex(ctx.searchDb, () => listConversations(ctx));
  setTimeout(() => syncSearch(search), 3000).unref();
  setInterval(() => syncSearch(search), 60_000).unref();
  return search;
}
const SEARCH_TITLES = 50, SEARCH_HITS = 40;
async function searchChats(ctx: AppCtx, index: BackgroundIndex["index"], q: string) {
  const titles = await loadTitles(ctx.titlesFile);
  const autoTitles = await loadAutoTitles(ctx.autoTitlesFile);
  // the provider by the folder that holds the transcript: asking per chat would read the folders thousands of times
  const roots = providerList().map((p) => ({ id: p.spec.id, dir: p.transcriptDir + "/" }));
  // the title the chat list shows, or null for a chat the list leaves out
  const listed = (c: IndexedChat): string | null => {
    if (ctx.historyHide.some((h) => (c.cwd || "").startsWith(h))) return null;
    if (!isChat(c.sessionId, c.entry, ctx) && !titles[c.sessionId]) return null;
    const provider = get(c.sessionId)?.providerId() ?? roots.find((r) => c.path.startsWith(r.dir))?.id ?? "claude";
    return pickTitle(c.sessionId, c, titles, autoTitles, provider);
  };
  const needle = q.toLowerCase();
  const named: ConvRow[] = [], seen = new Set<string>();
  for (const c of index.chats()) {
    if (named.length >= SEARCH_TITLES) break;
    if (seen.has(c.sessionId)) continue;
    const title = listed(c);
    if (title === null || !title.toLowerCase().includes(needle) || !existsSync(c.path)) continue;
    seen.add(c.sessionId);
    named.push({ sessionId: c.sessionId, title, cwd: c.cwd, mtime: c.mtime, project: c.project });
  }
  const results = index.messages(q, listed, SEARCH_HITS)
    .map((h) => ({ sessionId: h.chat.sessionId, title: h.title, cwd: h.chat.cwd, mtime: h.chat.mtime, snippet: h.snippet, count: h.count }));
  return { titles: named, results };
}
// #endregion

// #region turn logging
// One line per turn transition, keyed by the client-generated `cid`, so a stalled turn can be traced
// end to end in the journal: an "accept" with no matching "done" is a turn the server took and never
// finished, and an accept+done with the user still seeing nothing is a delivery (SSE) problem instead.
// Without this a stall left no trace anywhere and could only be guessed at from the client.
function tlog(event: string, fields: Record<string, unknown>): void {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== "") parts.push(`${k}=${v}`);
  console.log(`[turn] ${event}${parts.length ? " " + parts.join(" ") : ""}`);
}
const shortCid = (c: unknown) => (typeof c === "string" && c ? c.slice(0, 8) : "none");
// #endregion

// #region SSE
// Bound every stream's lifetime. A browser that goes away without closing cleanly leaves a
// subscriber that never gets cancel(), and the keepalive enqueue does NOT throw on a dead socket, so
// nothing detects it. Bun's 10s default idleTimeout used to reap those by accident; raising it to
// stop the reconnect churn removed the only reaper, and one night produced 409 stream opens against
// 275 closes, one conversation up to 116 listeners (every event written 116 times) and conversations
// that were never reaped because hasSubscribers() never went false. Closing on a timer bounds a leak
// to one cycle: EventSource reconnects by itself after `retry`, and subscribeSince() hands back the
// gap, which is exactly the resume path any dropped connection already uses.
const MAX_STREAM_MS = 3 * 60_000; // was 10 min. Behind Zoraxy a client's leaked subscriber only reaps on THIS timer (cancel/abort never fire), so at any reconnect rate the pile = rate x lifetime; 3 min keeps it small while the resume cursor makes the extra reconnects invisible.

// Every open stream also hears that the chat list changed (a chat was created), so each screen with
// a chat open refreshes its sidebar at once. Not a conversation event: not logged, no _seq.
const listListeners = new Set<() => void>();
function notifyListChanged() { for (const fn of listListeners) { try { fn(); } catch {} } }

function sseStream(conv: ReturnType<typeof getOrCreate>, ctx: AppCtx, req: Request, fromNow = false): Response {
  let unsub = () => {};
  let onList: (() => void) | null = null;
  let ping: ReturnType<typeof setInterval> | null = null;
  let life: ReturnType<typeof setTimeout> | null = null;
  const cleanup = () => {
    if (ping) { clearInterval(ping); ping = null; }
    if (life) { clearTimeout(life); life = null; }
    if (onList) { listListeners.delete(onList); onList = null; }
    unsub(); unsub = () => {};
  };
  // EventSource replays its own last id on an automatic reconnect. The URL can't change between
  // retries, so a `tail=1` stream used to come back asking for future events only and silently drop
  // everything emitted while the socket was down. With the id echoed on every event we can hand back
  // exactly the gap instead. The client already ignores any _seq it has seen, so this can't duplicate.
  // Where to resume from, in order of trust: the browser's own Last-Event-ID (an automatic retry of
  // the same socket), then the client's `since` cursor IF it belongs to this log's epoch. A fresh
  // EventSource sends no Last-Event-ID, which is why a deliberate reconnect used to lose every event
  // emitted while the socket was down: the client knew its cursor and never sent it. A cursor from a
  // different epoch means the runner restarted; the client is told to reload rather than fold a tail
  // onto history that this log never saw.
  const url = new URL(req.url);
  const lastIdRaw = parseInt(req.headers.get("last-event-id") || "", 10);
  const sinceRaw = parseInt(url.searchParams.get("since") || "", 10);
  const epochParam = url.searchParams.get("epoch") || "";
  const sameEpoch = epochParam === conv.epoch;
  // Client socket id: a reconnect carrying the same one replaces its own stale subscriber (see addSub).
  const clRaw = url.searchParams.get("cl") || "";
  const clientKey = /^[A-Za-z0-9_-]{1,64}$/.test(clRaw) ? clRaw : undefined;
  const wanted = Number.isInteger(lastIdRaw) && lastIdRaw >= 0 ? lastIdRaw
    : sameEpoch && Number.isInteger(sinceRaw) && sinceRaw >= -1 ? sinceRaw
    : null;
  // The log keeps its last 5000 events, tokens included. A client further behind than that would get
  // a tail with a hole in it (2026-12-23), so it reloads like one from another epoch.
  const gap = wanted != null && conv.lostSince(wanted);
  const resync = (!!epochParam && !sameEpoch) || gap;
  const resumeFrom = gap ? null : wanted;
  const stream = new ReadableStream({
    start(controller) {
      const enc2 = new TextEncoder();
      const write = (e: AppEvent) => {
        const seq = (e as { _seq?: number })._seq;
        const id = typeof seq === "number" ? `id: ${seq}\n` : "";
        try { controller.enqueue(enc2.encode(`${id}data: ${JSON.stringify(e)}\n\n`)); } catch {}
      };
      controller.enqueue(enc2.encode(`retry: 3000\n\n`));
      // First frame: which log this is and its current cursor, so the client can resume exactly next
      // time, and whether its cursor was stale. Not logged, no _seq.
      write({ t: "hello", epoch: conv.epoch, seq: conv.seq, resync });
      write(conv.statusEvent()); // current phase straight away, not whenever it next changes
      tlog("stream-open", { conv: conv.id, cl: clientKey ?? "-", ip: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "-", tail: fromNow ? 1 : 0, resume: resumeFrom ?? undefined, epoch: epochParam ? (sameEpoch ? "same" : "stale") : undefined, gap: gap ? 1 : undefined, busy: conv.busy ? 1 : 0 });
      // Tear this stream down. Both the abort and the lifetime paths close the controller themselves,
      // so cancel() never runs and would not log the close; log it here or the open/close counter goes
      // blind, which is the metric this whole problem was found with. `evicted` is the runner dropping
      // the oldest subscriber when a conversation piles past its cap; `replaced` is the same client socket reconnecting.
      const shut = (why: string) => { tlog("stream-close", { conv: conv.id, cl: clientKey ?? "-", why, busy: conv.busy ? 1 : 0 }); cleanup(); try { controller.close(); } catch {} };
      // replays the gap (resume), this run's buffer (fromNow=false), or nothing — then live. A stale
      // epoch streams future-only: the client is about to reload the whole thing anyway. evict lets
      // the runner shut THIS stream when the conversation exceeds its subscriber cap.
      unsub = resumeFrom != null ? conv.subscribeSince(write, resumeFrom, (why) => shut(why || "evicted"), clientKey) : conv.subscribe(write, fromNow || resync, (why) => shut(why || "evicted"), clientKey);
      // Heartbeat as a DATA frame. It used to be an SSE comment, which EventSource never surfaces to
      // JavaScript, so the client could not tell a quiet stream from a dead one and guessed with a
      // timer. If the client is gone the enqueue throws (caught) and the stream is torn down.
      ping = setInterval(() => { try { controller.enqueue(enc2.encode(`data: {"t":"hb"}\n\n`)); } catch { cleanup(); } }, 15_000);
      onList = () => { try { controller.enqueue(enc2.encode(`data: {"t":"convs"}\n\n`)); } catch { cleanup(); } };
      listListeners.add(onList);
      // Bun aborts the request signal when it notices the client is gone (covers what cancel misses).
      try { req.signal.addEventListener("abort", () => shut("abort"), { once: true }); } catch { /* no signal on this runtime */ }
      // Retire the stream on schedule so a socket we cannot prove is dead cannot leak forever.
      life = setTimeout(() => shut("expired"), MAX_STREAM_MS);
    },
    cancel() { tlog("stream-close", { conv: conv.id, busy: conv.busy ? 1 : 0 }); cleanup(); },
  });
  return new Response(stream, {
    headers: { ...ctx.cors(req), "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
}
// #endregion

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".map": "application/json", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".png": "image/png", ".woff2": "font/woff2" };

export async function appRoutes(req: Request, path: string, ctx: AppCtx): Promise<Response | null> {
  useQuoteFile(join(dirname(ctx.mcpFile), "claude-app-quotes.jsonl")); // beside the other claude-app-* state
  initCards(cardsFile(ctx), (id) => cardProject(ctx, id));
  ensureModelChoices(ctx);
  useSavedReads(ctx);
  loadAppSessions(ctx); // registers the init hook before any chat can start
  registerChats(ctx);
  // normalize: allow both /app* (router, no strip) and a stray /_ct/app* (prefix strip)
  if (path.startsWith("/_ct/app")) path = path.slice(4);
  if (path !== "/app" && !path.startsWith("/app/")) return null;

  // CORS preflight
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...ctx.cors(req), "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" } });

  // Everything below requires the owner.
  if (!ctx.allowed(req)) return new Response("Forbidden", { status: 403, headers: ctx.cors(req) });

  // --- SPA shell + assets ---
  if (req.method === "GET" && (path === "/app" || path === "/app/")) {
    const f = Bun.file(join(ctx.publicDir, "app", "index.html"));
    if (await f.exists()) return new Response(f, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    return new Response("chat app not built yet", { status: 503 });
  }
  if (req.method === "GET" && path.startsWith("/app/assets/")) {
    const rel = path.slice("/app/assets/".length);
    if (rel.includes("..")) return new Response("Not Found", { status: 404 });
    const f = Bun.file(join(ctx.publicDir, "app", "assets", rel));
    if (await f.exists()) {
      const dot = rel.lastIndexOf(".");
      // filenames are content-hashed by app/build.ts, so a given URL never changes content
      return new Response(f, { headers: { "Content-Type": MIME[rel.slice(dot).toLowerCase()] || "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable" } });
    }
    return new Response("Not Found", { status: 404 });
  }

  // Build id the client polls to detect a new deploy (read fresh each call, so a rebuild
  // alone ships an update — no service restart needed).
  if (req.method === "GET" && path === "/app/api/version") {
    let v = "dev";
    try { v = (await Bun.file(join(ctx.publicDir, "app", "version.txt")).text()).trim() || "dev"; } catch {}
    return new Response(v, { headers: { ...ctx.cors(req), "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }

  // --- API ---
  // Plans: Shared (the injected or logged-in token) plus any number of connected plans. Each chat runs
  // on its own; `plan` here is the selection, the plan a new chat starts on.
  const planBody = () => ({
    plans: [{ id: "shared", label: "Shared" }, ...plansOf("claude").map((p) => ({ id: p.id, label: p.name, login: isLoginPlan(p.id) }))],
    plan: readPlan(), signin: signinMode(),
    providers: providerList().filter((p) => p.spec.plans).map(providerPlanBody),
  });
  const planErr = (error: string) => jsonRes({ error }, ctx, req, 400);
  // A finished sign-in: `added` is the plan it was filed as, `renewed` says the person already had it.
  const signedIn = (r: { id: string; renewed?: true }) => ({ ...planBody(), added: r.id, ...(r.renewed ? { renewed: true } : {}) });
  if (req.method === "GET" && path === "/app/api/plan") return jsonRes(planBody(), ctx, req);
  if (req.method === "POST" && path === "/app/api/plan") {
    let b: any = {}; try { b = await req.json(); } catch {}
    if (typeof b.plan !== "string") return planErr("Bad plan");
    // A pick changes the selection, and with `id` that chat: from its next turn (app-runner setPlanChoice).
    const provider = typeof b.provider === "string" && b.provider ? b.provider : "claude";
    if (provider !== "claude" && !providerById(provider)?.spec.plans) return planErr("Bad plan");
    const err = setPlan(b.plan, undefined, undefined, undefined, provider);
    if (err) return planErr(err);
    if (typeof b.id === "string" && /^[A-Za-z0-9-]{6,}$/.test(b.id) && chatProvider(b.id) === provider) {
      get(b.id)?.setPlanChoice(b.plan);
      savePlanChoice(b.id, usablePlan(b.plan, undefined, provider));
    }
    return jsonRes(planBody(), ctx, req);
  }
  // A connected plan's own 5-hour and weekly limits: ?plan=<id> (the open chat's), else the selection.
  if (req.method === "GET" && path === "/app/api/plan/usage") {
    const q = new URL(req.url).searchParams, asked = q.get("plan");
    const provider = providerById(q.get("provider") || "");
    if (provider) return jsonRes(providerUsage(provider, asked, q.get("model") || ""), ctx, req);
    const id = asked ? usablePlan(asked) : readPlan();
    if (id === "shared") return jsonRes({ plan: "shared" }, ctx, req);
    const name = planName(id) ?? "Plan";
    if (!isLoginPlan(id)) return jsonRes({ plan: id, name, error: "Plan limits unavailable" }, ctx, req);
    const u = getPlanUsage(id);
    return jsonRes(u ? { plan: id, name, fiveHour: u.fiveHour, sevenDay: u.sevenDay, ...(planUsageRefreshing(id) ? { refreshing: true } : {}) } : { plan: id, name, pending: true }, ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/plan/signin" && signinMode() === "flow") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const provider = typeof b.provider === "string" && b.provider ? b.provider : "claude";
    // "Sign in again": the plan to sign in to. An unknown id is ignored.
    const target = typeof b.plan === "string" && /^[a-z0-9]{8}$/.test(b.plan) && plansOf(provider).some((p) => p.id === b.plan) ? (b.plan as string) : undefined;
    if (provider !== "claude") {
      const flow = providerById(provider)?.spec.plans?.signin;
      if (!flow) return planErr("Sign-in failed");
      const r = await startProviderSignin(provider, flow, undefined, undefined, undefined, undefined, target);
      return "error" in r ? planErr(r.error) : jsonRes(r, ctx, req);
    }
    const url = await startSignin(undefined, undefined, undefined, undefined, target);
    return url ? jsonRes({ url }, ctx, req) : planErr("Sign-in failed");
  }
  // A sign-in with nothing to paste back (a device code): the client asks until it is done.
  if (req.method === "GET" && path === "/app/api/plan/signin" && signinMode() === "flow") {
    const r = providerSigninState();
    if ("pending" in r) return jsonRes(r, ctx, req);
    return "error" in r ? planErr(r.error) : jsonRes(signedIn(r), ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/plan/signin/code" && signinMode() === "flow") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const r = typeof b.code !== "string" ? { error: "Code not accepted" }
      : pendingProviderSignin() ? await finishProviderSignin(b.code) : await finishSignin(b.code);
    return "error" in r ? planErr(r.error) : jsonRes(signedIn(r), ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/plan/token") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const t = typeof b.token === "string" ? b.token.trim() : "";
    if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(t) || !(await validateToken(t))) return planErr("Token rejected");
    const r = addPlan(defaultName(), t);
    return "error" in r ? planErr(r.error) : jsonRes({ ...planBody(), added: r.id }, ctx, req);
  }
  const planRoute = /^\/app\/api\/plan\/([a-z0-9]{8})$/.exec(path);
  if (planRoute && req.method === "PATCH") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const err = renamePlan(planRoute[1], b.name);
    return err ? planErr(err) : jsonRes(planBody(), ctx, req);
  }
  if (planRoute && req.method === "DELETE") {
    cancelSignin();
    const err = removePlan(planRoute[1]);
    if (!err) { dropPlanUsage(planRoute[1]); dropLimits(planRoute[1]); }
    return err ? planErr(err) : jsonRes(planBody(), ctx, req);
  }
  // Owner only: the provider's shared-plan ration off until the next block (provider-ration.ts).
  if (req.method === "POST" && path === "/app/api/ration/bypass") {
    let b: { provider?: unknown; model?: unknown } = {}; try { b = (await req.json()) as typeof b; } catch {}
    if (!canBypass()) return jsonRes({ error: "Bypass: owner only" }, ctx, req, 403);
    const p = providerById(String(b.provider ?? ""));
    if (!p) return jsonRes({ error: "Unknown provider" }, ctx, req, 400);
    let until: string | null;
    try { until = startBypass(p.spec.id, typeof b.model === "string" && b.model ? b.model : undefined); }
    catch (e) { console.error("[ration] bypass not saved:", e); return jsonRes({ error: "Bypass not saved" }, ctx, req, 500); }
    tlog("accept", { route: "ration-bypass", provider: p.spec.id, until: until ?? "not-spent" });
    return jsonRes({ ok: true, until }, ctx, req);
  }
  if (path === "/app/api/setup" && req.method === "GET") {
    const asked = new URL(req.url).searchParams.get("provider");
    const list = providerList().filter((p) => !asked || p.spec.id === asked);
    return jsonRes({ providers: (await Promise.all(list.map(setupRow))).filter((r) => r.model) }, ctx, req);
  }
  // The answer to the setup dialog. "start" opens the setup chat and sends its first message.
  if (path === "/app/api/setup" && req.method === "POST") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const p = providerById(String(b.provider ?? ""));
    if (!p || (b.answer !== "skip" && b.answer !== "start")) return jsonRes({ error: "provider and answer required" }, ctx, req, 400);
    if (b.answer === "skip") { setups.answer(p.spec.id, "skip"); return jsonRes({ ok: true }, ctx, req); }
    const id = p.spec.id, model = await setupModelOf(p);
    if (!model) return jsonRes({ error: `No ${p.spec.label} model` }, ctx, req, 409);
    const refusal = providerRefusal(id, model.id, undefined);
    if (refusal) return jsonRes(rationBody(id, model.id, refusal), ctx, req, 429);
    const connect = noPlan(id, undefined);
    if (connect) return jsonRes({ error: connect, code: "plan", provider: id }, ctx, req, 409);
    // built by code before the chat starts, so the model reads one file instead of walking the tree
    let digest: ReturnType<typeof writeDigest>;
    try { digest = writeDigest(join(dirname(ctx.mcpFile), "claude-app-setup"), id, configDir()); }
    catch (e) { console.error("[setup] digest not written:", e); return jsonRes({ error: `Setup file not written: ${(e as Error).message}`.slice(0, 200) }, ctx, req, 500); }
    if (digest.cut.length) console.warn(`[setup] digest cut: ${digest.cut.join("; ")}`);
    loadAppSessions(ctx); // lists the chat
    const conv = getOrCreate(null, { cwd: ctx.defaultCwd, model: model.id, notifier: ctx.notifyAsk, mcpFile: ctx.mcpFile });
    const convId = conv.id;
    setups.addChat(convId, id, digest.file); // before the run: it reads this to open the two files for writing
    setups.answer(id, "start");
    const titles = await loadTitles(ctx.titlesFile);
    titles[convId] = `${p.spec.label} setup`;
    await saveTitles(ctx.titlesFile);
    const cur = get(convId);
    if (!cur || cur.dropped) return jsonRes({ error: "chat closed" }, ctx, req, 409);
    tlog("accept", { route: "setup", conv: cur.id, provider: id });
    cur.setClientTz(b.tz);
    void cur.run(setupMessage(id, p.spec.label, digest.file, p.spec.setupLines), undefined, false); // not typed by the person: a notice
    notifyListChanged();
    return jsonRes({ id: cur.id, model: model.id }, ctx, req);
  }

  if (req.method === "GET" && path === "/app/api/models") {
    // ?model=<id>: who runs a saved chat's model that a provider no longer lists. Only that answer.
    const asked = new URL(req.url).searchParams.get("model");
    if (asked) {
      const p = providerForModel(asked)?.spec;
      return jsonRes({ unlisted: p ? { id: asked, label: asked, provider: p.id, providerLabel: p.label, ...(p.icon ? { icon: p.icon, providerIcon: p.icon } : {}), ...(p.rewind ? { rewind: true } : {}) } : null }, ctx, req);
    }
    // Quick-picks come from the CLI's live supported-models probe (falls back to config if it fails).
    // The "Other models" dialog ALWAYS carries the full config list, minus anything already a quick-
    // pick, so every model (Fable, Opus 4.8, ...) stays selectable even when a box's probe reports a
    // short menu. A dialog id is passed straight to --model, so a probe-omitted model still works.
    let models: { id: string; label: string; provider?: string; providerLabel?: string; icon?: string; providerIcon?: string; rewind?: boolean; description?: string; efforts?: ModelEffort[]; effort?: string; supportsEffort?: boolean; supportedEffortLevels?: string[] }[] = ctx.models;
    try { const dyn = await getSupportedModels(); if (dyn.length) models = dyn; } catch { /* keep config quick-picks */ }
    const quick = new Set(models.map((m) => m.id.replace(/\[[^\]]*\]$/, "")));
    // a listed id the probe knows under another name ("claude-opus-5-6" is what "opus" runs) has its effort levels too
    const moreModels = ctx.moreModels.filter((m) => !quick.has(m.id.replace(/\[[^\]]*\]$/, ""))).map((m) => {
      const p = probedModel(m.id);
      return p?.supportsEffort ? { ...m, supportsEffort: true, supportedEffortLevels: p.supportedEffortLevels } : m;
    });
    const defaultModel = newChatModel(ctx); // on a device that has not picked one
    // Plug-in providers (Codex and the like) add their models to the quick picks.
    const provided = await providerModels(planHomes);
    for (const pm of provided.models) if (!models.some((m) => m.id === pm.id)) models = [...models, { id: pm.id, label: pm.label, provider: pm.provider, providerLabel: pm.providerLabel, icon: pm.icon, providerIcon: pm.providerIcon, rewind: pm.rewind, description: pm.description, efforts: pm.efforts, effort: pm.effort }];
    return jsonRes({ models, ...(provided.pending ? { modelsPending: true } : {}), ...(provided.errors.length ? { modelErrors: provided.errors } : {}), moreModels, defaultModel, defaultCwd: ctx.defaultCwd, voice: !!(ctx.sttUrl && ctx.ttsUrl), voices: ctx.ttsUrl ? TTS_VOICES : [], defaultVoice: "af_heart" }, ctx, req);
  }

  // --- MCP server management (the tools the LLM can call in /app chats) ---
  // List persisted servers; if ?id=<session> names a LIVE conversation, also return its live
  // per-server status (connected / failed / needs-auth / pending / disabled) + tools.
  if (req.method === "GET" && path === "/app/api/mcp") {
    const servers = await loadMcp(ctx.mcpFile);
    const id = new URL(req.url).searchParams.get("id") || "";
    const live = id ? get(id) : undefined;
    // No running chat behind this view: any running chat answers for plugin and claude.ai servers,
    // whose sign-in state is the same in every chat.
    const from = live || runningConversations()[0];
    const status = from ? await from.mcpStatus() : [];
    return jsonRes({ servers, builtins: BUILTIN_MCP_NAMES, status, live: !!live }, ctx, req);
  }
  // Servers waiting on a sign-in, across every running chat (the dot on the Connections button).
  if (req.method === "GET" && path === "/app/api/mcp/attention") {
    const names = new Set<string>();
    for (const id of runningConversations().map((c) => c.id)) {
      const c = get(id);
      if (!c) continue;
      for (const st of await c.mcpStatus()) if (st.status === "needs-auth") names.add(st.name);
    }
    return jsonRes({ needsAuth: [...names] }, ctx, req);
  }
  // Start a server's sign-in: { name, id? }. Answers with the URL to open. The redirect comes back
  // to /app/mcp-callback on this same origin; a provider that refuses a custom redirect falls back
  // to the CLI's localhost one (redirectScheme "localhost"), and then the browser's final address
  // is pasted back through /app/api/mcp/auth/callback.
  if (req.method === "POST" && path === "/app/api/mcp/auth") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || "");
    if (!name) return jsonRes({ error: "name required" }, ctx, req, 400);
    const conv = (b.id ? get(String(b.id)) : undefined) || runningConversations()[0];
    if (!conv) return jsonRes({ error: "no running chat" }, ctx, req, 409);
    const origin = req.headers.get("origin") || (req.headers.get("x-forwarded-host") ? `${req.headers.get("x-forwarded-proto") || "https"}://${req.headers.get("x-forwarded-host")}` : "");
    try {
      const r = await conv.mcpAuthenticate(name, origin ? `${origin}/app/mcp-callback` : undefined);
      if (!r?.authUrl) return jsonRes({ error: "no sign-in URL", detail: r }, ctx, req, 502);
      const state = r.state || (() => { try { return new URL(r.authUrl).searchParams.get("state") || ""; } catch { return ""; } })();
      if (state) mcpAuthPending.set(state, { conv: conv.id, name, at: Date.now() });
      mcpAuthLast.set(name, conv.id);
      tlog("mcp-auth", { conv: conv.id, name, scheme: r.redirectScheme || "-", callback: r.callbackExpected ? 1 : 0 });
      return jsonRes({ ok: true, ...r }, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 502); }
  }
  // The provider's redirect after a sign-in. Hands the whole URL to the chat that started the flow.
  if (req.method === "GET" && path === "/app/mcp-callback") {
    const u = new URL(req.url);
    const p = mcpAuthPending.get(u.searchParams.get("state") || "");
    const page = (title: string, ok: boolean) => new Response(
      `<!doctype html><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:16px system-ui;background:#1c1917;color:#e7e5e4;display:grid;place-items:center;height:100vh;margin:0"><div>${ok ? "&#10003; " : ""}${title}</div>${ok ? "<script>setTimeout(()=>window.close(),800)</script>" : ""}`,
      { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
    if (!p) return page("Sign-in expired", false);
    const conv = get(p.conv);
    if (!conv) return page("Chat closed", false);
    const fwdHost = req.headers.get("x-forwarded-host");
    const full = fwdHost ? `${req.headers.get("x-forwarded-proto") || "https"}://${fwdHost}${u.pathname}${u.search}` : req.url;
    try {
      await conv.mcpSubmitCallback(p.name, full);
      mcpAuthPending.delete(u.searchParams.get("state") || "");
      await reconnectEverywhere(p.name);
      tlog("mcp-auth-done", { conv: conv.id, name: p.name });
      return page(`${esc(p.name)} connected`, true);
    } catch (e: any) { return page(`Sign-in failed: ${esc(String(e?.message || e))}`, false); }
  }
  // The localhost fallback: { name, url } with the address the browser ended on.
  if (req.method === "POST" && path === "/app/api/mcp/auth/callback") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || ""), url = String(b.url || "");
    let state = ""; try { state = new URL(url).searchParams.get("state") || ""; } catch { return jsonRes({ error: "not a URL" }, ctx, req, 400); }
    const convId = mcpAuthPending.get(state)?.conv || mcpAuthLast.get(name);
    const conv = convId ? get(convId) : undefined;
    if (!conv) return jsonRes({ error: "no sign-in in progress" }, ctx, req, 409);
    try { await conv.mcpSubmitCallback(name, url); mcpAuthPending.delete(state); await reconnectEverywhere(name); return jsonRes({ ok: true }, ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 502); }
  }
  // Reconnect one server in every running chat (after a claude.ai connector sign-in, which has no
  // callback to us): { name }.
  if (req.method === "POST" && path === "/app/api/mcp/reconnect") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || "");
    if (!name) return jsonRes({ error: "name required" }, ctx, req, 400);
    const errors = await reconnectEverywhere(name);
    return jsonRes({ ok: !errors.length, errors }, ctx, req);
  }
  // Add or update a server: { name, config, applyTo? }. Takes effect on the next new chat; pass
  // applyTo=<id> to also push it live into that running conversation via setMcpServers.
  if (req.method === "POST" && path === "/app/api/mcp") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const res = await upsertServer(ctx.mcpFile, String(b.name || ""), b.config);
    if (!res.ok) return jsonRes({ error: res.error }, ctx, req, 400);
    let applied: unknown = null;
    if (b.applyTo) { const servers = await mcpServersForQuery(ctx.mcpFile); const live = get(String(b.applyTo)); if (live) applied = await live.applyMcpServers(servers); }
    return jsonRes({ ok: true, servers: res.servers, applied }, ctx, req);
  }
  // Remove a server by name: { name, applyTo? }.
  if (req.method === "POST" && path === "/app/api/mcp/delete") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || "");
    if (!name) return jsonRes({ error: "name required" }, ctx, req, 400);
    const servers = await removeServer(ctx.mcpFile, name);
    let applied: unknown = null;
    if (b.applyTo) { const stored = await mcpServersForQuery(ctx.mcpFile); const live = get(String(b.applyTo)); if (live) applied = await live.applyMcpServers(stored); }
    return jsonRes({ ok: true, servers, applied }, ctx, req);
  }
  // Push the current persisted set live into a running conversation without restarting it.
  if (req.method === "POST" && path === "/app/api/mcp/apply") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const targetId = b.id ? String(b.id) : "";
    if (!targetId || !get(targetId)) return jsonRes({ error: "no live conversation for id" }, ctx, req, 409);
    const stored = await mcpServersForQuery(ctx.mcpFile);
    const live = get(targetId);
    if (!live) return jsonRes({ error: "no live conversation for id" }, ctx, req, 409);
    const applied = await live.applyMcpServers(stored);
    return jsonRes({ ok: true, applied }, ctx, req);
  }

  // --- Memory management (~/.claude memory files) — all paths guarded to ~/.claude ---
  const msCtx: MemSkillCtx = { dataDir: ctx.dataDir, claudeDir: ctx.claudeDir };
  // a provider's chats, and their subagents, are in its own transcript folder
  const spawnedIn = (id: string): SpawnedCtx => ({ dataDir: providerForSession(id)?.transcriptDir ?? ctx.dataDir, claudeDir: ctx.claudeDir });
  if (req.method === "GET" && path === "/app/api/memory") {
    return jsonRes({ projects: listMemory(msCtx) }, ctx, req);
  }
  if (req.method === "GET" && path === "/app/api/memory/file") {
    const p = new URL(req.url).searchParams.get("path") || "";
    try { return jsonRes(await readMemory(msCtx, p), ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }
  if (req.method === "POST" && path === "/app/api/memory/file") {
    let b: any = {}; try { b = await req.json(); } catch {}
    try { const r = await writeMemory(msCtx, String(b.path || ""), String(b.content ?? "")); return jsonRes({ ok: true, ...r }, ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }

  // --- Skills management (~/.claude/skills) ---
  // Enable/disable is a disk toggle (SKILL.md <-> SKILL.md.disabled) so a live reloadSkills()
  // reflects it and every other (incl. plugin) skill is untouched.
  if (req.method === "GET" && path === "/app/api/skills") {
    return jsonRes({ skills: listSkills(msCtx) }, ctx, req);
  }
  if (req.method === "GET" && path === "/app/api/skill") {
    const name = new URL(req.url).searchParams.get("name") || "";
    try { return jsonRes(await readSkill(msCtx, name), ctx, req); }
    catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }
  if (req.method === "POST" && path === "/app/api/skill") {
    let b: any = {}; try { b = await req.json(); } catch {}
    try {
      const r = await writeSkill(msCtx, String(b.name || ""), String(b.content ?? ""), !!b.create);
      if (b.reloadId) { const live = get(String(b.reloadId)); if (live) await live.reloadSkills(); } // pick up the change live
      return jsonRes({ ok: true, ...r }, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }
  if (req.method === "POST" && path === "/app/api/skill/enabled") {
    let b: any = {}; try { b = await req.json(); } catch {}
    try {
      const r = await setSkillEnabled(msCtx, String(b.name || ""), !!b.enabled);
      if (b.reloadId) { const live = get(String(b.reloadId)); if (live) await live.reloadSkills(); }
      return jsonRes({ ok: true, ...r }, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }

  // --- Spawned work (subagents / workflows / spawned tabs started BY a chat) ---
  // One list per conversation, and a reader that replays any single item into the same
  // normalized AppEvent array /app/api/conversation returns, so the UI reuses its renderer.
  // Every path is assembled from validated ids and guarded to ~/.claude/projects inside spawned.ts.
  if (req.method === "GET" && path === "/app/api/spawned") {
    const id = new URL(req.url).searchParams.get("id") || "";
    try {
      const r = await listSpawned(spawnedIn(id), id);
      if ("error" in r) return jsonRes(r, ctx, req, r.error === "not found" ? 404 : 400);
      return jsonRes(r, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }
  if (req.method === "GET" && path === "/app/api/spawned/transcript") {
    const u = new URL(req.url);
    const id = u.searchParams.get("id") || "";
    const key = u.searchParams.get("key") || "";
    const sinceRaw = u.searchParams.get("since");
    const since = sinceRaw == null ? null : parseInt(sinceRaw, 10);
    try {
      const r = await getSpawnedTranscript(spawnedIn(id), id, key, Number.isInteger(since as number) ? (since as number) : null);
      if ("error" in r) return jsonRes({ error: r.error }, ctx, req, r.status || 400);
      return jsonRes(r, ctx, req);
    } catch (e: any) { return jsonRes({ error: String(e?.message || e) }, ctx, req, 400); }
  }

  // #region wrapped: the yearly recap. The scan runs in its own process (wrapped-scan.ts); this only reads the result and starts it.
  if ((path === "/app/api/wrapped" || path.startsWith("/app/api/wrapped/")) && ctx.configPath) {
    const body = req.method === "POST" && path.endsWith("/seen") ? await req.json().catch(() => null) : undefined;
    const r = wrappedApi(req.method, new URL(req.url).searchParams, path.slice("/app/api/wrapped".length), ctx.configPath, { body });
    return jsonRes(r.body, ctx, req, r.status);
  }
  // #endregion

  // --- Voice mode proxies (owner-gated above). Forward to the loopback Whisper/Kokoro
  //     services so the mic audio + synthesized speech never leave the box unproxied. ---
  if (req.method === "POST" && path === "/app/api/stt") {
    if (!ctx.sttUrl) return jsonRes({ error: "stt not configured" }, ctx, req, 503);
    try {
      const body = await req.arrayBuffer(); // multipart form-data with the recorded clip
      const up = await fetch(ctx.sttUrl.replace(/\/$/, "") + "/transcribe", {
        method: "POST",
        headers: { "content-type": req.headers.get("content-type") || "application/octet-stream" },
        body,
      });
      const text = await up.text();
      return new Response(text, { status: up.status, headers: { ...ctx.cors(req), "Content-Type": "application/json", "Cache-Control": "no-store" } });
    } catch (e: any) {
      return jsonRes({ error: "stt upstream: " + (e?.message || e) }, ctx, req, 502);
    }
  }
  // Live dictation: raw PCM16 chunks with a session id, running transcript back. Query string is
  // forwarded as-is (sid + final) so the STT service owns all the segmenting state.
  if (req.method === "POST" && path === "/app/api/stt/live") {
    if (!ctx.sttUrl) return jsonRes({ error: "stt not configured" }, ctx, req, 503);
    try {
      const u = new URL(req.url);
      const body = await req.arrayBuffer();
      const up = await fetch(ctx.sttUrl.replace(/\/$/, "") + "/live" + u.search, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body,
      });
      const text = await up.text();
      return new Response(text, { status: up.status, headers: { ...ctx.cors(req), "Content-Type": "application/json", "Cache-Control": "no-store" } });
    } catch (e: any) {
      return jsonRes({ error: "stt upstream: " + (e?.message || e) }, ctx, req, 502);
    }
  }
  // Tidy a finished dictation: punctuation, filler, spoken commands, project names. Falls back to
  // the raw transcript on any failure, so the composer always ends up with the user's words.
  if (req.method === "POST" && path === "/app/api/stt/cleanup") {
    try {
      const b: any = await req.json();
      // Fired when the mic opens, not when it closes: the cleanup process is slow to start and fast
      // to answer, so it starts while the user is still speaking.
      if (b?.warm) { warmDictation(); return jsonRes({ ok: true }, ctx, req); }
      const raw = String(b?.text || "");
      if (!raw.trim()) return jsonRes({ text: "" }, ctx, req);
      const text = await cleanDictation(raw);
      return jsonRes({ text }, ctx, req);
    } catch (e: any) {
      return jsonRes({ error: "cleanup: " + (e?.message || e) }, ctx, req, 500);
    }
  }
  if (req.method === "POST" && path === "/app/api/tts") {
    if (!ctx.ttsUrl) return jsonRes({ error: "tts not configured" }, ctx, req, 503);
    try {
      const body = await req.arrayBuffer(); // {text, voice?, speed?}
      const up = await fetch(ctx.ttsUrl.replace(/\/$/, "") + "/speak", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      if (!up.ok) { const t = await up.text(); return new Response(t, { status: up.status, headers: { ...ctx.cors(req), "Content-Type": "application/json" } }); }
      return new Response(up.body, { status: 200, headers: { ...ctx.cors(req), "Content-Type": "audio/wav", "Cache-Control": "no-store" } });
    } catch (e: any) {
      return jsonRes({ error: "tts upstream: " + (e?.message || e) }, ctx, req, 502);
    }
  }

  if (req.method === "GET" && path === "/app/api/titles") {
    const t = await loadTitles(ctx.titlesFile);
    return jsonRes({ titles: t }, ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/title") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    if (!id) return jsonRes({ error: "id required" }, ctx, req, 400);
    const t = await loadTitles(ctx.titlesFile);
    const title = String(b.title ?? "").trim().slice(0, 200);
    if (title) t[id] = title; else delete t[id]; // empty title clears the override
    await saveTitles(ctx.titlesFile);
    indexCache.delete(ctx); // the chips show the new name at their next read
    return jsonRes({ ok: true, title: t[id] || null }, ctx, req);
  }

  // Live context-window usage (for the pie + compaction hint). available:false when the chat isn't
  // live in memory or the SDK build lacks getContextUsage.
  if (req.method === "GET" && path === "/app/api/context") {
    const id = new URL(req.url).searchParams.get("id") || "";
    const conv = id ? get(id) : undefined;
    if (!conv) return jsonRes({ available: false }, ctx, req);
    const cu = await conv.contextUsage();
    if (!cu) return jsonRes({ available: false }, ctx, req);
    return jsonRes({ available: true, total: cu.total_tokens, max: cu.raw_max_tokens, percentage: cu.percentage, categories: cu.categories, overLimit: cu.over_limit || null }, ctx, req);
  }
  // Manually compact the live conversation (frees context). No-op if the chat isn't live.
  if (req.method === "POST" && path === "/app/api/compact") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    if (!conv) return jsonRes({ error: "no live conversation to compact" }, ctx, req, 400);
    conv.compact();
    return jsonRes({ ok: true }, ctx, req);
  }
  // Live per-conversation status (thinking / waiting-for-input) for the sidebar indicators.
  // The chat registry: the chats open on this server, on every provider (claude-agents reads it).
  if (req.method === "GET" && path === "/app/api/chats") return jsonRes({ chats: await chatRows(ctx) }, ctx, req);
  if (req.method === "GET" && path === "/app/api/chat-index") {
    const asked = new URL(req.url).searchParams.getAll("id").filter((id) => /^[A-Za-z0-9-]{6,80}$/.test(id)).slice(0, 50);
    return jsonRes({ chats: await chatIndex(ctx, asked) }, ctx, req);
  }
  if (req.method === "GET" && path === "/app/api/chat-map/artifact") {
    const q = new URL(req.url).searchParams, found = chatArtifact(q.get("chat") ?? "", q.get("id") ?? "");
    return jsonRes(found ?? { error: "Not found" }, ctx, req, found ? 200 : 404);
  }
  if (req.method === "GET" && path === "/app/api/map-search") {
    try { return jsonRes({ results: await mapSearch(ctx, new URL(req.url).searchParams.get("q") ?? "") }, ctx, req); }
    catch (e) { console.error("[map-search]", e); return jsonRes({ error: "Search failed" }, ctx, req, 500); }
  }
  if (req.method === "GET" && path === "/app/api/chat-map/stack") {
    const id = new URL(req.url).searchParams.get("id") ?? "", items = await chatMapStack(ctx, id);
    return jsonRes(items ? { id, items } : { error: "Not found" }, ctx, req, items ? 200 : 404);
  }
  if (path === "/app/api/chat-map/places" && (req.method === "GET" || req.method === "POST")) {
    try {
      if (req.method === "GET") return jsonRes(readMapPlaces(placesFile(ctx)), ctx, req);
      let b: any = {}; try { b = await req.json(); } catch {}
      return jsonRes(addMapPlaces(placesFile(ctx), b.places), ctx, req);
    } catch (e) { console.error("[map-places]", e); return jsonRes({ error: "Places not saved" }, ctx, req, 500); }
  }
  if (req.method === "GET" && path === "/app/api/project-icon") {
    const res = await handleProjectIconRoute(req, path, {
      store: projectIcons,
      overridesFile: iconsFile(ctx),
      projects: mapProjects.get(ctx) ?? new Map(),
      cors: ctx.cors(req),
    });
    if (res) return res;
  }
  // What the map made of a project's image (a usable silhouette or not): only the browser can tell.
  if (req.method === "POST" && path === "/app/api/project-icon/result") {
    try {
      const b = (await req.json().catch(() => null)) as { project?: unknown; v?: unknown; ok?: unknown; reason?: unknown } | null;
      if (!b || typeof b.project !== "string" || typeof b.v !== "string" || typeof b.ok !== "boolean") return jsonRes({ error: "Bad result" }, ctx, req, 400);
      const circle = b.project.replace(/^project:/, ""), root = mapProjects.get(ctx)?.get(circle), file = iconsFile(ctx);
      const kept = file && root !== undefined && (await recordMaskResult(projectIcons, file, circle, root, b.v, b.ok, typeof b.reason === "string" ? b.reason : undefined));
      if (!kept) return jsonRes({ error: "Icon not found" }, ctx, req, 404);
      if (!b.ok) polls.get(ctx)?.clear();
      return jsonRes({ ok: true }, ctx, req);
    } catch (e) { console.error("[project-icons]", e); return jsonRes({ error: "Result not saved" }, ctx, req, 500); }
  }
  // Card mutations for jobs and the map UI. Owner-gated with no chat-id check because background
  // scripts have no chat identity; card ids are unguessable UUIDs. The map (/app/api/chat-map) is the reader.
  if (req.method === "POST" && path === "/app/api/cards/update") {
    try {
      const b = await req.json().catch(() => null) as { id?: unknown; value?: unknown; max?: unknown; text?: unknown; eta?: unknown; eta_minutes?: unknown; tone?: unknown; minutes?: unknown } | null;
      if (!b || typeof b !== "object") return jsonRes({ error: "Body required" }, ctx, req, 400);
      const r = updateCard(cardsFile(ctx), {
        id: typeof b.id === "string" ? b.id : "",
        ...(b.value !== undefined ? { value: b.value as number | null } : {}),
        ...(b.max !== undefined ? { max: b.max as number | null } : {}),
        ...(b.text !== undefined ? { text: b.text as string | null } : {}),
        ...(b.eta !== undefined ? { eta: b.eta as number | string | null } : {}),
        ...(b.eta_minutes !== undefined ? { eta_minutes: b.eta_minutes as number | null } : {}),
        ...(b.tone !== undefined ? { tone: b.tone as string | null } : {}),
        ...(b.minutes !== undefined ? { minutes: b.minutes as number } : {}),
      });
      if ("error" in r) return jsonRes({ error: r.error }, ctx, req, r.status);
      return jsonRes({ ok: true, card: r.card }, ctx, req);
    } catch (e) { console.error("[cards]", e); return jsonRes({ error: "Card not updated" }, ctx, req, 500); }
  }
  if (req.method === "POST" && path === "/app/api/cards/dismiss") {
    try {
      const b = await req.json().catch(() => null) as { id?: unknown } | null;
      const r = dismissCard(cardsFile(ctx), typeof b?.id === "string" ? b.id : "");
      if ("error" in r) return jsonRes({ error: r.error }, ctx, req, r.status);
      return jsonRes({ ok: true }, ctx, req);
    } catch (e) { console.error("[cards]", e); return jsonRes({ error: "Card not dismissed" }, ctx, req, 500); }
  }
  if (req.method === "GET" && path === "/app/api/chat-map") {
    const q = new URL(req.url).searchParams, focus = q.get("focus") ?? "";
    let body = await chatMapBody(ctx, q.get("tails") === "1", /^[A-Za-z0-9-]{6,80}$/.test(focus) ? focus : "");
    if (q.has("pv")) body = withPlaces(placesFile(ctx), body, Number(q.get("pv")));
    return new Response(body, { headers: { ...ctx.cors(req), "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }
  if (req.method === "GET" && path === "/app/api/statuses") {
    return jsonRes({ statuses: liveStatuses() }, ctx, req);
  }
  // Owner's rolling 5-hour output tokens + a link to the full usage page (terminal-side dashboard),
  // plus the claude.ai subscription rate-limit windows (the real "session limit" — 5-hour + weekly),
  // sourced live from the SDK /usage API. `subscription` is null until the first background fetch lands.
  if (req.method === "GET" && path === "/app/api/ration") return jsonRes(readRation() ?? { active: false }, ctx, req);
  if (req.method === "GET" && path === "/app/api/usage") {
    const u = ctx.ownerUsage?.();
    const subscription = getSubscriptionUsage();
    const activeUsers = ctx.activeUsers?.() ?? null;
    const warnPct = ctx.subscriptionWarnPct ?? 70;
    return jsonRes({ ...(u ? { available: true, ...u } : { available: false }), subscription, activeUsers, warnPct }, ctx, req);
  }

  // Notices newer than `since`, which of them were seen, and the push kinds.
  if (path === "/app/api/notices" && (req.method === "GET" || req.method === "POST")) {
    const n = appNotices();
    if (!n) return jsonRes({ error: "notices are off" }, ctx, req, 404);
    let since = Number(new URL(req.url).searchParams.get("since")) || 0;
    if (req.method === "POST") {
      const b = await req.json().catch(() => null) as { seen?: unknown; push?: Record<string, unknown> } | null;
      if (!b) return jsonRes({ error: "body required" }, ctx, req, 400);
      if (Array.isArray(b.seen)) n.seen(b.seen.map(String));
      if (b.push && typeof b.push === "object") n.setPrefs(b.push);
      since = Number.MAX_SAFE_INTEGER; // a write answers with the state, not with the list again
    }
    return jsonRes(n.since(since), ctx, req);
  }

  if (req.method === "GET" && path === "/app/api/favorites") {
    const f = await loadFavs(ctx.favoritesFile);
    return jsonRes({ favorites: [...f] }, ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/favorites") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    if (!id) return jsonRes({ error: "id required" }, ctx, req, 400);
    const f = await loadFavs(ctx.favoritesFile);
    if (b.fav) f.add(id); else f.delete(id);
    await saveFavs(ctx.favoritesFile);
    return jsonRes({ favorites: [...f] }, ctx, req);
  }

  if (path === "/app/api/browser" && (req.method === "GET" || req.method === "POST")) {
    const a = await browserRoute(req);
    return jsonRes(a.body, ctx, req, a.status);
  }

  if (path === "/app/api/terminal" && (req.method === "GET" || req.method === "POST")) {
    // a chat's shell starts in the chat's folder
    const cwdOf = async (id: string) => { const t = get(id)?.cwd; if (t) return t; const f = findTranscript(ctx, id); return f ? (await convMeta(f.path)).cwd || undefined : undefined; };
    const a = await terminalRoute(req, cwdOf);
    return jsonRes(a.body, ctx, req, a.status);
  }

  // The update dialog (app/updates.ts): the last version this person saw, on the server so that every device knows.
  if (path === "/app/api/updates" && (req.method === "GET" || req.method === "POST")) {
    const file = join(dirname(ctx.mcpFile), "claude-app-update-seen.json");
    let seen: string | null = null;
    try { const v = (JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version; if (typeof v === "string") seen = v; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[updates] seen version not read:", e); }
    if (req.method === "POST") {
      const b = await req.json().catch(() => null) as { version?: unknown } | null, v = b?.version;
      if (typeof v !== "string" || !/^\d+(\.\d+){1,2}$/.test(v)) return jsonRes({ error: "version required" }, ctx, req, 400);
      if (compareVersions(v, seen ?? "0") > 0) { seen = v; writeFileSync(file, JSON.stringify({ version: v })); } // an old page never moves it back
    }
    return jsonRes({ seen }, ctx, req);
  }

  // Read markers. GET returns the whole {id: lastReadMs} map; POST merges one or many, keeping the
  // MAX per id so the most-recent read on any device wins and a stale device can never un-read a chat.
  if (req.method === "GET" && path === "/app/api/reads") {
    return jsonRes({ reads: await loadReads(ctx.readsFile) }, ctx, req);
  }
  if (req.method === "POST" && path === "/app/api/reads") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const m = await loadReads(ctx.readsFile);
    const incoming: Record<string, unknown> = (b && typeof b.reads === "object" && b.reads) ? b.reads
      : (b && b.id) ? { [String(b.id)]: b.at ?? Date.now() } : {};
    let changed = false;
    for (const [id, at] of Object.entries(incoming)) {
      const t = Number(at);
      if (!id || !Number.isFinite(t)) continue;
      if (t > (m[id] || 0)) { m[id] = t; changed = true; }
    }
    if (changed) await saveReads(ctx.readsFile);
    return jsonRes({ reads: m }, ctx, req);
  }

  if (req.method === "GET" && path === "/app/api/conversations") {
    // Paginated (infinite scroll). ?offset=N walks the mtime-sorted row list; ?limit caps the
    // page. Rows without a usable title are skipped, so nextOffset tracks rows CONSUMED (not
    // items emitted) and the client feeds it straight back for the next page.
    const url = new URL(req.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 40, 1), 100);
    const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
    return jsonRes(await conversationPage(ctx, offset, limit), ctx, req);
  }

  // Delete a conversation: remove its transcript (+ any subagents sidecar dir) and drop it from
  // favorites/titles. Guarded to the data dir and refuses agent/automation dirs.
  if (req.method === "POST" && path === "/app/api/delete") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    if (!/^[A-Za-z0-9-]{6,}$/.test(id)) return jsonRes({ error: "bad id" }, ctx, req, 400);
    const t = findTranscript(ctx, id);
    if (!t && !readHandoff(id)) return jsonRes({ error: "not found" }, ctx, req, 404);
    if (!t) { discard(id); deleteHandoff(id); notifyListChanged(); return jsonRes({ ok: true }, ctx, req); }
    const pdir = dirname(t.path); // Claude projects dir or a plug-in provider transcript dir
    if (ctx.hideProjectDirs.some((d) => pdir === d || pdir.startsWith(d + "/"))) return jsonRes({ error: "forbidden" }, ctx, req, 403);
    try { get(id)?.close(); } catch {} // stop a live session first
    try { unlinkSync(t.path); } catch {}
    try { rmSync(join(pdir, id), { recursive: true, force: true }); } catch {} // subagents/<id> sidecar dir
    deleteHandoff(id);
    dropCheckpoints(id);
    const favs = await loadFavs(ctx.favoritesFile); if (favs.delete(id)) await saveFavs(ctx.favoritesFile);
    const titles = await loadTitles(ctx.titlesFile); if (titles[id]) { delete titles[id]; await saveTitles(ctx.titlesFile); }
    return jsonRes({ ok: true }, ctx, req);
  }

  // Sidebar search: chats by title, and messages by word or word beginning, both from the index (no chat file is read here).
  if (req.method === "GET" && path === "/app/api/search") {
    const q = (new URL(req.url).searchParams.get("q") || "").trim().slice(0, 200);
    if (q.length < 2) return jsonRes({ q, titles: [], results: [] }, ctx, req);
    try {
      const search = startSearch(ctx);
      if (!search) return jsonRes({ q, titles: [], results: [], error: "no search index" }, ctx, req, 503);
      if (Date.now() - searchSynced > 15_000) syncSearch(search); // what was just written is found by the next request
      const progress = search.progress(); // before the search: a build that ends during it leaves this answer short
      const found = await searchChats(ctx, search.index, q);
      return jsonRes({ q, ...found, ...(progress === null ? {} : { indexing: true, progress }) }, ctx, req);
    } catch (e) {
      console.error("[search]", e);
      return jsonRes({ q, titles: [], results: [], error: (e as Error).message }, ctx, req, 500);
    }
  }

  // Replay a past conversation into the normalized event list the UI renders.
  if (req.method === "GET" && path.startsWith("/app/api/conversation/")) {
    const id = decodeURIComponent(path.slice("/app/api/conversation/".length));
    const found = findTranscript(ctx, id);
    const live = get(id);
    // A chat whose first message was just sent has no transcript until its process is up: it opens
    // (on any screen) with that message, and the stream carries the rest.
    const copied = readHandoff(id);
    if (!found && !live?.firstText && !copied) return jsonRes({ error: "not found" }, ctx, req, 404);
    const own: AppEvent[] = found ? await replayTranscript(found.path) : live?.firstText ? [{ t: "user", text: live.firstText.replace(HIDDEN_TAG, "") }] : [];
    // a chat carried over from another provider shows the copied turns first
    const events: AppEvent[] = copied ? [...copied.events, { t: "model", model: copied.model }, ...own] : own;
    const meta: ConvMeta = found ? await convMeta(found.path) : { title: null, cwd: live?.cwd ?? copied!.cwd, first: live?.firstText ?? null };
    if (copied) meta.title = (await loadTitles(ctx.titlesFile))[id] ?? copied.title;
    const chosen = (await loadModelChoices(modelChoicesFile))[id];
    const cur = get(id);
    if (chosen && !cur) {
      // Swap the trailing concrete-model event for the user's choice (same index, so delta cursors hold).
      let i = events.length - 1;
      while (i >= 0 && events[i].t !== "model") i--;
      if (i >= 0) events[i] = { t: "model", model: chosen } as AppEvent; else events.push({ t: "model", model: chosen } as AppEvent);
    }
    // Delta fetch: `?since=<cursor>` returns only the events after the caller's cursor (chat-cursor.ts).
    // Folding that tail onto the caller's already-reduced items gives the same result as reducing the
    // whole thing. Reopening a long chat then costs a few KB instead of the whole transcript, which is
    // what makes it survive a weak link. A cursor that does not match the start of this list (none, an
    // old format, history cut or changed) gets a full send with delta:false.
    // `?meta=1` answers with the cursor and nothing else. A conversation the app streamed live has an
    // untrustworthy cursor (live events are not transcript events), and re-establishing it by pulling
    // the whole transcript would cost hundreds of KB on exactly the link we are trying to protect.
    // This costs about 20 bytes instead.
    if (new URL(req.url).searchParams.get("meta") === "1") {
      return jsonRes({ sessionId: id, cwd: meta.cwd, title: meta.aiTitle || meta.title || meta.first, cur: found ? cursorOf(events) : "", live: !!cur, busy: !!cur?.busy, epoch: cur?.epoch ?? null, seq: cur?.seq ?? -1 }, ctx, req);
    }
    const params = new URL(req.url).searchParams;
    const tail = found ? eventsAfter(events, params.get("since")) : null;
    const delta = tail !== null;
    // An answer to a page about a running turn also carries its half-written blocks (read after the
    // transcript, in the same tick as `seq`), so the client's items and stream cursor agree. A block
    // the transcript already holds word for word is skipped. `partial` tells the client its cursor is
    // not a transcript cursor. The service worker and the prewarm store a cursor, so they ask without it.
    let partial: AppEvent[] = [];
    if (cur?.busy && params.get("src") !== "sw") {
      const done = new Set(events.filter((e) => e.t === "text" || e.t === "thinking").slice(-20).map((e) => (e as { text: string }).text));
      partial = [...cur.openBlocks().filter((e) => !done.has((e as { text: string }).text)), ...cur.heldEvents()];
    }
    return bigJsonRes({
      sessionId: id, cwd: meta.cwd, title: meta.aiTitle || meta.title || meta.first,
      events: [...(tail ?? events), ...partial],
      delta, cur: found ? cursorOf(events) : "", partial: partial.length > 0 || !found, // no transcript: not a transcript cursor either
      live: !!cur, busy: !!cur?.busy, pendingAsks: cur?.listPendingAsks() || [], pendingWidgets: cur?.listPendingWidgets() || [],
      epoch: cur?.epoch ?? null, seq: cur?.seq ?? -1, phase: cur?.phase ?? "idle", model: cur?.turnModel ?? chosen ?? lastModelEvent(events),
      modelChoice: cur?.model ?? chosen ?? null, plan: cur?.plan ?? null,
      planChoice: chatPlan(chatProvider(id), cur?.planChoice ?? planChoices[id]),
      effort: (cur ? cur.effort : effortChoice(id)) ?? "auto",
    }, ctx, req);
  }

  // Start a chat: brand-new (no resume) or resume an existing session id. Kicks the first turn.
  if (req.method === "POST" && path === "/app/api/start") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const rawText = String(b.text ?? "").trim();
    if (!rawText) return jsonRes({ error: "empty message" }, ctx, req, 400);
    const dup = dedupSeen(b.cid); // a redelivery of an already-processed turn -> ack, do not send again
    if (dup) { tlog("dedup", { route: "start", conv: dup.id, cid: shortCid(b.cid) }); return jsonRes({ id: dup.id, deduped: true }, ctx, req); }
    const text = b.voice ? decorateVoiceTurn(rawText, b.voice) : rawText; // voice mode -> append the brief/TTS directive
    // Only the browser sends human:true. Every other caller (restart-wake, the redeploy script,
    // subscription-resume, ct-auto-update, any future script) is automated by default and renders
    // as a grey notice, so a new sender can never show as the user (user-rows.ts).
    const human = b.human === true;
    const asked: string | undefined = b.resume && /^[A-Za-z0-9-]{6,}$/.test(b.resume) ? b.resume : undefined;
    // A carried-over chat has no session yet: its first message starts one under its own id.
    const unstarted = asked && !findTranscript(ctx, asked) ? readHandoff(asked) : null;
    const resume = unstarted ? undefined : asked;
    // One process per session id: a session a terminal tab (or any other process) runs is never
    // resumed in a second process here (session-lock.ts; 2026-11-21, session a336eb2d ran twice).
    if (resume) {
      const held = sessionHolders(resume);
      if (held.length) { tlog("reject", { route: "start", conv: resume, cid: shortCid(b.cid), why: "held", pid: held[0].pid, entrypoint: held[0].entrypoint }); return jsonRes({ error: heldMessage(held[0]), code: "held", pid: held[0].pid }, ctx, req, 409); }
    }
    let transcriptCwd: string | null = null;
    if (resume) { const found = findTranscript(ctx, resume); if (found) transcriptCwd = (await convMeta(found.path)).cwd || null; }
    // A new chat started in a circle of the chat map: it runs in the circle's root and its first message carries pointers to what the circle holds.
    const wanted: string | null = !asked && typeof b.circle === "string" && b.circle ? b.circle : null;
    const circle = wanted ? await circleStart(ctx, wanted) : null;
    if (wanted && !circle) return jsonRes({ error: "Unknown circle" }, ctx, req, 400);
    const cwd = circle?.cwd ?? unstarted?.cwd ?? startCwd({ resume: !!resume, transcriptCwd, clientCwd: b.cwd, defaultCwd: ctx.defaultCwd });
    // A resume that names no model (a restart wake) keeps the chat's pick.
    const kept = resume ? (await loadModelChoices(modelChoicesFile))[resume] : undefined;
    const model: string | undefined = typeof b.model === "string" && b.model && b.model !== "default" ? b.model : unstarted?.model ?? kept;
    // A saved chat keeps its provider: a Claude chat cannot resume on a Codex model or the reverse.
    if (resume && model && (providerForSession(resume)?.spec.id ?? "claude") !== (providerForModel(model)?.spec.id ?? "claude")) return jsonRes({ error: "Model from another provider: new chat needed", code: "provider" }, ctx, req, 409);
    // if already live under this session id, just send into it
    const existing = asked ? get(asked) : undefined;
    // A provider's spent ration stops a chat's first message too: Claude's is stopped by the CLI's prompt
    // hook, a provider's CLI has none.
    const other = existing?.providerId() ?? (resume ? providerForSession(resume)?.spec.id : providerForModel(model)?.spec.id);
    if (other) {
      const asks = existing?.model ?? model ?? (resume ? modelChoices?.[resume] : undefined) ?? "";
      const refusal = providerRefusal(other, asks, existing?.planChoice ?? (typeof b.plan === "string" ? b.plan : resume ? planChoices[resume] : undefined));
      if (refusal) return jsonRes(rationBody(other, asks, refusal), ctx, req, 429);
      const connect = noPlan(other, existing?.planChoice ?? (typeof b.plan === "string" ? b.plan : resume ? planChoices[resume] : undefined));
      if (connect) return jsonRes({ error: connect, code: "plan", provider: other }, ctx, req, 409);
    }
    const effort = typeof b.effort === "string" ? asEffort(b.effort) : resume ? effortChoice(resume) : undefined;
    if (existing) {
      const existingId = existing.id;
      tlog("accept", { route: "start", conv: existingId, cid: shortCid(b.cid), chars: text.length, mode: "resumed-live" });
      existing.setClientTz(b.tz);
      if (typeof b.effort === "string") await existing.setEffort(effort);
      if (human) await attachRefs(ctx, get(existingId) ?? existing, text);
      const cur = get(existingId);
      if (cur && !cur.dropped) {
        cur.send(text, typeof b.cid === "string" ? b.cid : undefined, human);
        if (human) typedChats(ctx).add(cur.id);
        dedupRecord(b.cid, cur.id);
        return jsonRes({ id: cur.id, resumed: true }, ctx, req);
      }
    }
    // The chat's plan: the sender's pick, else the plan this chat was last set to, else the selection.
    const plan: string | undefined = typeof b.plan === "string" ? b.plan : resume ? planChoices[resume] : undefined;
    const conv = getOrCreate(resume || unstarted?.id || null, { cwd, model, plan, effort, resume, spawnName: resume ? loadSpawned(ctx)[resume] : undefined, notifier: ctx.notifyAsk, mcpFile: ctx.mcpFile });
    const convId = conv.id;
    tlog("accept", { route: "start", conv: convId, cid: shortCid(b.cid), chars: text.length, mode: resume ? "resume" : "new" });
    conv.setClientTz(b.tz);
    if (circle) { circlesOfChats(ctx).set(convId, circle.id); setCircleContext(convId, circle.block); }
    if (human) await attachRefs(ctx, conv, text);
    const cur = get(convId);
    if (!cur || cur.dropped) return jsonRes({ error: "chat closed" }, ctx, req, 409);
    void cur.run(text, typeof b.cid === "string" ? b.cid : undefined, human);
    if (human) typedChats(ctx).add(cur.id);
    dedupRecord(b.cid, cur.id);
    if (!resume && !unstarted) notifyListChanged(); // a new chat exists from this moment, on every screen
    return jsonRes({ id: cur.id, cwd, model: model || null, epoch: cur.epoch }, ctx, req);
  }

  // Follow-up turn into an already-open conversation.
  if (req.method === "POST" && path === "/app/api/send") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    if (!conv) return jsonRes({ error: "no live conversation for id (start or resume it first)" }, ctx, req, 409);
    const convId = conv.id;
    const rawText = String(b.text ?? "").trim();
    if (!rawText) return jsonRes({ error: "empty message" }, ctx, req, 400);
    const refused = messageRefusal(conv.providerId(), conv.model ?? "", conv.planChoice);
    if (refused) return jsonRes(refused.body, ctx, req, refused.status);
    if (dedupSeen(b.cid)) { tlog("dedup", { route: "send", conv: convId, cid: shortCid(b.cid) }); return jsonRes({ ok: true, id: convId, deduped: true }, ctx, req); } // redelivery -> ack, don't re-send
    tlog("accept", { route: "send", conv: convId, cid: shortCid(b.cid), chars: rawText.length });
    conv.setClientTz(b.tz);
    const sent = b.voice ? decorateVoiceTurn(rawText, b.voice) : rawText;
    if (b.human === true) await attachRefs(ctx, conv, sent);
    const cur = get(convId);
    if (!cur || cur.dropped) return jsonRes({ error: "no live conversation for id (start or resume it first)" }, ctx, req, 409);
    cur.send(sent, typeof b.cid === "string" ? b.cid : undefined, b.human === true); // voice mode -> append the brief/TTS directive
    if (b.human === true) typedChats(ctx).add(cur.id);
    dedupRecord(b.cid, cur.id);
    return jsonRes({ ok: true, id: cur.id }, ctx, req);
  }

  // Edit an earlier user turn and re-run from there (full rollback): roll files back to that turn's
  // checkpoint, fork the transcript so the turn and everything after it are dropped, then run the
  // edited text. index = 0-based ordinal among user turns (matches the UI's user bubbles). The new
  // forked session id arrives on the stream (init), which rebinds the client automatically.
  if (req.method === "POST" && path === "/app/api/edit") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    const uuid = String(b.uuid || "");
    const rawText = String(b.text ?? "").trim();
    if (!id || !uuid || !rawText) return jsonRes({ error: "id, uuid and text required" }, ctx, req, 400);
    if (dedupSeen(b.cid)) return jsonRes({ ok: true, id, deduped: true }, ctx, req);
    // A provider session cannot be cut at a message: its own history would keep the removed turns.
    if (noRewind(id)) return jsonRes({ error: "Edit not supported for this model" }, ctx, req, 400);
    const found = findTranscript(ctx, id);
    if (!found) return jsonRes({ error: "no transcript for id" }, ctx, req, 404);
    const points = await resolveEditPoints(found.path, uuid);
    if (!points) { tlog("reject", { route: "edit", conv: id, uuid, why: "no such message" }); return jsonRes({ error: "message not found" }, ctx, req, 404); }
    const meta = await convMeta(found.path);
    let conv = get(id);
    if (!conv) { // booting it for the rewind would resume the id next to the process that runs it
      const held = sessionHolders(id);
      if (held.length) { tlog("reject", { route: "edit", conv: id, why: "held", pid: held[0].pid, entrypoint: held[0].entrypoint }); return jsonRes({ error: heldMessage(held[0]), code: "held", pid: held[0].pid }, ctx, req, 409); }
    }
    if (!conv) { conv = getOrCreate(id, { cwd: meta.cwd || ctx.defaultCwd, model: b.model || undefined, effort: effortChoice(id), resume: id, notifier: ctx.notifyAsk, mcpFile: ctx.mcpFile }); await conv.bootForRewind(); conv = get(id); }
    if (!conv || conv.dropped) return jsonRes({ error: "chat closed" }, ctx, req, 409);
    const text = b.voice ? decorateVoiceTurn(rawText, b.voice) : rawText;
    tlog("accept", { route: "edit", conv: conv.id, cid: shortCid(b.cid), chars: text.length, uuid });
    conv.setClientTz(b.tz);
    await attachRefs(ctx, conv, text); // the edit box is a person typing
    const cur = get(id);
    if (!cur || cur.dropped) return jsonRes({ error: "chat closed" }, ctx, req, 409);
    const rewind = await cur.editTurn(points.forkAtUuid, points.rewindToUuid, text, typeof b.cid === "string" ? b.cid : undefined, points.dropped);
    dedupRecord(b.cid, cur.id);
    return jsonRes({ ok: true, id: cur.id, rewind }, ctx, req);
  }

  // Delete a user turn and everything after it: the conversation goes back to how it was before
  // that message. Chat only, files on disk are left alone (Filip, 2026-10-26). A fork cannot do this:
  // the SDK writes a forked session only when its first new message is sent, so a fork with nothing
  // to send leaves no trace. Instead the live session is stopped and the transcript is cut right
  // after the last entry the kept history ends on. The cut tail is kept under DELETED_DIR.
  if (req.method === "POST" && path === "/app/api/delete-from") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || "");
    const uuid = String(b.uuid || "");
    if (!id || !uuid) return jsonRes({ error: "id and uuid required" }, ctx, req, 400);
    if (noRewind(id)) return jsonRes({ error: "Delete not supported for this model" }, ctx, req, 400);
    const found = findTranscript(ctx, id);
    if (!found) return jsonRes({ error: "no transcript for id" }, ctx, req, 404);
    const points = await resolveEditPoints(found.path, uuid);
    if (!points) { tlog("reject", { route: "delete-from", conv: id, uuid, why: "no such message" }); return jsonRes({ error: "message not found" }, ctx, req, 404); }
    if (!points.forkAtUuid) return jsonRes({ error: "first message: delete the conversation instead" }, ctx, req, 400);
    discard(id);
    await new Promise((r) => setTimeout(r, 500)); // let the stopped CLI process exit before the file is cut
    const buf = readFileSync(found.path);
    let pos = 0, cut = -1;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const end = nl < 0 ? buf.length : nl + 1;
      try { if (JSON.parse(buf.subarray(pos, end).toString("utf8")).uuid === points.forkAtUuid) cut = end; } catch { /* partial line */ }
      pos = end;
    }
    if (cut < 0) return jsonRes({ error: "could not find the cut point (reload and retry)" }, ctx, req, 409);
    try { mkdirSync(DELETED_DIR, { recursive: true }); writeFileSync(join(DELETED_DIR, `${id}-${Date.now()}.jsonl.cut`), buf.subarray(cut)); } catch { /* the cut still goes ahead */ }
    truncateSync(found.path, cut);
    providerForSession(id)?.spec.cut?.(id);
    tlog("accept", { route: "delete-from", conv: id, uuid, cutBytes: buf.length - cut });
    return jsonRes({ ok: true, id }, ctx, req);
  }

  // Live event stream (SSE). Must already be started (GET can't carry the first turn).
  if (req.method === "GET" && path.startsWith("/app/stream/")) {
    const id = decodeURIComponent(path.slice("/app/stream/".length));
    const conv = get(id);
    if (!conv) return new Response("data: " + JSON.stringify({ t: "error", message: "conversation not open" }) + "\n\n", { status: 404, headers: { ...ctx.cors(req), "Content-Type": "text/event-stream" } });
    // tail=1: reconnecting to a live conversation already rebuilt from transcript + pending
    // asks -> stream only future events so the current turn isn't rendered twice.
    const tail = new URL(req.url).searchParams.get("tail") === "1";
    return sseStream(conv, ctx, req, tail);
  }

  // Another provider's model on an open chat: a new chat on it, with the conversation copied. The
  // source stays as it is; nothing is sent until the person types.
  if (req.method === "POST" && path === "/app/api/handoff") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = String(b.id || ""), model = typeof b.model === "string" ? b.model : "";
    if (!/^[A-Za-z0-9-]{6,}$/.test(id) || !model) return jsonRes({ error: "id and model required" }, ctx, req, 400);
    const live = get(id), found = findTranscript(ctx, id), earlier = readHandoff(id);
    if (live?.busy) return jsonRes({ error: "Answer still running" }, ctx, req, 409);
    if (!found && !earlier) return jsonRes({ error: "Chat not found" }, ctx, req, 404);
    if ((providerForModel(model)?.spec.id ?? "claude") === chatProvider(id)) return jsonRes({ error: "Same provider" }, ctx, req, 400);
    const events = [...(earlier?.events ?? []), ...(found ? await replayTranscript(found.path) : [])];
    const meta: ConvMeta = found ? await convMeta(found.path) : { title: null, cwd: earlier!.cwd };
    const title = pickTitle(id, meta, await loadTitles(ctx.titlesFile), await loadAutoTitles(ctx.autoTitlesFile)) ?? earlier?.title ?? "Chat";
    const h = createHandoff({ source: id, model, cwd: meta.cwd || ctx.defaultCwd, title, events, by: providerById(chatProvider(id))?.spec.label ?? "Claude" });
    const titles = await loadTitles(ctx.titlesFile); titles[h.id] = title; await saveTitles(ctx.titlesFile);
    const choices = await loadModelChoices(modelChoicesFile);
    choices[h.id] = model;
    await Bun.write(modelChoicesFile, JSON.stringify(choices)).catch((e) => console.error("[handoff] model choice not saved:", e));
    tlog("accept", { route: "handoff", conv: h.id, from: id, copied: h.events.length });
    notifyListChanged();
    return jsonRes({ id: h.id, cwd: h.cwd, title, model }, ctx, req);
  }

  if (req.method === "POST" && path === "/app/api/model") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const id = b.id ? String(b.id) : "";
    const conv = id ? get(id) : undefined;
    // `effort` alone, or with a model: stored also for a chat that is not live, so a reload keeps it.
    if (typeof b.effort === "string") {
      const effort = asEffort(b.effort);
      if ((!effort && b.effort !== "auto") || !/^[A-Za-z0-9-]{6,}$/.test(id)) return jsonRes({ error: "Bad effort" }, ctx, req, 400);
      if (chatProvider(id) !== "claude") return jsonRes({ error: "Effort not supported for this model" }, ctx, req, 400);
      saveEffortChoice(id, effort);
      await conv?.setEffort(effort);
      if (b.model === undefined) return jsonRes({ ok: true, effort: b.effort }, ctx, req);
    }
    if (typeof b.model !== "string" || !b.model) return jsonRes({ error: "model required" }, ctx, req, 400);
    // Refused for a chat that is not live too: its next send would only fail then.
    if (id && (providerForModel(b.model)?.spec.id ?? "claude") !== chatProvider(id)) return jsonRes({ error: "Model from another provider: new chat needed", code: "provider" }, ctx, req, 409);
    const cur = id ? get(id) : undefined;
    if (!cur || cur.dropped) return jsonRes({ error: "no live conversation" }, ctx, req, 409);
    await cur.setModel(b.model);
    return jsonRes({ ok: true, model: b.model }, ctx, req);
  }

  if (req.method === "POST" && path === "/app/api/interrupt") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    if (conv) await conv.interrupt();
    return jsonRes({ ok: !!conv }, ctx, req);
  }

  if (req.method === "POST" && path === "/app/api/close") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    if (conv) conv.close();
    return jsonRes({ ok: !!conv }, ctx, req);
  }

  // The user tapped an option for an ask_user prompt -> unblock the tool + let Claude continue.
  if (req.method === "POST" && path === "/app/api/ask-answer") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const conv = b.id ? get(String(b.id)) : undefined;
    const askId = String(b.askId || "");
    const answer = String(b.answer ?? "");
    if (!conv || !askId) return jsonRes({ error: "id + askId required" }, ctx, req, 400);
    const card = conv.listPendingAsks().find((a) => a.askId === askId);
    const ok = conv.answerAsk(askId, answer, b.human === true);
    // a person's answer from the page can be quoted to another chat (user-quotes.ts); an approval card is not a question
    if (ok && b.human === true && card && !card.approval) noteTap(conv.id, card.question, answer);
    return jsonRes({ ok }, ctx, req);
  }

  // A plug-in widget card sent its data, or the person cancelled it: { id, widgetId, data? , cancel? }.
  // The data goes back to Claude as the tool result, so it is capped (files go through /app/api/upload).
  if (req.method === "POST" && path === "/app/api/widget-answer") {
    const raw = await req.text();
    if (raw.length > WIDGET_DATA_MAX + 4096) return jsonRes({ error: "Widget data over 1 MB" }, ctx, req, 413);
    let b: { id?: unknown; widgetId?: unknown; data?: unknown; cancel?: unknown } = {};
    try { b = JSON.parse(raw); } catch { return jsonRes({ error: "bad JSON" }, ctx, req, 400); }
    const conv = b.id ? get(String(b.id)) : undefined;
    const widgetId = String(b.widgetId || "");
    if (!conv || !widgetId) return jsonRes({ error: "id + widgetId required" }, ctx, req, 400);
    const ok = conv.answerWidget(widgetId, b.cancel ? { cancelled: true } : { data: b.data ?? null });
    return jsonRes({ ok }, ctx, req, ok ? 200 : 409);
  }

  // Plug-ins: what loaded (Settings and the client registry read this), and each plug-in's routes.
  if (req.method === "GET" && path === "/app/api/plugins") return jsonRes({ plugins: pluginInfos() }, ctx, req);
  if (req.method === "GET" && path.startsWith("/app/api/p-asset/")) return pluginAsset(path) ?? new Response("Not Found", { status: 404 });
  // Install, update, remove, switch on/off (Settings > Plug-ins). Each reloads every plug-in in place.
  if (req.method === "POST" && /^\/app\/api\/plugins\/(install|update|remove|enable)$/.test(path)) {
    let b: { url?: unknown; id?: unknown; enabled?: unknown } = {};
    try { b = await req.json(); } catch { return jsonRes({ error: "bad JSON" }, ctx, req, 400); }
    const op = path.split("/").pop();
    try {
      if (op === "install") { const info = await installPlugin(String(b.url || "").trim()); console.log(`[plugin] installed ${info.id} from ${String(b.url)}`); return jsonRes({ plugin: info, plugins: pluginInfos() }, ctx, req); }
      if (op === "update") await updatePlugin(String(b.id || ""));
      if (op === "remove") await removePlugin(String(b.id || ""));
      if (op === "enable") await setPluginEnabled(String(b.id || ""), b.enabled !== false);
      console.log(`[plugin] ${op} ${String(b.id)}`);
      return jsonRes({ plugins: pluginInfos() }, ctx, req);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[plugin] ${op} failed: ${msg}`);
      return jsonRes({ error: msg }, ctx, req, 400);
    }
  }
  if (path.startsWith("/app/api/p/")) {
    const r = await pluginRoute(req, path);
    if (r) { for (const [k, v] of Object.entries(ctx.cors(req))) r.headers.set(k, v); return r; }
  }

  // File upload into a conversation's cwd (so Claude can read it next turn). The file is the raw
  // request body, streamed to disk (upload-stream.ts): ?name=<file>&size=<bytes>&id=<conversation>&u=<upload id>.
  // A multipart form would be buffered whole, so it is refused.
  if (req.method === "POST" && path === "/app/api/upload") {
    if ((req.headers.get("content-type") || "").startsWith("multipart/")) return jsonRes({ error: "raw body expected" }, ctx, req, 400);
    const len = req.headers.get("content-length");
    if (len !== null && Number(len) > MAX_UPLOAD_BYTES) return jsonRes({ error: FILE_TOO_LARGE }, ctx, req, 413);
    const q = new URL(req.url).searchParams;
    const name = q.get("name") || "";
    if (!name) return jsonRes({ error: "no file name" }, ctx, req, 400);
    const id = q.get("id") || "";
    const conv = id ? get(id) : undefined;
    const destDir = join(conv?.cwd || ctx.defaultCwd, "uploads");
    const dest = join(destDir, safeUploadName(name));
    try { await streamToFile(req.body, dest, MAX_UPLOAD_BYTES, declaredSize(q.get("size"))); }
    catch (e) {
      if (e instanceof UploadTooLarge) return jsonRes({ error: FILE_TOO_LARGE }, ctx, req, 413);
      console.error("[upload]", dest, e instanceof Error ? e.message : e, `size=${q.get("size") ?? "?"} length=${len ?? "none"} via=${q.get("u") ? "worker" : "page"}`);
      if (e instanceof UploadIncomplete) return jsonRes({ error: e.message }, ctx, req, INCOMPLETE_STATUS);
      return jsonRes({ error: e instanceof Error ? e.message : String(e) }, ctx, req, 500);
    }
    return jsonRes({ ok: true, path: dest }, ctx, req);
  }

  // Download a file from within a conversation's cwd (guard traversal).
  if (req.method === "GET" && path === "/app/api/download") {
    const u = new URL(req.url);
    const id = u.searchParams.get("id") || "";
    const rel = u.searchParams.get("path") || "";
    const conv = id ? get(id) : undefined;
    const convId = conv?.id || id;
    let base = conv?.cwd || undefined;
    // Not live in memory (a historical conversation)? Recover its cwd from the transcript so
    // image previews in the chat log still resolve.
    if (!base && /^[A-Za-z0-9-]{6,}$/.test(id)) { const t = findTranscript(ctx, id); if (t) base = (await convMeta(t.path)).cwd || undefined; }
    base = base || ctx.defaultCwd;
    // "~/vault/note.md" is how Claude routinely writes a path; expand it before resolving, or it
    // lands under the chat's cwd and 404s. The traversal guard below still applies.
    const relPath = /^~(\/|$)/.test(rel) ? join(process.env.HOME || homedir(), rel.slice(1)) : rel;
    let target = resolve(relPath.startsWith("/") ? relPath : join(base, relPath)); // resolve() so a ".." in the path cannot walk out of a root
    // Traversal guard. The chat's own cwd always counts; the configured roots cover the rest of the
    // owner's filesystem, so a file Claude wrote outside the directory the chat happens to sit in
    // still resolves. A guest container ships no roots, so it keeps the old cwd-only behaviour.
    const under = (root: string) => target === root || target.startsWith(root.replace(/\/+$/, "") + "/");
    if (!under(base) && !ctx.downloadRoots.some(under)) return jsonRes({ error: "path outside conversation" }, ctx, req, 403);
    let f = Bun.file(target);
    // A miss on a relative link usually means Claude wrote it relative to the folder its shell had
    // cd'd into, not the chat's cwd. Every transcript line records the shell's cwd, so retry against
    // those, newest first. A path Claude percent-encoded in the markdown arrives still encoded, so a
    // decoded retry covers that too. Each candidate passes the same root check, so the retry cannot
    // reach anything a direct link could not.
    if (!(await f.exists())) {
      const tries: string[] = [];
      try { const dec = decodeURIComponent(relPath); if (dec !== relPath) tries.push(resolve(dec.startsWith("/") ? dec : join(base, dec))); } catch { /* malformed escape */ }
      const t = !relPath.startsWith("/") && findTranscript(ctx, convId);
      if (t) {
        const dirs = new Set<string>();
        for (const line of (await Bun.file(t.path).text()).split("\n").reverse()) { const m = /"cwd":"([^"]+)"/.exec(line); if (m) dirs.add(m[1]); }
        for (const d of dirs) tries.push(resolve(join(d, relPath)));
      }
      let hit = "";
      for (const c of tries) {
        const ok = (root: string) => c === root || c.startsWith(root.replace(/\/+$/, "") + "/");
        if ((ok(base) || ctx.downloadRoots.some(ok)) && (await Bun.file(c).exists())) { hit = c; break; }
      }
      if (!hit) return jsonRes({ error: "not found" }, ctx, req, 404);
      target = hit; f = Bun.file(target);
    }
    const name = target.split("/").pop() || "download";
    // Freshness: the path is stable, so when Claude overwrites a file at the same name (an edited
    // chart/SVG) the browser would serve the cached copy and the change would never show. An ETag
    // off mtime+size plus no-cache makes the browser revalidate every time: 304 when the bytes are
    // unchanged (cheap), a fresh body the moment they change.
    let etag = "";
    try { const st = statSync(target); etag = `"${Math.round(st.mtimeMs).toString(36)}-${st.size.toString(36)}"`; } catch { /* */ }
    if (etag && req.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { ...ctx.cors(req), ETag: etag, "Cache-Control": "no-cache" } });
    }
    // Images are usually rendered inline in the chat rather than saved, and "attachment" makes
    // opening one in a new tab download it instead of showing it. Everything else stays an
    // attachment so a click on a file card is still a download.
    // A file card's preview opens the file in a new tab, so PDFs and plain text render inline too.
    // HTML never does: served inline it would run script on this origin with the owner's session.
    const t = f.type || "";
    const inline = /^image\//.test(t) || t === "application/pdf" || t === "application/json" || (/^text\//.test(t) && !/html/.test(t));
    const safeName = name.replace(/[^A-Za-z0-9._-]/g, "_");
    return new Response(f, { headers: { ...ctx.cors(req), "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${safeName}"`, "Cache-Control": "no-cache", ...(etag ? { ETag: etag } : {}) } });
  }

  return new Response("Not Found", { status: 404, headers: ctx.cors(req) });
}
