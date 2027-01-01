// Who wrote a user-role row in a transcript.
//
// A user-role row is shown as the user's bubble only when a person typed it. The test is an
// allow-list, never a list of known machine texts: from 2026-08-27 to 2026-11-20 eleven kinds of
// automated text (skill files, compaction recaps, image notes, restart turns, hook stops, Stop hook
// feedback, peer messages, ...) showed as the user's own message because each new kind was missing
// from the list of known ones. A new kind of automated row now falls to "notice", never to "user".
//
// The proof that a person typed a row is stamped into the row itself, so there is nothing to seed:
//  - /app turns: the browser sends `human: true`, the runner sends the SDK message with
//    origin {kind:"human"}, and the CLI writes that origin into the transcript row.
//  - Terminal tabs: the CLI stamps origin {kind:"human"} on what is typed.
// Rows written before stamping existed ("legacy") have no origin on any row. Once a transcript has
// one human-stamped row, every later row without that stamp is automated.

export type RowVerdict =
  | { kind: "user" }                 // a person typed it: render as their bubble
  | { kind: "notice"; text: string; full?: string } // automated: one grey line; full: what the line leaves out
  | { kind: "skip" };                // automated and has its own rendering elsewhere, or is noise

export type RowState = { stamped: boolean };

type Origin = { kind?: string; name?: string; from?: string } | null | undefined;

// The CLI's note after the model reads an image. Pure noise to the reader.
const IMAGE_NOTE_RE = /^\[Image: original \d+x\d+/;
// notify-hold.py holds a background notification with {"continue": false}; the CLI records the held
// notification as this text. The hold is meant to be invisible.
const HOOK_HOLD_TEXT = "Operation stopped by hook";
// Legacy rows only: machine turns this server sent before stamping existed.
const LEGACY_MACHINE_RE = /^(The service hosting this conversation restarted|\[auto\])/;

export const FROM_CHAT_RE = /^From chat "/;
// The quotes of the person's words in front of another chat's message (user-quotes.ts).
const QUOTES_RE = /^(?:<user-quote id="q_[0-9a-f]+">\n[\s\S]*?\n<\/user-quote>\n*)+/;
export const stripQuotes = (text: string): string => text.replace(QUOTES_RE, "");
// This app's own messages to a chat (self-usage.ts, memory.ts, chats.ts).
const APP_RE = /^(Memory: |Trigger t\d+ you set |Switched to )/;

export function noticeText(raw: string): string {
  const line = raw.trim().split("\n").find((l) => l.trim()) ?? "";
  const t = line.trim();
  return t.length > 140 ? t.slice(0, 139) + "…" : t;
}

// A notice's line and, when the line does not show all of it, the whole message, which the reader can
// open. Only the blocks this app appends to a turn are left out of it.
const APP_BLOCKS = /\s*<(title-request|turn-context)>[\s\S]*?<\/\1>/g;
export function noticeBody(text: string, raw: string): { text: string; full?: string } {
  const full = raw.replace(APP_BLOCKS, "").trim();
  return full && !text.endsWith(full) ? { text, full } : { text };
}
export const noticeOf = (raw: string) => noticeBody(noticeText(raw), raw);

function peerNotice(origin: Origin, body: string) {
  return noticeBody(`Message from ${origin?.name || "another session"}`, body);
}

// `txt` is the row's text with hidden directives already stripped. `origin` and `isMeta` come from
// the row (or from a queued_command attachment).
export function classifyUserRow(txt: string, origin: Origin, isMeta: boolean, state: RowState): RowVerdict {
  const t = txt.trim();
  if (origin?.kind === "human") {
    state.stamped = true;
    return t ? { kind: "user" } : { kind: "skip" };
  }
  if (!t) return { kind: "skip" };
  if (origin?.kind === "peer") return { kind: "notice", ...peerNotice(origin, t) };
  // Task notifications render from their own system rows and tool cards.
  if (origin?.kind === "task-notification") return t === HOOK_HOLD_TEXT || t.startsWith("<") ? { kind: "skip" } : { kind: "notice", ...noticeOf(t) };
  if (origin || QUOTES_RE.test(t)) return { kind: "notice", ...noticeOf(t) };
  if (isMeta) {
    if (IMAGE_NOTE_RE.test(t) || t === HOOK_HOLD_TEXT) return { kind: "skip" };
    if (t.startsWith("<")) return { kind: "skip" };
    return { kind: "notice", ...noticeOf(t) };
  }
  // No origin, not meta.
  if (t.startsWith("<")) return { kind: "skip" }; // CLI wrappers: task notifications, slash-command echoes
  // Another chat's message (chats.ts). The Claude CLI drops the stamp it is sent with, and in a chat
  // another chat started no row is human-stamped. A typed row never gets here: it has origin "human".
  if (FROM_CHAT_RE.test(t) || APP_RE.test(t)) return { kind: "notice", ...noticeOf(t) };
  if (state.stamped) return { kind: "notice", ...noticeOf(t) };
  // Legacy transcript: nothing on disk says who wrote it. Keep the old rendering for history.
  if (LEGACY_MACHINE_RE.test(t)) return { kind: "notice", ...noticeBody("Resumed after a service restart.", t) };
  return { kind: "user" };
}

// #region row text, shared with the transcript readers
// Machine-added blocks appended to a user turn. Stripped everywhere a turn is displayed, compared
// or replayed, so the user only ever sees what they actually typed.
export const HIDDEN_STRIP = /\s*<(voice-mode|turn-context|title-request|prior-conversation|circle-context|ref-quotes)(?: [^>]*)?>[\s\S]*?<\/\1>\s*/g;

// A list title cut from a chat's first message, for a provider chat that nothing else has named: its
// first line without the machine-added parts, up to six words.
export function shortTitle(text: string): string {
  const typed = stripQuotes(text.replace(HIDDEN_STRIP, "").trim()).replace(/^(?:From chat "[^"]*": )+/, "");
  const line = typed.replace(/^Attached files:(?:\s+\/\S+)+/, "").trim().split("\n")[0] || typed.split("\n")[0];
  return line.trim().split(/\s+/).slice(0, 6).join(" ").slice(0, 60).replace(/[\s.,:;!?-]+$/, "");
}

// When Claude loads a skill, its whole body is injected as a user message that starts with
// "Base directory for this skill: <path>/<name>". We render a small "loaded skill" card instead of
// the full text (which otherwise looks like the user pasted the entire skill file). Returns the
// skill's name, or null when the text isn't a skill load.
export function skillLoadName(txt: string): string | null {
  if (!txt.startsWith("Base directory for this skill:")) return null;
  const m = /^Base directory for this skill:\s*(.+)$/m.exec(txt);
  if (!m) return null;
  const p = m[1].trim().replace(/[/\\]+$/, "");
  return p.split(/[/\\]/).pop() || p;
}

export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b: any) => (b?.type === "text" ? b.text : b?.type === "tool_result" ? textOfContent(b.content) : ""))
      .join("");
  }
  return "";
}

// The injected turn is marked isMeta in the transcript. Render it as a notice, not as a message the
// user never typed. Matches both our prompt and the CLI's default, for transcripts written before this.
export const RESUME_PROMPT_RE = /^(The service hosting this conversation restarted|Continue from where you left off)/;
// #endregion
