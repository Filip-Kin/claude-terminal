// agy lists one model per effort level ("gemini-4-neon-high", "Gemini Neon (High)"). The selector
// shows one row per model with the levels in the Effort box; each level carries the id that runs it.
import type { ProviderModel } from "../../plugins";
import { GEMINI_ICON } from "./icons";

const LEVELS = [
  { id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" },
  { id: "xhigh", label: "Extra" }, // Google's app label
  { id: "max", label: "Max" },
];
const LEVEL_ID = /^(.+)-(low|medium|high|xhigh|max)$/;
const LEVEL_NAME = /^(.+?)\s*\((low|medium|high|xhigh|max)\)$/i;

// Not offered (the owner, 2026-12-25): the Claude and GPT models the plan also serves, and the two
// Orchestrators, since a plain Gemini model can run subagents itself. The plug-in still owns their
// ids, so a chat that has one opens and is weighed as before.
const HIDDEN = new Set(["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"]);
const offered = (id: string): boolean => id.startsWith("gemini-") && !HIDDEN.has(id);

// In menu order. A model not listed here keeps agy's name and gets no description.
const KNOWN: [id: string, description: string][] = [
  // https://antigravity.google/blog/gemini-4-neon-in-google-antigravity
  ["gemini-4-neon", "Frontier intelligence, fast on complex work"],
  // https://antigravity.google/docs/models https://antigravity.google/blog/gemini-4-carbon-in-google-antigravity
  ["gemini-4-carbon", "Strongest reasoning for deep, long tasks"],
  // https://antigravity.google/docs/models
  ["gemini-helium", "Fast and efficient for focused tasks"],
  // https://antigravity.google/blog/gemini-4-hydrogen-in-google-antigravity
  ["gemini-4-hydrogen", "Everyday speed and efficiency"],
];
// The rows shown to a person with no plan yet (there is no login to ask agy with), so they can pick one
// and be led to connect.
const LEVELS_OF: [family: string, name: string, levels: string[]][] = [
  ["gemini-4-neon", "Gemini Neon", ["low", "medium", "high", "xhigh"]],
  ["gemini-4-carbon", "Gemini Carbon", ["low", "medium", "high"]],
  ["gemini-helium", "Gemini Helium", ["low", "medium", "high", "xhigh"]],
  ["gemini-4-hydrogen", "Gemini Hydrogen", ["low", "medium", "high", "xhigh"]],
];
export const OFFERED = LEVELS_OF.flatMap(([family, name, levels]) => levels.map((l) => ({ id: `${family}-${l}`, name: `${name} (${l === "xhigh" ? "XHigh" : l[0].toUpperCase() + l.slice(1)})` })));
const rank = (id: string): number => { const i = KNOWN.findIndex(([k]) => k === id); return i < 0 ? KNOWN.length : i; };

/** `list`: agy's models under their app ids. */
export function modelRows(list: { id: string; name: string }[]): ProviderModel[] {
  const rows = new Map<string, ProviderModel>();
  for (const m of list) {
    if (!offered(m.id)) continue;
    const id = LEVEL_ID.exec(m.id), name = LEVEL_NAME.exec(m.name);
    // a level only when id and name agree: brackets in a name are not always an effort
    const level = id && name && id[2] === name[2].toLowerCase() ? LEVELS.find((l) => l.id === id[2]) : undefined;
    const family = level ? id![1] : m.id;
    let row = rows.get(family);
    if (!row) {
      const description = KNOWN.find(([k]) => k === family)?.[1];
      rows.set(family, (row = { id: family, label: level ? name![1] : m.name, icon: GEMINI_ICON, ...(description ? { description } : {}) }));
    }
    if (level) (row.efforts ??= []).push({ ...level, model: m.id });
  }
  for (const row of rows.values()) {
    if (!row.efforts) continue;
    row.efforts.sort((a, b) => LEVELS.findIndex((l) => l.id === a.id) - LEVELS.findIndex((l) => l.id === b.id));
    row.effort = (row.efforts.find((e) => e.id === "medium") ?? row.efforts[0]).id;
  }
  return [...rows.values()].sort((a, b) => rank(a.id) - rank(b.id));
}
