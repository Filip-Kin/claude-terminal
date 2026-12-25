// Per-model weights for "weighted output tokens" (shared by server.ts and ration.ts: one weighting).
import { providerOfModel } from "./providers.ts";

// Antigravity serves other vendors' models on a Google plan. Those rows do not draw on the Claude
// limit, so they weigh their LIST output price / Sonnet 5's $10, not the measured Claude weights.
// Claude: https://platform.claude.com/docs/en/about-claude/pricing (Haiku 5.5 at prompts <= 100k).
// gpt-oss: https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing ($0.36).
// An id matches its longest prefix here (effort and "-thinking" suffixes).
const AGY_LIST: Record<string, number> = {
  "claude-fable-5-2": 4.0, "claude-fable-5-1": 5.0, "claude-fable-5": 5.0,
  "claude-opus-5-6": 2.0, "claude-opus-5-5": 2.0, "claude-opus-5": 2.5, "claude-opus-4-8": 2.5, "claude-opus-4-7": 2.5,
  "claude-opus-4-6": 2.5, "claude-opus-4-5": 2.5,
  "claude-sonnet-5": 1.0, "claude-sonnet-4-6": 1.5, "claude-sonnet-4-5": 1.5,
  "claude-haiku-5-5": 0.05, "claude-haiku-4-5": 0.5,
  "gpt-oss-120b": 0.036,
};
const listPrice = (m: string): number | undefined =>
  AGY_LIST[Object.keys(AGY_LIST).filter((k) => m === k || m.startsWith(k + "-")).sort((a, b) => b.length - a.length)[0]];

export function makeModelWeight(overrides: Record<string, number> = {}) {
// "Weighted output tokens": each model's output tokens scaled by how much of the shared session
// limit that model actually costs, so a heavy-model user is billed for the load they put on the
// subscription rather than a flat per-token rate. These were API output prices relative to Sonnet 5
// until 2026-09-12, when 46 windows of subscription_samples were fit against model_usage
// (analysis/plan-capacity.py): per OUTPUT token, with Sonnet 5 = 1, the limit charges Opus ~1.6x
// (not the 2.5x its price implies) and Fable ~4.5x. Haiku stayed at its price-derived 0.5x: the
// measured 1.16x came from $189 of usage, which is noise. Sonnet 4.6 is unmeasured, still priced.
// Overridable via cfg.modelWeights.
  const MODEL_WEIGHTS: Record<string, number> = Object.assign({
  "claude-opus-5": 1.6, "claude-opus-4-8": 1.6, "claude-opus-4-7": 1.6, "claude-opus-4-6": 1.6,
  "claude-sonnet-5": 1.0, "claude-sonnet-4-6": 1.5, "claude-sonnet-4-5": 1.5,
  "claude-haiku-4-5": 0.5, "claude-haiku-4-5-20251001": 0.5,
  "claude-fable-5-1": 4.5, "claude-fable-5": 4.5,
  // Unmeasured: the family weight.
  "claude-fable-5-2": 4.5, "claude-opus-5-5": 1.6, "claude-sonnet-5-5": 1.0, "claude-opus-5-6": 1.6, "claude-sonnet-5-6": 1.0, "claude-haiku-5-5": 0.5,
  // Gemini and OpenAI: list API output price / Claude Sonnet 5 list output price ($10/MTok,
  // https://platform.claude.com/docs/en/about-claude/pricing), read 2026-12-25.
  // https://ai.google.dev/gemini-api/docs/pricing (standard tier; Pro at prompts <= 200k)
  "gemini-4-carbon": 2.0, "gemini-4-neon": 1.5, "gemini-helium": 0.75, "gemini-4-hydrogen": 0.75,
  // $3.75 through 2026-12-31, $7.50 from 2027-01-01
  "gemini-3.8-flash": 0.375, "gemini-3.6-flash": 0.375,
  "gemini-3.5-flash-lite": 0.25, "gemini-3.1-pro-preview": 1.2, "gemini-3.1-flash-lite": 0.15,
  "gemini-3-flash-preview": 0.3, "gemini-2.5-flash-lite": 0.04,
  // https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing (standard, <= 200k)
  "gemini-2.5-pro": 1.0, "gemini-2.5-flash": 0.25,
  // https://developers.openai.com/api/docs/models/o3.md and .../o4-mini.md (both shut down; last price)
  "o3": 0.8, "o4-mini": 0.44,
  // https://developers.openai.com/api/docs/pricing (standard tier, short context)
  "gpt-6.3-astra": 4.0, "gpt-6.2-astra": 4.0, "gpt-6-astra": 5.0, "gpt-6.2-sol": 1.0, "gpt-6.1-sol": 1.0, "gpt-6-sol": 1.0,
  "gpt-6.1-terra": 0.5, "gpt-6-luna": 0.05, "gpt-5.6-sol": 3.0, "gpt-5.6-terra": 1.2, "gpt-5.6-luna": 0.12,
  "gpt-5.5": 3.0, "gpt-5.5-pro": 18.0, "gpt-5.4": 1.5, "gpt-5.4-pro": 18.0, "gpt-5.4-mini": 0.45, "gpt-5.4-nano": 0.125,
  "gpt-5.2": 1.4, "gpt-5.2-pro": 16.8, "gpt-5.1": 1.0, "gpt-5.3-codex": 1.4,
}, overrides);
// No published price (assumed): the family's weight. Gemini Pro 3.1 also stands for "auto" and unknown
// Gemini ids; OpenAI ids outside a known family count 1.0.
const FAMILY: [RegExp, number][] = [[/flash-lite/, 0.25], [/flash/, 0.375], [/./, 1.2]];
const OPENAI_FAMILY: [RegExp, number][] = [[/astra/, 4.0], [/terra/, 0.5], [/luna/, 0.05], [/codex/, 1.4], [/./, 1.0]];
const family = (m: string): number | undefined => {
  const p = providerOfModel(m);
  return (p === "gemini" ? FAMILY : p === "openai" ? OPENAI_FAMILY : []).find(([re]) => re.test(m))?.[1];
};
// A model the map does not know is weighted 1.0 (treated as a Sonnet-class token) rather than
// dropped, so a new model still counts toward the bill until its weight is added.
  const modelWeight = (m: string): number => {
    let own = MODEL_WEIGHTS[m] ?? MODEL_WEIGHTS[String(m).replace(/-\d{8}$/, "")];
    // Antigravity puts the effort in the id ("gemini-helium-low"): same model, same price.
    if (own === undefined && String(m).startsWith("gemini-")) own = MODEL_WEIGHTS[String(m).replace(/-(low|medium|high|xhigh)$/, "")];
    if (own !== undefined) return own;
    if (!String(m).startsWith("agy-")) return family(String(m)) ?? 1.0;
    const base = String(m).slice(4);
    return listPrice(base) ?? modelWeight(base);
  };
  /** A row from a plug-in provider's transcripts: a bare "claude-…" id there is Antigravity's too. */
  const providerRowWeight = (m: string) => modelWeight(m.startsWith("claude-") ? "agy-" + m : m);

  return { MODEL_WEIGHTS, modelWeight, providerRowWeight };
}
