// The proxy half of the Gemini shared plan for guests: it runs in the shared plan proxy's containers
// (core: shared-proxy.ts) and imports nothing from the server. The token it sends has the
// cloud-platform scope, so both directions are allow-lists of what agy 1.6.4 sends and needs: every key
// at every level of a request, and every field of an answer. The body that goes upstream is written
// again from the checked values. The project is always the shared login's own; a guest never sees it.
import type { ProxyAdmit, ProxyRequest, ProxySide, ProxyUsage } from "../../plugins";
import { any, anyObject, arr, bool, check, lazy, map, num, obj, one, pick, str, type Schema } from "../../shared-proxy-schema";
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
  type: str, description: str, title: str, format: str, pattern: str, nullable: bool, default: any, example: any, additionalProperties: any,
  enum: arr(str), required: arr(str), propertyOrdering: arr(str),
  items: jsonSchema, properties: map(jsonSchema), anyOf: arr(jsonSchema),
  minItems: str, maxItems: str, minLength: str, maxLength: str, minProperties: str, maxProperties: str, minimum: num, maximum: num,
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
  functionDeclarations: arr(obj({ name: str, description: str, parameters: jsonSchema, response: jsonSchema, parametersJsonSchema: any, responseJsonSchema: any })),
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
// What a model says. Everything else an answer holds (metadata, credits) is left out.
const modality = arr(obj({ modality: str, tokenCount: num }));
const generated = obj({
  candidates: arr(obj({
    index: num, finishReason: str, finishMessage: str, tokenCount: num, avgLogprobs: num,
    content: obj({ role: str, parts: arr(obj({ text: str, thought: bool, thoughtSignature: str, inlineData: obj({ mimeType: str, data: str }), functionCall: obj({ id: str, name: str, args: anyObject }) })) }),
    safetyRatings: arr(obj({ category: str, probability: str, blocked: bool })),
    citationMetadata: obj({ citations: arr(obj({ startIndex: num, endIndex: num, uri: str, title: str, license: str })) }),
    groundingMetadata: obj({
      webSearchQueries: arr(str), imageSearchQueries: arr(str), searchEntryPoint: obj({ renderedContent: str }),
      groundingChunks: arr(obj({ web: obj({ uri: str, title: str, domain: str }), image: obj({ sourceUri: str, imageUri: str, title: str, domain: str }) })),
      groundingSupports: arr(obj({ segment: obj({ partIndex: num, startIndex: num, endIndex: num, text: str }), groundingChunkIndices: arr(num), confidenceScores: arr(num) })),
    }),
  })),
  promptFeedback: obj({ blockReason: str, blockReasonMessage: str }),
  usageMetadata: obj({
    promptTokenCount: num, candidatesTokenCount: num, thoughtsTokenCount: num, cachedContentTokenCount: num, toolUsePromptTokenCount: num, totalTokenCount: num, trafficType: str,
    promptTokensDetails: modality, candidatesTokensDetails: modality, cacheTokensDetails: modality,
  }),
  modelVersion: str, responseId: str, createTime: str,
});
const answer = obj({ response: generated, traceId: str });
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
const ERRORS: Record<number, string> = { 400: "Gemini did not accept the request", 403: "Gemini refused the request", 404: "Gemini model not found", 429: "Gemini is busy or its quota is used up", 500: "Gemini failed", 503: "Gemini is overloaded" };
const scrub = (text: string, project: string): string => (project ? text.split(project).join(PROJECT_STAND_IN) : text).replace(ADDRESS, "[account]");

export function cleanAnswer(path: string, status: number, text: string, facts: Record<string, string>): string {
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = undefined; }
  if (status >= 300) {
    // Google's own line can name the account, a project number or a billing account: the guest gets one of
    // ours, with the time the quota comes back. The host's log keeps the line.
    const message = String((body as { error?: { message?: unknown } } | undefined)?.error?.message ?? "");
    console.log(`[shared-proxy] gemini error ${status}: ${JSON.stringify(message.slice(0, 300))}`);
    const after = /resets? (?:in|after) ((?:\d+(?:\.\d+)?[dhms]){1,4})/i.exec(message)?.[1];
    const line = after ? `You have exhausted your capacity on this model. Your quota will reset after ${after}.` : ERRORS[status] ?? "Gemini request failed";
    return JSON.stringify({ error: { code: status, message: line } });
  }
  const method = path.split(":").at(-1) ?? "";
  if (Object.hasOwn(INFERENCE, method)) return JSON.stringify(keep(body, answer) ?? {});
  const schema = Object.hasOwn(ANSWERS, method) ? ANSWERS[method] : undefined;
  return scrub(JSON.stringify((schema ? keep(body, schema) : undefined) ?? {}), facts.project ?? "");
}
// The name of a field that was left out is logged once: after an agy or API update it can be one agy needs.
const told = new Set<string>();
function keep(value: unknown, schema: Schema): unknown {
  const dropped = new Set<string>(), kept = pick(value, schema, dropped);
  for (const k of dropped) if (!told.has(k) && told.size < 500) { told.add(k); console.log(`[shared-proxy] gemini answer field left out: ${JSON.stringify(k)}`); }
  return kept;
}
// One event of a streamed answer. An error in it keeps its line only.
export function cleanEvent(path: string, event: unknown, facts: Record<string, string>): unknown {
  const e = event as { error?: { code?: unknown } } | null;
  if (e && typeof e === "object" && e.error) return JSON.parse(cleanAnswer(path, typeof e.error.code === "number" && e.error.code >= 400 ? e.error.code : 500, JSON.stringify(e), facts));
  return keep(event, answer);
}

