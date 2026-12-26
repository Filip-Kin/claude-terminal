// What a chat's tokens take from the box's own Google plan. Google reports the limits only for the whole
// plan, and says that quota follows the cost of the tokens. Measured on 2026-12-25 with two long runs on
// Gemini 4 Carbon (input / output / cached tokens, points of the week):
//   512,266 / 80,014 / 2,165,150   13 points    $4.08 at list price, $0.31 per point
//   576,819 / 167,523 / 4,523,235  15.2 points  $6.56, $0.43 per point; 63.5 points of the 5-hour window
// Carbon's list price: $4 / $20 / $0.20 per million (https://aistudio.google.com/docs/pricing).
import type { QuotaShare, QuotaTokens } from "../../plugins";
import { makeModelWeight } from "../../model-weights";

const USD_PER_POINT = 0.37, FIVE_HOUR = 63.5 / 15.2, CARBON = "gemini-4-carbon";
const { modelWeight } = makeModelWeight();
export function geminiShare(plan: string, model: string, t: QuotaTokens): QuotaShare | null {
  if (plan !== "shared" || !model.startsWith("gemini-")) return null; // another plan's size, or another vendor's quota: not measured
  const carbon = model.startsWith(CARBON);
  const usd = (t.input * 4 + t.cacheWrite * 4 + t.output * 20 + t.cacheRead * 0.2) / 1e6 * (modelWeight(model) / modelWeight(CARBON));
  const week = usd / USD_PER_POINT;
  return { week, fiveHour: week * FIVE_HOUR, margin: carbon ? 1.4 : 2.5 }; // others: scaled by list price, not measured
}
