// The host side of the Gemini shared plan for guests (core: shared-proxy.ts). agy in a guest container
// sends its Cloud Code calls here; the owner's access token is added on the way out. The token has the
// cloud-platform scope, so this is an allow-list: paths, body fields and part kinds agy 1.6.4 sends.
// The project is always the shared login's own, and the guest never sees it.
import { readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { ProxyAdmit, ProxyRequest, ProxyUsage, SharedProxy } from "../../plugins";
import { arr, obj, str, type Json } from "./acp";
import { AGY_HEADERS, statusOf, tokenFileOf, usage, type AuthDeps } from "./auth";

export const UPSTREAM = "https://daily-cloudcode-pa.googleapis.com";
const PROJECT_STAND_IN = "shared-project";
const MODEL_RE = /^(chat-)?gemini-[a-z0-9.-]+$/; // the ration and the quota bar weigh the Gemini group only

// Read-only calls agy makes at start and for `agy usage`.
const CONTROL = new Set(["loadCodeAssist", "listExperiments", "fetchAdminControls", "fetchUserInfo", "fetchAvailableModels", "retrieveUserQuotaSummary"]);
const INFERENCE: Record<string, string> = { streamGenerateContent: "?alt=sse", generateContent: "" };
const CONTROL_KEYS = ["project", "metadata", "cloudaicompanionProject", "mode"];
const BODY_KEYS = ["model", "project", "request", "requestId", "requestType", "userAgent"]; // not enabledCreditTypes: it spends bought credits
const REQUEST_KEYS = ["contents", "systemInstruction", "generationConfig", "tools", "toolConfig", "sessionId", "safetySettings", "labels"];
const TOOL_KEYS = ["functionDeclarations", "googleSearch", "codeExecution", "urlContext"]; // no retrieval: it reads the account's data stores
// no fileData: a gs:// or Drive URI would be read with the owner's login
const PART_KEYS = ["text", "inlineData", "functionCall", "functionResponse", "thought", "thoughtSignature", "executableCode", "codeExecutionResult", "videoMetadata", "mediaResolution"];
const RESPONSE_KEYS = ["id", "name", "response", "willContinue", "scheduling"];

const unknown = (o: Json, allowed: string[]): string | undefined => Object.keys(o).find((k) => !allowed.includes(k));

// The first thing in an inference body that is not allowed, or null.
export function checkInference(body: Json): string | null {
  let bad = unknown(body, BODY_KEYS);
  if (bad) return `Request field not allowed: ${bad}`;
  if (!MODEL_RE.test(str(body.model))) return "Model not allowed on the shared plan";
  const request = obj(body.request);
  bad = unknown(request, REQUEST_KEYS);
  if (bad) return `Request field not allowed: ${bad}`;
  for (const tool of arr(request.tools)) {
    bad = unknown(obj(tool), TOOL_KEYS);
    if (bad) return `Tool not allowed: ${bad}`;
  }
  const config = obj(request.generationConfig);
  if (Number(config.candidateCount ?? 1) > 1 || config.candidate_count !== undefined) return "One answer per call";
  for (const content of [request.systemInstruction, ...arr(request.contents)]) {
    for (const part of arr(obj(content).parts).map(obj)) {
      bad = unknown(part, PART_KEYS) ?? (part.functionResponse === undefined ? undefined : unknown(obj(part.functionResponse), RESPONSE_KEYS));
      if (bad) return `Content not allowed: ${bad}`;
    }
  }
  return null;
}

// What an answer from the shared login may tell a guest: no project, address or credit balance.
export function cleanAnswer(text: string, project: string): string {
  let out = text;
  try {
    out = JSON.stringify(JSON.parse(out, (key, value) => (key === "availableCredits" || key === "manageSubscriptionUri" ? undefined : value)));
  } catch { /* an error page: the text rules below still apply */ }
  if (project) out = out.split(project).join(PROJECT_STAND_IN);
  return out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[account]");
}

// The token counts of one answer: the last usageMetadata it holds (each SSE event repeats it).
export function usageOf(answer: string): ProxyUsage | null {
  const chunks = answer.startsWith("data:") ? answer.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)) : [answer];
  let meta: Json | undefined;
  for (const chunk of chunks) {
    try {
      const d = obj(JSON.parse(chunk)), m = obj(obj(d.response ?? d).usageMetadata);
      if (Object.keys(m).length) meta = m;
    } catch { /* a cut last event */ }
  }
  if (!meta) return null;
  const n = (v: unknown) => Number(v) || 0;
  const cacheRead = n(meta.cachedContentTokenCount);
  return { input: Math.max(0, n(meta.promptTokenCount) - cacheRead), output: n(meta.candidatesTokenCount) + n(meta.thoughtsTokenCount), cacheRead };
}