// The token counts of one answer or event (each event repeats what was counted so far).
export function usageOf(answer: unknown): ProxyUsage | null {
  const d = answer as { response?: { usageMetadata?: Record<string, unknown> } } | null;
  const meta = d?.response?.usageMetadata;
  if (!meta || !Object.keys(meta).length) return null;
  const n = (v: unknown) => Math.max(0, Number(v) || 0);
  const cacheRead = n(meta.cachedContentTokenCount);
  return { input: Math.max(0, n(meta.promptTokenCount) - cacheRead) + n(meta.toolUsePromptTokenCount), output: n(meta.candidatesTokenCount) + n(meta.thoughtsTokenCount), cacheRead };
}

// What the model wrote in one event, in characters: text, thoughts and calls.
export function writtenIn(event: unknown): number {
  const parts = (event as { response?: { candidates?: { content?: { parts?: { text?: string; functionCall?: unknown }[] } }[] } } | null)?.response?.candidates?.[0]?.content?.parts;
  return Array.isArray(parts) ? parts.reduce((n, p) => n + (typeof p?.text === "string" ? p.text.length : 0) + (p?.functionCall ? JSON.stringify(p.functionCall).length : 0), 0) : 0;
}

// Estimated points of the weekly limit. Google publishes no rate, so this is two measured Carbon tasks
// (2026-12-25: 13 and 15.2 points) over their list price of $4 in, $20 out, $0.20 cached per million:
// $0.31 and $0.43 a point. Every model is counted at Carbon's rate and the lower of the two prices.
export const pointsOf = (_model: string, u: ProxyUsage): number => (u.input * 4 + u.output * 20 + u.cacheRead * 0.2) / 1e6 / 0.31;

const INFERENCE: Record<string, string> = { streamGenerateContent: "?alt=sse", generateContent: "" };
const PATHS = [...Object.entries(INFERENCE), ...Object.keys(ANSWERS).map((m) => [m, ""])].map(([m, q]) => `/v1internal:${m}${q}`);
const no = (refuse: string, status = 403): ProxyAdmit => ({ refuse, status });

export function admit(req: ProxyRequest, facts: Record<string, string>): ProxyAdmit {
  const method = /^\/v1internal:([A-Za-z]+)$/.exec(req.path)?.[1] ?? "";
  const infers = Object.hasOwn(INFERENCE, method) && INFERENCE[method] === req.query;
  if (req.method !== "POST" || (!infers && !(Object.hasOwn(ANSWERS, method) && req.query === ""))) return no("Path not allowed");
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(req.body) || "{}"); } catch { return no("Request not JSON", 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return no("Request not JSON", 400);
  const bad = check(body, infers ? inference : control);
  const asked = (body as Record<string, unknown>).model;
  // named, so the host's log says which id an agy update added
  if (bad) return no(bad === MODEL_LINE && typeof asked === "string" && /^[\w.\/-]{1,60}$/.test(asked) ? `${bad}: ${asked}` : bad);
  const b = body as Record<string, unknown>;
  if (infers && !b.model) return no(MODEL_LINE);
  if (!facts.project) return no("Shared plan not ready", 503);
  // loadCodeAssist is where agy learns the project; every other call names it
  if (method !== "loadCodeAssist" || b.project !== undefined) b.project = facts.project;
  if (b.cloudaicompanionProject !== undefined) b.cloudaicompanionProject = facts.project;
  if (!infers) return { body: JSON.stringify(b) };
  const stream = method === "streamGenerateContent", request = (b.request ?? {}) as Record<string, unknown>;
  // an answer has a longest length; a whole one (search, titles) says its cost only at its end, so a short one
  const config = (request.generationConfig ?? {}) as Record<string, unknown>, most = stream ? 65_536 : 16_000;
  b.request = { ...request, generationConfig: { ...config, maxOutputTokens: Math.min(Math.max(1, Number(config.maxOutputTokens) || most), most) } };
  const text = JSON.stringify(b);
  return { body: text, model: b.model as string, input: tokensOf(b.request as Record<string, unknown>, text.length), stream };
}
// About how many tokens a request holds: four characters to one, and a file at what Google counts for an
// image or a page, not at its size in base64.
function tokensOf(request: Record<string, unknown>, length: number): number {
  let files = 0, data = 0;
  for (const c of (request.contents ?? []) as { parts?: { inlineData?: { mimeType?: string; data?: string } }[] }[]) for (const p of c.parts ?? []) {
    const n = p.inlineData?.data?.length ?? 0;
    // anything but a picture, sound, film or PDF is read as text
    if (n) { files += /^(image|audio|video)\/|^application\/pdf$/i.test(p.inlineData?.mimeType ?? "") ? 1_500 + n / 400 : (n * 3) / 16; data += n; }
  }
  return Math.ceil((length - data) / 4 + files);
}

export default { upstream: UPSTREAM, paths: PATHS, small: PATHS.filter((p) => !/[gG]enerateContent/.test(p)), headers: HEADERS, admit, clean: cleanAnswer, event: cleanEvent, usage: usageOf, written: writtenIn, points: pointsOf, fiveHour: true } satisfies ProxySide;
