// The sidebar's chat tree: a chat another chat started, and that no person typed in, sits under it.
// `spawned`: started by another chat or a script, which one is not recorded. It goes with the orphans.
export interface TreeConv { sessionId: string; mtime: number; parent?: string; typed?: boolean; spawned?: boolean }
export interface TreeNode<C extends TreeConv> { conv: C; workers: TreeNode<C>[]; latest: number }
export type WorkerStatus = "waiting" | "thinking" | "unread";

export function buildConvTree<C extends TreeConv>(convs: C[], favorites: ReadonlySet<string>): { roots: TreeNode<C>[]; orphans: C[] } {
  const byId = new Map(convs.map((c) => [c.sessionId, c]));
  const isRoot = (c: C) => (!c.parent && !c.spawned) || !!c.typed || favorites.has(c.sessionId);
  const nodes = new Map<string, TreeNode<C>>(convs.map((c) => [c.sessionId, { conv: c, workers: [], latest: c.mtime }]));
  const roots: TreeNode<C>[] = [], orphans: C[] = [];
  for (const c of byId.values()) {
    if (isRoot(c)) { roots.push(nodes.get(c.sessionId)!); continue; }
    // Nested only when the parent chain reaches a root: an unloaded parent or a loop makes it an orphan.
    const seen = new Set<string>();
    let cur: C | undefined = c;
    while (cur && !isRoot(cur) && !seen.has(cur.sessionId)) { seen.add(cur.sessionId); cur = byId.get(cur.parent!); }
    if (cur && isRoot(cur)) nodes.get(c.parent!)!.workers.push(nodes.get(c.sessionId)!);
    else orphans.push(c);
  }
  const settle = (n: TreeNode<C>): number => {
    n.workers.sort((a, b) => b.conv.mtime - a.conv.mtime);
    for (const w of n.workers) n.latest = Math.max(n.latest, settle(w));
    return n.latest;
  };
  for (const r of roots) settle(r);
  return { roots: roots.sort((a, b) => b.latest - a.latest), orphans: orphans.sort((a, b) => b.mtime - a.mtime) };
}

// Every chat below a node.
export function workersOf<C extends TreeConv>(n: TreeNode<C>): C[] {
  return n.workers.flatMap((w) => [w.conv, ...workersOf(w)]);
}

// The one chat whose status a group of workers shows: a waiting one, else a thinking one, else an unread one.
export function leadWorker<C>(workers: C[], status: (c: C) => string | null): { conv: C; status: WorkerStatus } | null {
  for (const want of ["waiting", "thinking", "unread"] as const) {
    const conv = workers.find((c) => status(c) === want);
    if (conv) return { conv, status: want };
  }
  return null;
}
