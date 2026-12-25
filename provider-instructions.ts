// What a provider chat (not Claude) is told besides the chat UI: the person's shared instruction file,
// the provider's own file, and the memory Claude Code keeps for the same working folder. Core only, a
// plug-in has nothing to implement. Claude chats are not touched: Claude Code reads its own files.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join, resolve } from "path";

export const INSTRUCTIONS_MAX = 200_000; // characters, the two files with their includes and the index
const DEPTH = 3;
export const configDir = (): string => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };

// Claude Code's project folder for memory: the repository's root (the main one for a worktree), else
// the working folder, with every other character than a letter or digit replaced by "-".
export function projectRoot(cwd: string): string {
  const start = real(resolve(cwd));
  for (let dir = start; ; dir = dirname(dir)) {
    const git = join(dir, ".git");
    if (existsSync(git)) {
      try {
        if (statSync(git).isDirectory()) return dir;
        const linked = resolve(dir, readFileSync(git, "utf8").replace(/^gitdir:\s*/, "").trim());
        const common = join(linked, "commondir"); // only a worktree has one
        return existsSync(common) ? real(dirname(resolve(linked, readFileSync(common, "utf8").trim()))) : dir;
      } catch { return dir; }
    }
    if (dirname(dir) === dir) return start;
  }
}
export function memoryDir(cwd: string, config = configDir()): string {
  try {
    const own = (JSON.parse(readFileSync(join(config, "settings.json"), "utf8")) as { autoMemoryDirectory?: unknown }).autoMemoryDirectory;
    if (typeof own === "string" && own) return own.startsWith("~/") ? join(homedir(), own.slice(2)) : resolve(own);
  } catch { /* no settings */ }
  return join(config, "projects", projectRoot(cwd).replace(/[^a-zA-Z0-9]/g, "-"), "memory");
}

// A file with its "@path.md" lines replaced by those files, each taken once.
function expand(file: string, depth: number, seen: Set<string>, log: (line: string) => void): string {
  const key = real(file);
  if (seen.has(key)) return "";
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (e) { log(`instructions: ${file} not read: ${(e as Error).message}`); return ""; }
  seen.add(key);
  return text.split("\n").map((line) => {
    const named = /^@(\S.*\.md)\s*$/.exec(line)?.[1];
    if (!named) return line;
    const path = named.startsWith("~/") ? join(homedir(), named.slice(2)) : isAbsolute(named) ? named : resolve(dirname(file), named);
    if (depth >= DEPTH) { log(`instructions: ${path} skipped, includes go ${DEPTH} deep`); return ""; }
    return expand(path, depth + 1, seen, log);
  }).join("\n");
}

// What runs with no approval card. writable: files a setup chat also writes (provider-setup.ts).
export type MemoryAccess = { dir: string; readOnly: string[]; writable?: string[] };
// The shared instruction file and the provider's own.
export const instructionFiles = (provider: string, config = configDir()): [string, string] => [join(config, "AGENTS.md"), join(config, `${provider.toUpperCase()}.md`)];

export function providerInstructions(provider: string, cwd: string, log: (line: string) => void = (l) => console.warn(`[${provider}] ${l}`), config = configDir()): { text: string; access: MemoryAccess } {
  const files = instructionFiles(provider, config);
  const dir = memoryDir(cwd, config), seen = new Set<string>();
  try { mkdirSync(dir, { recursive: true }); } catch (e) { log(`instructions: ${dir} not made: ${(e as Error).message}`); }
  let left = INSTRUCTIONS_MAX;
  const capped = (text: string, what: string): string => {
    if (text.length > left) { log(`instructions: ${what} cut at ${INSTRUCTIONS_MAX} characters in all`); text = text.slice(0, left); }
    left -= text.length;
    return text;
  };
  const parts = files.flatMap((f) => {
    if (!existsSync(f)) return [];
    const body = capped(expand(f, 0, seen, log).trim(), f);
    return body ? [`## Instructions from ${f}\n\n${body}`] : [];
  });
  let index = "";
  try { index = capped(readFileSync(join(dir, "MEMORY.md"), "utf8").trim(), join(dir, "MEMORY.md")); } catch { /* no notes yet */ }
  parts.push(`## Rules

A new or changed rule goes into ${files[0]} when it fits any model, else into ${files[1]}. Claude's own instruction file is not edited from here.`);
  parts.push(`## Memory

Folder: ${dir}
It holds what earlier chats in this working folder learned; Claude Code uses the same folder. MEMORY.md is its index, one line per note: \`- [Title](file-name.md): what it holds\`. A note is one file with one fact:

---
name: <short-kebab-case-slug>
description: <one line>
metadata:
  type: user | feedback | project | reference
---

<the fact>

Read a note before relying on it. To remember something new, write its file in this folder and add its line to MEMORY.md. Change or remove a note that is wrong instead of adding a second one. Reading and writing in this folder needs no approval.

Index (MEMORY.md):
${index || "(empty)"}`);
  return { text: `\n\n${parts.join("\n\n")}`, access: { dir, readOnly: files } };
}
