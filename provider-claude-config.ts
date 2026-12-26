// What Claude Code finds by itself for a chat and an engine of another provider does not: the settings
// files with their hooks, the enabled plug-ins and the skills. Read where Claude Code reads them
// (https://code.claude.com/docs/en/settings, /skills, /hooks): the config folder (a guest's own), then
// the project. Core only; a provider gets the skills as folders (ProviderQueryArgs.options.skills).
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { configDir, projectRoot } from "./provider-instructions";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
export function readJson(file: string): Json {
  try { return obj(JSON.parse(readFileSync(file, "utf8"))); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[claude-config] ${file}:`, (e as Error).message); return {}; }
}

// The checkout the folder is in (a worktree's own root), else the folder.
function checkout(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return resolve(cwd);
  }
}
// User, project (the working folder's), project-local (the checkout's and the working folder's): a later
// one wins for a single value, hooks of all of them run.
export function settingsFiles(cwd: string, config = configDir()): string[] {
  const here = resolve(cwd);
  return [...new Set([join(config, "settings.json"), join(here, ".claude", "settings.json"), join(here, ".claude", "settings.local.json"), join(checkout(cwd), ".claude", "settings.local.json")])].filter((f) => existsSync(f));
}

// The enabled plug-ins with the folder each is installed in.
export function claudePlugins(cwd: string, config = configDir()): { id: string; name: string; dir: string }[] {
  const enabled = Object.assign({}, ...settingsFiles(cwd, config).map((f) => obj(readJson(f).enabledPlugins))) as Json;
  const installed = obj(readJson(join(config, "plugins", "installed_plugins.json")).plugins);
  return Object.keys(enabled).filter((id) => enabled[id] === true).flatMap((id) => {
    const at = (Array.isArray(installed[id]) ? installed[id] : []) as Json[];
    const mine = at.find((x) => typeof x.projectPath === "string" && resolve(x.projectPath) === projectRoot(cwd)) ?? at.find((x) => !x.projectPath);
    return typeof mine?.installPath === "string" && existsSync(mine.installPath) ? [{ id, name: id.split("@")[0], dir: mine.installPath }] : [];
  });
}

export type ProviderSkill = { name: string; dir: string }; // dir holds SKILL.md
function skillsIn(root: string): ProviderSkill[] {
  let names: string[] = [];
  try { names = readdirSync(root).sort(); } catch { return []; }
  return names.flatMap((name) => {
    const dir = join(root, name), file = join(dir, "SKILL.md");
    try {
      return !name.startsWith(".") && statSync(file).isFile() ? [{ name, dir }] : []; // a skill turned off in Settings has no SKILL.md
    } catch { return []; }
  });
}
// A person's own skill wins over a project's of the same name, the nearest project folder over the ones above.
export function claudeSkills(cwd: string, config = configDir()): ProviderSkill[] {
  const out = new Map<string, ProviderSkill>(), add = (list: ProviderSkill[]) => { for (const s of list) if (!out.has(s.name)) out.set(s.name, s); };
  add(skillsIn(join(config, "skills")));
  const root = checkout(cwd);
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    add(skillsIn(join(dir, ".claude", "skills")));
    if (dir === root || dirname(dir) === dir) break;
  }
  for (const p of claudePlugins(cwd, config)) add(skillsIn(join(p.dir, "skills")));
  return [...out.values()];
}
