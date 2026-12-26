// Display clean-up for model text. Stored text is never changed.

// The <title>…</title> directive (app-runner.ts, TITLE_DIRECTIVE) labels a chat and is never read by
// a person. The server strips it from answer text; reasoning text reaches the client as written.
const PAIR = /<title>[^<\n]*<\/title>/gi;
// A tag still streaming in at the start of a line: "<ti", "<title>Analyz", "<title>Done</tit".
const PARTIAL = /(^|\n)<(?:t(?:i(?:t(?:l(?:e(?:>[^<\n]*(?:<(?:\/[a-z]*)?)?)?)?)?)?)?)?$/i;

// One reasoning block as shown. The Gemini plugin adds a blank line after each thought chunk that
// already ends in one (plugins/gemini/chat.ts), so four or more newlines become one blank line.
// Claude's blocks separate paragraphs with exactly two, and pass through unchanged.
export function thoughtText(text: string): string {
  let t = text;
  if (t.includes("<")) {
    const cut = t.replace(PAIR, "").replace(PARTIAL, "$1");
    if (cut !== t) t = cut.replace(/^\n+|\n+$/g, "").replace(/\n{3,}/g, "\n\n");
  }
  return t.replace(/\n{4,}$/, "").replace(/\n{4,}/g, "\n\n");
}

// Answer text: only the tag a reply opens with, so HTML quoted further down stays as written.
export function stripLeadingTitle(text: string): string {
  return text.replace(/^\s*<title>[^<\n]*<\/title>\s*/i, "");
}
