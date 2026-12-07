// Browser side of the claude.ai import page (public/import.html). Reads the export zip locally,
// estimates output tokens per hour (claudeai-estimate.ts) and posts only the hourly totals.
// Built to public/claudeai-import.js by `bun run build:import`.
import { unzipSync, strFromU8 } from "fflate";
import { Tiktoken } from "js-tiktoken/lite";
import o200k from "js-tiktoken/ranks/o200k_base";
import { estimate, type Conversation } from "./claudeai-estimate.ts";

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const status = (s: string) => { $("status").textContent = s; };
const token = new URLSearchParams(location.hash.slice(1)).get("t") || "";

async function conversationsFrom(file: File): Promise<Conversation[]> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let json: string;
  if (file.name.toLowerCase().endsWith(".json")) json = strFromU8(buf);
  else {
    const files = unzipSync(buf, { filter: (f) => /(^|\/)conversations\.json$/.test(f.name) });
    const key = Object.keys(files)[0];
    if (!key) throw new Error("no conversations.json in the zip");
    json = strFromU8(files[key]);
  }
  const data = JSON.parse(json);
  if (!Array.isArray(data)) throw new Error("conversations.json is not a list");
  return data;
}

async function run(file: File) {
  try {
    status("Reading export…");
    const convs = await conversationsFrom(file);
    status(`Counting tokens in ${convs.length} conversations…`);
    await new Promise((r) => setTimeout(r, 20));
    const enc = new Tiktoken(o200k);
    const est = estimate(convs, (s) => enc.encode(s, [], []).length);
    if (!est.output) throw new Error("no assistant messages found");
    status(`Uploading ${est.output.toLocaleString()} output tokens…`);
    const res = await fetch("/usage/import", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ hours: est.hours, conversations: est.conversations, last_activity: est.last_activity }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    status(`Imported for ${body.name}: ${body.output.toLocaleString()} output tokens, ${body.conversations} conversations, ${body.hours} hours`);
    ($("board") as HTMLAnchorElement).hidden = false;
  } catch (e) {
    console.error("[claudeai-import]", e);
    status(`Import failed: ${(e as Error).message}`);
  }
}

if (!token) status("Import link missing its token");
else ($("file") as HTMLInputElement).disabled = false;
$("file").addEventListener("change", (ev) => {
  const f = (ev.target as HTMLInputElement).files?.[0];
  if (f) run(f);
});
