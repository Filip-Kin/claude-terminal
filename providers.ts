import { homedir } from "node:os";
import { dirname, join } from "node:path";

// The one folder plug-ins keep their state in, provider transcripts included
// (<root>/<plugin>/transcripts). The server writes it and the collectors read it, so both derive it
// here, from the config alone: the collector runs as another user with another HOME.
export function pluginStateRoot(cfg: { stateDir?: string; dataDir?: string }): string {
  const configDir = cfg.stateDir || (cfg.dataDir ? dirname(cfg.dataDir) : join(process.env.HOME || homedir(), ".claude"));
  return join(configDir, "claude-terminal-plugins");
}

// What guests use of a provider's shared plan through the host's proxy (shared-proxy.ts): the guests'
// secrets and one usage file per guest and provider, written by the host and read by the collectors.
// A fixed folder: the collector runs as another user with another HOME.
export const sharedProxyDir = (): string => process.env.CT_SHARED_PROXY_DIR || (process.env.NODE_ENV === "test" ? "/nonexistent/shared-proxy" : "/var/lib/claude-terminal/shared-proxy");
export const sharedUsageFile = (user: string, provider: string): string => join(sharedProxyDir(), "usage", user, `${provider}.jsonl`);

// Provider of a usage row. A LOCAL row's provider is where it was read: a Claude transcript root is
// "claude", a plug-in transcript root is that plug-in's id (transcripts.ts providerTranscripts), and it
// is stored (model_usage and hourly* are Claude; provider_* carry a provider column). Only EXTERNAL
// PEER rows, which carry no source, are classified by model id with providerOfModel.
export type Provider = string;
const LABELS: Record<string, string> = { claude: "Claude", gemini: "Gemini", openai: "OpenAI", codex: "Codex", unknown: "Other" };
export const providerLabel = (id: Provider) => LABELS[id] ?? id.charAt(0).toUpperCase() + id.slice(1);

/** For external peer rows only. "agy-" is a model served by Antigravity on a Google plan. */
export function providerOfModel(model: string | undefined | null): "claude" | "gemini" | "openai" | "unknown" {
  const m = String(model ?? "");
  if (m.startsWith("claude-")) return "claude";
  if (m.startsWith("gemini-") || m.startsWith("agy-") || m.startsWith("antigravity") || m.startsWith("auto-gemini") || m === "gemini" || m === "auto") return "gemini";
  if (m.startsWith("gpt-") || m.startsWith("codex-") || /^o\d/.test(m)) return "openai";
  return "unknown";
}
