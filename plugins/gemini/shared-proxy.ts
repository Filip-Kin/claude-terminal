// The proxy half of the Gemini shared plan for guests: it runs in the shared plan proxy's container
// (core: shared-proxy.ts) and imports nothing from the server. The token it sends has the
// cloud-platform scope, so both directions are allow-lists of what agy 1.6.4 sends and needs: every key
// at every level of a request, and every field of an answer. The body that goes upstream is written
// again from the checked values. The project is always the shared login's own; a guest never sees it.
import type { ProxyAdmit, ProxyRequest, ProxySide, ProxyUsage } from "../../plugins";
import { anyObject, arr, bool, check, lazy, map, num, obj, one, pick, str, type Schema } from "../../shared-proxy-schema";
import { OFFERED } from "./models";

export const UPSTREAM = "https://daily-cloudcode-pa.googleapis.com";
export const HEADERS = ["x-aicode-account-track", "x-goog-api-client"] as const;
export const PROJECT_STAND_IN = "shared-project";

// The models a guest may run: the ones the app offers, and the one agy itself uses for chat titles,
// context checkpoints and web search. The ration and the quota bar weigh the Gemini group only.
// The tiered ids are the ones agy names for its subagents.
export const MODELS: readonly string[] = [...OFFERED.map((m) => m.id), "gemini-3.5-flash-lite", "gemini-3.8-flash-tiered", "gemini-helium-tiered-high", "gemini-helium-tiered-xhigh", "gemini-4-hydrogen-tiered-high", "gemini-4-hydrogen-tiered-xhigh"];
const MODEL_LINE = "Model not allowed on the shared plan";

// #region requests
const jsonSchema: Schema = lazy(() => obj({
  type: str, description: str, title: str, format: str, pattern: str, nullable: bool, default: anyObject,
  enum: arr(str), required: arr(str), propertyOrdering: arr(str),
  items: jsonSchema, properties: map(jsonSchema), anyOf: arr(jsonSchema),
  minItems: str, maxItems: str, minLength: str, maxLength: str, minimum: num, maximum: num,
}));
// no fileData: a gs:// or Drive address in it would be read with the owner's login
const part = obj({
  text: str, thought: bool, thoughtSignature: str,
  inlineData: obj({ mimeType: str, data: str }),
  functionCall: obj({ id: str, name: str, args: anyObject }),
  functionResponse: obj({ id: str, name: str, response: anyObject }),
});
const content = obj({ role: one("Content not allowed: role", ["user", "model"]), parts: arr(part) });
// no retrieval: it reads the account's data stores
const tool = obj({
  functionDeclarations: arr(obj({ name: str, description: str, parameters: jsonSchema })),
  googleSearch: obj({ enhancedContent: obj({ imageSearch: obj({ maxResultCount: num }) }) }),
});
// no enabledCreditTypes: it spends bought credits
const inference = obj({
  model: one(MODEL_LINE, MODELS), project: str, requestId: str, requestType: str, userAgent: str,
  request: obj({
    contents: arr(content), systemInstruction: content, tools: arr(tool), sessionId: str, labels: map(str),
    toolConfig: obj({ functionCallingConfig: obj({ mode: str, allowedFunctionNames: arr(str) }) }),
    generationConfig: obj({
      maxOutputTokens: num, temperature: num, topP: num, topK: num, stopSequences: arr(str),
      candidateCount: one("One answer per call", [1]),
      thinkingConfig: obj({ includeThoughts: bool, thinkingLevel: str, thinkingBudget: num }),
    }),
  }),
});
const control = obj({ project: str, cloudaicompanionProject: str, metadata: obj({ ideType: str }) });
// #endregion

