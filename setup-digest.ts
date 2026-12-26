// The one file a setup chat reads (provider-setup.ts): the person's instruction file, every global rule
// file, and one row per hook with the script's leading comment. Built by code, so no model has to walk
// the tree or read hook source: on a real tree that cost over 2 million tokens a run (2026-12-25).
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "path";

export const DIGEST_MAX = 120_000; // bytes, the whole file
export const COMMENT_MAX = 600; // characters of one script's comment
const CUT_ROOM = 4_000; // kept back for the line that names what was left out
const HEAD = 16_384; // bytes of a script that are looked at

const bytes = (s: string): number => Buffer.byteLength(s);
const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const list = (dir: string): string[] => { try { return readdirSync(dir).sort(); } catch { return []; } };
const tilde = (p: string): string => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

// #region instruction files
const markdownIn = (dir: string): string[] => list(dir).flatMap((n) => {
  const p = join(dir, n);
  return isDir(p) ? markdownIn(p) : n.endsWith(".md") ? [p] : [];
});

// CLAUDE.md, what it includes with "@" lines, the rule files and folders it points to, and rules/*.md.
// Project rules are never followed.
export function instructionSources(config: string): string[] {
  const projects = [join(config, "project-rules") + sep, join(config, "projects") + sep];
  const found = new Set<string>();
  const add = (file: string, pointers: boolean): void => {
    const path = resolve(file);
    if (found.has(path) || !path.endsWith(".md") || projects.some((p) => path.startsWith(p)) || !isFile(path)) return;
    found.add(path);
    const text = readFileSync(path, "utf8");
    const at = (named: string) => (isAbsolute(tilde(named)) ? tilde(named) : resolve(dirname(path), named));
    for (const [, named] of text.matchAll(/^@(\S.*\.md)\s*$/gm)) add(at(named), pointers);
    if (!pointers) return;
    for (const [, named] of text.matchAll(/\]\(([^)\s<>]+\.md)\)/g)) if (!named.includes("://")) add(at(named), false);
    // a rule folder named in backticks, such as `~/.claude/rules/`
    for (const [, named] of text.matchAll(/`([^`\s<>]+\/)`/g)) {
      if (!/rule/i.test(basename(named)) || /project/i.test(basename(named))) continue;
      for (const f of markdownIn(at(named))) add(f, false);
    }
  };
  add(join(config, "CLAUDE.md"), true);
  for (const f of markdownIn(join(config, "rules"))) add(f, false);
  return [...found];
}
// #endregion

// #region hooks
export type HookRow = { event: string; matcher: string; command: string; script: string; comment: string };

// The comment lines at the top of a script: "#" or "//" lines, a /* */ block or a Python docstring.
export function leadingComment(source: string): string {
  const lines = source.split("\n");
  let i = lines[0]?.startsWith("#!") ? 1 : 0;
  const out: string[] = [];
  let closer = "";
  for (; i < lines.length; i++) {
    const line = lines[i].trim();
    if (closer) {
      const end = line.indexOf(closer);
      out.push(end < 0 ? line : line.slice(0, end));
      if (end >= 0) closer = "";
      continue;
    }
    const open = /^(?:[rRuU]?("""|''')|\/\*+)/.exec(line);
    if (open) {
      const mark = open[1] ?? "*/";
      const rest = line.slice(open[0].length), end = rest.indexOf(mark);
      out.push(end < 0 ? rest : rest.slice(0, end));
      if (end < 0) closer = mark;
      continue;
    }
    if (line.startsWith("//") || line.startsWith("#")) { if (!/^#.*coding[:=]/.test(line)) out.push(line.replace(/^(#+|\/\/+)\s?/, "")); continue; }
    if (line === "") continue;
    break;
  }
  const text = out.map((l) => l.replace(/^\*\s?/, "")).join(" ").replace(/\s+/g, " ").trim();
  return text.length > COMMENT_MAX ? text.slice(0, COMMENT_MAX - 1) + "…" : text;
}

const INTERPRETER = /^(env|sh|bash|zsh|python[\d.]*|node|bun|deno|uv|ruby|perl)$/;
// The script a hook command runs: its first word that is a path to a file and not an interpreter.
function scriptOf(command: string, config: string): string {
  const expanded = command
    .replace(/\$\{?CLAUDE_CONFIG_DIR\}?/g, () => config)
    .replace(/\$\{?HOME\}?/g, () => homedir());
  for (const word of expanded.match(/"[^"]*"|'[^']*'|[^\s;|&()<>]+/g) ?? []) {
    const path = tilde(word.replace(/^["']|["']$/g, ""));
    if (isAbsolute(path) && !INTERPRETER.test(basename(path)) && isFile(path)) return path;
  }
  return "";
}
function head(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(HEAD), n = readSync(fd, buf, 0, HEAD, 0);
    const text = buf.toString("utf8", 0, n);
    return text.includes("\0") ? "" : text; // a binary has no comment
  } finally { closeSync(fd); }
}
// a key written into a command line does not go along
const redact = (command: string): string => command.replace(/((?:token|secret|password|passwd|api[_-]?key|authorization)["']?\s*[=:]\s*(?:bearer\s+)?)[^\s"';]+/gi, "$1[redacted]");

export function hookRows(config: string): HookRow[] {
  let hooks: Record<string, { matcher?: string; hooks?: { type?: string; command?: string; prompt?: string }[] }[]>;
  try { hooks = (JSON.parse(readFileSync(join(config, "settings.json"), "utf8")) as { hooks?: typeof hooks }).hooks ?? {}; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[setup] hooks not read:", e);
    return [];
  }
  const rows: HookRow[] = [];
  for (const [event, groups] of Object.entries(hooks)) for (const g of groups ?? []) for (const h of g.hooks ?? []) {
    const command = h.command ?? `${h.type ?? "hook"}: ${h.prompt ?? ""}`.slice(0, COMMENT_MAX);
    const script = h.command ? scriptOf(h.command, config) : "";
    let comment = "";
    try { if (script) comment = leadingComment(head(script)); } catch (e) { console.error(`[setup] ${script}:`, e); }
    rows.push({ event, matcher: g.matcher ?? "", command: redact(command), script, comment });
  }
  return rows;
}
// #endregion

// #region digest
const cell = (s: string): string => s.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|") || "-";

export function buildDigest(config: string, max = DIGEST_MAX): { text: string; cut: string[] } {
  const room = max - CUT_ROOM;
  const parts: string[] = [], cut: string[] = [];
  let used = 200; // the header
  const add = (part: string, name: string): boolean => {
    if (used + bytes(part) + 2 > room) { cut.push(name); return false; }
    used += bytes(part) + 2;
    parts.push(part);
    return true;
  };
  for (const file of instructionSources(config)) {
    const text = readFileSync(file, "utf8").trimEnd();
    add(`## ${file}\n\n${text}`, `${file} (${bytes(text)} bytes)`);
  }
  const rows = hookRows(config);
  if (rows.length) {
    const title = `## Hooks (${join(config, "settings.json")})\n\n| Event | Matcher | Command | Script | Comment |\n|---|---|---|---|---|`;
    const seen = new Set<string>();
    const lines = rows.map((r) => {
      const comment = r.script && seen.has(r.script) ? "(as above)" : r.comment;
      if (r.script) seen.add(r.script);
      return `| ${[r.event, r.matcher, r.command, r.script, comment].map(cell).join(" | ")} |`;
    });
    let kept = 0, size = used + bytes(title) + 2;
    while (kept < lines.length && size + bytes(lines[kept]) + 1 <= room) size += bytes(lines[kept++]) + 1;
    if (kept) { parts.push([title, ...lines.slice(0, kept)].join("\n")); used = size; }
    if (kept < lines.length) cut.push(`${lines.length - kept} of ${lines.length} hook rows`);
  }
  const dir = join(config, "project-rules");
  const projects = list(dir).map((n) => join(dir, n)).filter((p) => isDir(p) || p.endsWith(".md"));
  if (projects.length) add(`## Project rules (paths only, not included)\n\n${projects.map((p) => `- ${p}${isDir(p) ? sep : ""}`).join("\n")}`, "the project rule paths");

  if (cut.length) {
    let line = `Cut at ${max} bytes. Left out: ${cut.join("; ")}.`;
    while (bytes(line) > CUT_ROOM - 10) line = line.slice(0, -100) + "…";
    parts.push(line);
  }
  const body = parts.join("\n\n") + "\n";
  // the total counts this header too, so settle it
  let size = bytes(body), text = "";
  for (;;) {
    text = `# Instruction digest (${size} bytes)\n\n${body}`;
    if (bytes(text) === size) return { text, cut };
    size = bytes(text);
  }
}

export function writeDigest(dir: string, provider: string, config: string): { file: string; bytes: number; cut: string[] } {
  const { text, cut } = buildDigest(config);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const file = join(dir, `${provider}-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(file, text);
  return { file, bytes: bytes(text), cut };
}
// #endregion
