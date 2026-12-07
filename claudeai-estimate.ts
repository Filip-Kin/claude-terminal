// claude.ai export -> estimated output tokens per UTC hour.
//
// claude.ai gives no token counts: its data export (Settings > Privacy > Export data) holds the
// message text only. This counts the assistant side with tiktoken o200k_base, the same method as
// the 2026-08-26 merge of Filip's own claude.ai history (~10-15% error against real usage).
// Counted per assistant message: visible text, thinking text when the export carries it, and
// tool_use inputs. Hidden thinking (empty in the export) and input/context tokens are not counted,
// so the figure is an output-only undercount.
//
// Runs in the browser (claudeai-import-page.ts): the export never leaves the friend's machine,
// only the hourly totals are posted to POST /usage/import.

export type Block = { type?: string; text?: string; thinking?: string; input?: unknown };
export type Message = { sender?: string; created_at?: string; text?: string; content?: Block[] };
export type Conversation = { chat_messages?: Message[] };
export type Estimate = { hours: Record<string, number>; conversations: number; last_activity: string | null; output: number };

export const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/;

// The text of one assistant message that a model generated.
export function messageText(m: Message): string {
  const blocks = Array.isArray(m.content) ? m.content : [];
  if (!blocks.length) return typeof m.text === "string" ? m.text : "";
  const parts: string[] = [];
  for (const b of blocks) {
    if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b?.type === "thinking" && typeof b.thinking === "string") parts.push(b.thinking);
    else if (b?.type === "tool_use" && b.input != null) parts.push(typeof b.input === "string" ? b.input : JSON.stringify(b.input));
  }
  return parts.join("\n");
}

export function estimate(convs: Conversation[], count: (s: string) => number): Estimate {
  const hours: Record<string, number> = {};
  let conversations = 0, last: string | null = null, output = 0;
  for (const c of convs) {
    const msgs = Array.isArray(c?.chat_messages) ? c.chat_messages : [];
    if (msgs.length) conversations++;
    for (const m of msgs) {
      if (m?.sender !== "assistant" || typeof m.created_at !== "string") continue;
      const t = Date.parse(m.created_at);
      if (isNaN(t)) continue;
      const iso = new Date(t).toISOString();
      const text = messageText(m);
      const n = text ? count(text) : 0;
      if (!n) continue;
      const hk = iso.slice(0, 13);
      hours[hk] = (hours[hk] || 0) + n;
      output += n;
      if (!last || iso > last) last = iso;
    }
  }
  return { hours, conversations, last_activity: last, output };
}
