// Claude Wrapped: which project a prompt was about. A session's start folder says nothing (every /app chat starts in the
// home folder, every terminal tab in the Nextcloud files root), so the project comes from what the turn touched: the
// absolute paths in its tool calls, mapped to a project root. Used by wrapped-scan.ts (real filesystem) and the tests.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

// #region path to project
// A project is the nearest ancestor holding a .git (a git worktree resolves to its main repo, so claude-terminal-wrapped
// counts as claude-terminal), else the first folder under a Projects/ directory, else nothing. The home directory,
// ~/.claude, /tmp and node_modules are never a project. A path that does not exist walks up to the nearest one that does.
export function makeRootResolver(home = process.env.HOME || "", fsys: { exists: (p: string) => boolean; isFile: (p: string) => boolean; read: (p: string) => string } = { exists: (p: string) => existsSync(p), isFile: (p: string) => { try { return statSync(p).isFile(); } catch { return false; } }, read: (p: string) => readFileSync(p, "utf8") }): (path: string) => string | null {
  const gitName = new Map<string, string | null>(); // per directory: the repo name at or above it, memoised
  const h = home.replace(/\/+$/, "");
  const excluded = (p: string) => p === h || p.startsWith(h + "/.claude") || p === "/tmp" || p.startsWith("/tmp/") || p.includes("/node_modules/") || p.endsWith("/node_modules");
  const repoAt = (dir: string): string | null => {
    const g = join(dir, ".git");
    if (!fsys.exists(g)) return null;
    if (fsys.isFile(g)) {
      try {
        const m = /^gitdir:\s*(.+)$/m.exec(fsys.read(g));
        if (m) {
          const target = resolve(dir, m[1].trim());
          const i = target.indexOf("/.git/worktrees/");
          if (i > 0) return basename(target.slice(0, i)); // a worktree: its main repo
        }
      } catch { /* unreadable pointer: the folder itself */ }
    }
    return basename(dir);
  };
  const up = (dir: string): string | null => {
    if (dir === "/" || dir === "" || dir === h) return null; // never above the home directory, never the home directory
    if (gitName.has(dir)) return gitName.get(dir)!;
    const r = repoAt(dir) ?? up(dirname(dir));
    gitName.set(dir, r);
    return r;
  };
  const memo = new Map<string, string | null>();
  return (path: string) => {
    if (!path.startsWith("/")) return null;
    const hit = memo.get(path);
    if (hit !== undefined) return hit;
    let r: string | null = null;
    if (!excluded(path)) {
      r = up(path);
      if (!r) {
        const seg = path.split("/");
        const i = seg.indexOf("Projects");
        if (i >= 0 && seg[i + 1]) r = seg[i + 1];
      }
    }
    memo.set(path, r);
    return r;
  };
}
// #endregion

// #region turns
export interface TouchEvent { ts: number; dir: string; w: number }
const MAX_DIRS_PER_TURN = 8;
const LOOKAHEAD_TURNS = 3;

// One project per turn (a turn runs from one typed prompt to the next). `pts` are the prompt times in order, `events` the
// tool-call path touches of the session and its subagents. The turn's project is the root with the most weighted touches
// (Edit/Write 3, the rest 1). A turn that touched no project inherits the previous turn's; leading turns take the first
// project the session reaches within the next 3 turns; what is still open falls back to the session's start folder when
// that is inside a real project, else stays null (outside a project).
export function turnProjects(pts: number[], events: TouchEvent[], rootOf: (path: string) => string | null, cwdProject: string | null): (string | null)[] {
  const n = pts.length;
  const perTurn: Map<string, number>[] = Array.from({ length: n }, () => new Map());
  const sorted = [...events].sort((a, b) => a.ts - b.ts);
  let i = 0;
  for (const e of sorted) {
    while (i + 1 < n && e.ts >= pts[i + 1]) i++;
    if (n) { const m = perTurn[i]; m.set(e.dir, (m.get(e.dir) || 0) + e.w); }
  }
  const own: (string | null)[] = perTurn.map((m) => {
    const w = new Map<string, number>();
    for (const [dir, x] of [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_DIRS_PER_TURN)) {
      const p = rootOf(dir);
      if (p) w.set(p, (w.get(p) || 0) + x);
    }
    let best: string | null = null, bw = 0;
    for (const [p, x] of w) if (x > bw || (x === bw && best !== null && p < best)) { best = p; bw = x; }
    return best;
  });
  const out = own.slice();
  for (let t = 0; t < n; t++) {
    if (out[t]) continue;
    if (t > 0 && out[t - 1]) { out[t] = out[t - 1]; continue; }
    let found: string | null = null;
    for (let k = t + 1; k <= Math.min(n - 1, t + LOOKAHEAD_TURNS); k++) if (own[k]) { found = own[k]; break; }
    out[t] = found ?? cwdProject;
  }
  return out;
}

// Active milliseconds per turn from a flat sorted interval list [s0,e0,s1,e1,...]. Turn i owns [pts[i], pts[i+1]); the
// first turn also owns anything before it and the last one anything after, so the sum is the whole list.
export function turnMs(iv: number[], pts: number[]): number[] {
  const out = new Array<number>(pts.length).fill(0);
  if (!pts.length) return out;
  let t = 0;
  for (let k = 0; k + 1 < iv.length; k += 2) {
    let s = iv[k];
    const e = iv[k + 1];
    while (t + 1 < pts.length && pts[t + 1] <= s) t++;
    let u = t;
    while (s < e) {
      const end = u + 1 < pts.length ? Math.min(e, pts[u + 1]) : e;
      out[u] += end - s;
      s = end;
      u++;
      if (u >= pts.length) { break; }
    }
  }
  return out;
}
// #endregion