// #region answers: what agy needs of each read-only call, nothing about the account
const tier = obj({ id: str, name: str, isDefault: bool });
const model = obj({
  displayName: str, model: str, apiProvider: str, modelProvider: str, vertexModelId: str, toolFormatterType: str,
  maxTokens: num, maxOutputTokens: num, thinkingLevel: num, supportedMimeTypes: map(bool),
  supportsImages: bool, supportsThinking: bool, supportsVideo: bool, supportsAdaptiveThinking: bool,
  supportsCumulativeContext: bool, supportsEstimateTokenCounter: bool, recommended: bool,
  requiresLeadInGeneration: bool, requiresNoXmlToolExamples: bool, tabJumpPrintLineRange: bool, addCursorToFindReplaceTarget: bool,
  quotaInfo: obj({ remainingFraction: num, resetTime: str }),
});
const ids = arr(str);
const flagValue: Record<string, Schema> = { name: str, boolValue: bool, stringValue: str, intValue: str, floatValue: num, doubleValue: num, int32ListValue: obj({ values: arr(num) }), stringListValue: obj({ values: arr(str) }) };
const ANSWERS: Record<string, Schema> = {
  loadCodeAssist: obj({ currentTier: tier, paidTier: tier, allowedTiers: arr(tier), cloudaicompanionProject: str, gcpManaged: bool }),
  fetchAdminControls: obj({}),
  fetchUserInfo: obj({ userSettings: obj({ telemetryEnabled: bool }) }),
  listExperiments: obj({ experimentIds: arr(num), flags: arr(obj(flagValue)) }),
  fetchAvailableModels: obj({
    models: map(model), defaultAgentModelId: str,
    agentModelSorts: arr(obj({ displayName: str, groups: arr(obj({ modelIds: ids })) })),
    commandModelIds: ids, imageGenerationModelIds: ids, mqueryModelIds: ids, webSearchModelIds: ids, commitMessageModelIds: ids,
    tieredModelIds: obj({ flashLite: ids, flash: ids, pro: ids }),
    experimentIds: arr(num),
  }),
  retrieveUserQuotaSummary: obj({
    description: str,
    groups: arr(obj({ displayName: str, description: str, buckets: arr(obj({ bucketId: str, displayName: str, description: str, window: str, remainingFraction: num, resetTime: str })) })),
  }),
};
// #endregion

// An address, plain or as it sits in a link's query.
const ADDRESS = /[A-Za-z0-9._+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi;
const scrub = (text: string, project: string): string => (project ? text.split(project).join(PROJECT_STAND_IN) : text).replace(ADDRESS, "[account]");

export function cleanAnswer(path: string, status: number, text: string, facts: Record<string, string>): string {
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = undefined; }
  if (status >= 300) {
    // an error keeps its line only
    const message = (body as { error?: { message?: unknown } } | undefined)?.error?.message;
    return JSON.stringify({ error: { code: status, message: scrub(typeof message === "string" ? message : "Request failed", facts.project ?? "").replace(/https?:\/\/\S+/g, "[link]").slice(0, 300) } });
  }
  const method = path.split(":").at(-1) ?? "";
  const schema = Object.hasOwn(ANSWERS, method) ? ANSWERS[method] : undefined;
  return scrub(JSON.stringify((schema ? pick(body, schema) : undefined) ?? {}), facts.project ?? "");
}

// The token counts of one answer: the last usageMetadata it holds (each SSE event repeats it).
export function usageOf(answer: string): ProxyUsage | null {
  const chunks = answer.startsWith("data:") ? answer.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)) : [answer];
  let meta: Record<string, unknown> | undefined;
  for (const chunk of chunks) {
    try {
      const d = JSON.parse(chunk) as { response?: { usageMetadata?: Record<string, unknown> }; usageMetadata?: Record<string, unknown> };
      const m = (d.response ?? d).usageMetadata;
      if (m && Object.keys(m).length) meta = m;
    } catch { /* a cut last event */ }
  }
  if (!meta) return null;
  const n = (v: unknown) => Number(v) || 0;
  const cacheRead = n(meta.cachedContentTokenCount);
  return { input: Math.max(0, n(meta.promptTokenCount) - cacheRead), output: n(meta.candidatesTokenCount) + n(meta.thoughtsTokenCount), cacheRead };
}

const INFERENCE: Record<string, string> = { streamGenerateContent: "?alt=sse", generateContent: "" };
const no = (refuse: string, status = 403): ProxyAdmit => ({ refuse, status });

export function admit(req: ProxyRequest, facts: Record<string, string>): ProxyAdmit {
  const method = /^\/v1internal:([A-Za-z]+)$/.exec(req.path)?.[1] ?? "";
  const infers = Object.hasOwn(INFERENCE, method) && INFERENCE[method] === req.query;
  if (req.method !== "POST" || (!infers && !(Object.hasOwn(ANSWERS, method) && req.query === ""))) return no("Path not allowed");
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(req.body) || "{}"); } catch { return no("Request not JSON", 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return no("Request not JSON", 400);
  const bad = check(body, infers ? inference : control);
  if (bad) return no(bad);
  const b = body as Record<string, unknown>;
  if (infers && !b.model) return no(MODEL_LINE);
  if (!facts.project) return no("Shared plan not ready", 503);
  // loadCodeAssist is where agy learns the project; every other call names it
  if (method !== "loadCodeAssist" || b.project !== undefined) b.project = facts.project;
  if (b.cloudaicompanionProject !== undefined) b.cloudaicompanionProject = facts.project;
  return infers ? { body: JSON.stringify(b), model: b.model as string } : { body: JSON.stringify(b), clean: true };
}

export default { upstream: UPSTREAM, headers: HEADERS, admit, clean: cleanAnswer, usage: usageOf } satisfies ProxySide;