export type HostDeps = { upstream?: string; home?: () => string };

export function hostProxy(auth: AuthDeps, deps: HostDeps = {}): Omit<SharedProxy, "guest"> {
  const upstream = deps.upstream ?? UPSTREAM;
  const home = deps.home ?? (() => process.env.HOME || homedir());

  // #region the shared login
  type Login = { access: string; expiry: number };
  const read = (): Login => {
    const t = obj(obj(JSON.parse(readFileSync(tokenFileOf(home()), "utf8"))).token);
    return { access: str(t.access_token), expiry: Date.parse(str(t.expiry)) };
  };
  const fresh = (l: Login) => !!l.access && l.expiry - Date.now() > 60_000;
  // agy refreshes its own token file when it uses the login: ask it to, never refresh here
  let renewing: Promise<void> | null = null;
  const renew = async () => {
    const env = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" };
    if (!(await statusOf(auth, home(), env))) auth.log("shared login: agy login --status failed");
    if (!fresh(read())) await usage(null, auth);
  };
  const authorization = async (): Promise<string> => {
    let l = read();
    if (!fresh(l)) {
      renewing ??= renew().finally(() => { renewing = null; });
      await renewing;
      l = read();
    }
    if (!l.access || !(l.expiry > Date.now())) throw new Error("shared access token expired and agy did not renew it");
    return `Bearer ${l.access}`;
  };
  let project = "";
  // Asked with the calling agy's headers; a caller that is not agy gets AGY_HEADERS.
  const projectId = async (calling: Record<string, string>): Promise<string> => {
    if (project) return project;
    const res = await fetch(`${upstream}/v1internal:loadCodeAssist`, { method: "POST", headers: { ...(calling["user-agent"]?.startsWith("antigravity/") ? calling : AGY_HEADERS), authorization: await authorization(), "content-type": "application/json" }, body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }) });
    if (!res.ok) throw new Error(`loadCodeAssist answered ${res.status}`);
    project = str(obj(await res.json()).cloudaicompanionProject);
    if (!project) throw new Error("loadCodeAssist named no project");
    return project;
  };
  // #endregion

  const no = (refuse: string, status = 403): ProxyAdmit => ({ refuse, status });
  const admit = async (req: ProxyRequest): Promise<ProxyAdmit> => {
    const method = /^\/v1internal:([A-Za-z]+)$/.exec(req.path)?.[1] ?? "";
    const inference = Object.hasOwn(INFERENCE, method) && INFERENCE[method] === req.query;
    if (req.method !== "POST" || (!inference && !(CONTROL.has(method) && req.query === ""))) return no("Path not allowed");
    let body: unknown;
    try { body = JSON.parse(new TextDecoder().decode(req.body) || "{}"); } catch { return no("Request not JSON", 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return no("Request not JSON", 400);
    const b = body as Json;
    const bad = inference ? checkInference(b) : unknown(b, CONTROL_KEYS);
    if (bad) return no(inference ? bad : `Request field not allowed: ${bad}`);
    const own = await projectId(req.headers);
    // loadCodeAssist is where agy learns the project; every other call names it
    if (method !== "loadCodeAssist" || b.project !== undefined) b.project = own;
    if (b.cloudaicompanionProject !== undefined) b.cloudaicompanionProject = own;
    return inference ? { body: JSON.stringify(b), model: str(b.model) } : { body: JSON.stringify(b), clean: true };
  };

  return {
    upstream,
    headers: ["x-aicode-account-track", "x-goog-api-client"],
    authorization,
    admit,
    clean: (text) => cleanAnswer(text, project),
    usage: usageOf,
    blockHosts: ["www.googleapis.com", "oauth2.googleapis.com", "aicode.googleapis.com", "play.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"],
  };
}
