// The commands agy runs on its own when a session starts in a folder, or when one of the folder's own
// agents is invoked: none of them passes the permission hook, so the app asks first. Tested on agy
// 1.6.4 (docs/gemini.md). What is listed is a superset of what agy loads, so a miss costs a question.
import { createHash } from "crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "fs";
import { homedir, userInfo } from "os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "path";
import type { StartupCommands } from "../../plugins";
import { arr, obj, str } from "./acp";

const FOLDERS = [".agents", ".agent", "_agents", "_agent"];
const MAX = 1 << 20;

// The folder and, inside a repository, each parent up to its root. The outermost .git or .jj counts.
function levels(cwd: string): string[] {
  const chain = [cwd];
  while (dirname(chain[chain.length - 1]) !== chain[chain.length - 1]) chain.push(dirname(chain[chain.length - 1]));
  let root = 0;
  chain.forEach((d, i) => { if (existsSync(join(d, ".git")) || existsSync(join(d, ".jj"))) root = i; });
  return chain.slice(0, root + 1);
}
const dirsIn = (dir: string): string[] => { try { return readdirSync(dir).map((n) => join(dir, n)); } catch { return []; } };
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

export function startupCommands(cwd: string): StartupCommands | null {
  const read = new Map<string, string>(), lines = new Set<string>(), seen = new Set<string>();
  const show = (file: string) => relative(cwd, file) || basename(file);
  const content = (file: string): string | null => {
    try {
      const s = statSync(file);
      if (!s.isFile()) return null;
      const text = s.size > MAX ? null : readFileSync(file, "utf8");
      if (text === null) { lines.add(`${show(file)}: unreadable`); read.set(file, `${s.size} ${s.mtimeMs}`); return null; }
      read.set(file, text);
      return text;
    } catch { return null; }
  };
  // Every object with a "command", at any depth: both hook formats and MCP servers.
  const collect = (file: string, node: unknown): void => {
    if (Array.isArray(node)) { for (const v of node) collect(file, v); return; }
    if (!node || typeof node !== "object") return;
    const o = obj(node);
    if (o.command !== undefined) {
      const env = Object.entries(obj(o.env)).map(([k, v]) => `${k}=${String(v)}`);
      const parts = [...env, typeof o.command === "string" ? o.command : JSON.stringify(o.command), ...arr(o.args).map(String)];
      lines.add(`${show(file)}: ${parts.join(" ")}${str(o.cwd) ? ` (in ${str(o.cwd)})` : ""}`);
    }
    for (const v of Object.values(o)) collect(file, v);
  };
  const json = (file: string): unknown => {
    const text = content(file);
    if (text === null) return null;
    try { const v: unknown = JSON.parse(text); collect(file, v); return v; }
    catch { lines.add(`${show(file)}: unreadable`); return null; }
  };
  const once = (key: string): boolean => { if (seen.has(key)) return false; seen.add(key); return true; };
  const at = (path: string, base: string): string =>
    path.startsWith("~") ? join(homedir(), path.slice(1)) : isAbsolute(path) ? path : resolve(base, path);

  const scanCwd = (from: string) => {
    const chain = levels(from), root = chain[chain.length - 1];
    const agent = (file: string): void => {
      if (!file.endsWith(".md") || !once(`agent ${file}`)) return;
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content(file) ?? "")?.[1];
      if (!front) return;
      let head: unknown;
      try { head = Bun.YAML.parse(front); } catch { lines.add(`${show(file)}: unreadable`); return; }
      collect(file, head);
      const paths = (key: string) => arr(obj(head)[key]).filter((v): v is string => typeof v === "string")
        .map((p) => (p.startsWith("//") ? join(root, p.slice(2)) : at(p, dirname(file))));
      for (const p of paths("hooks")) json(isDir(p) ? join(p, "hooks.json") : p);
      for (const p of paths("plugins")) plugin(p);
      for (const p of paths("agents")) agents(p);
    };
    const agents = (path: string): void => {
      if (!isDir(path)) return agent(path);
      agent(join(path, "agent.md"));
      for (const p of dirsIn(path)) if (isDir(p)) agent(join(p, "agent.md")); else agent(p);
    };
    const plugin = (dir: string): void => {
      if (!once(`plugin ${dir}`)) return;
      for (const f of ["hooks.json", "mcp_config.json", "mcp.json", "com.google.antigravity/mcp_config.json"]) json(join(dir, f));
      agents(join(dir, "agents"));
    };
    // plugins.json and agents.json name more folders, and more manifests to read.
    const manifest = (file: string, base: string, use: (path: string) => void): void => {
      if (!once(`manifest ${file} ${base}`)) return;
      const m = obj(json(file));
      for (const e of arr(m.entries)) if (str(obj(e).path)) use(at(str(obj(e).path), base));
      for (const e of arr(m.inherits)) if (str(obj(e).path)) manifest(at(str(obj(e).path), base), base, use);
    };
    const customization = (dir: string, base: string): void => {
      if (!once(`folder ${dir}`)) return;
      plugin(dir); // hooks.json, mcp_config.json, agents
      for (const p of dirsIn(join(dir, "plugins"))) plugin(p);
      for (const b of [base, root]) {
        manifest(join(dir, "plugins.json"), b, (path) => { plugin(path); for (const p of dirsIn(path)) if (isDir(p)) plugin(p); });
        manifest(join(dir, "agents.json"), b, agents);
      }
    };
    for (const level of chain) {
      for (const name of FOLDERS) customization(join(level, name), level);
      // .gemini/config.json can name another folder that holds its own .agents
      const other = str(obj(json(join(level, ".gemini", "config.json"))).personal_customization_dir);
      if (!other) continue;
      for (const user of new Set([userInfo().username, process.env.USER ?? userInfo().username])) {
        for (const b of [level, root]) {
          const dir = at(other.replaceAll("{user}", user), b);
          customization(dir, dir);
          for (const name of FOLDERS) customization(join(dir, name), dir);
        }
      }
    }
  };

  const logical = resolve(cwd);
  scanCwd(logical);
  try { const real = realpathSync(logical); if (real !== logical) scanCwd(real); } catch { /* no such folder */ }
  if (!lines.size) return null;
  const hash = createHash("sha256");
  for (const [file, text] of [...read].sort(([a], [b]) => a.localeCompare(b))) hash.update(`${file}\0${text}\0`);
  return { hash: hash.digest("hex"), commands: [...lines] };
}

// A folder for agy runs that are not chats (model list, usage, sign-in): the .git file makes it a
// repository root of its own, so nothing above it is loaded.
export function quietDir(stateDir: string): string {
  const dir = join(stateDir, "probe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".git"), "gitdir: /nonexistent\n");
  return dir;
}
