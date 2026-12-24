// A model often opens one API message with [thinking, thinking, tool_use]: the first block is
// reasoning, the second is a short status line written for the user. This picks out that second
// block so the thread can show it as a normal message. Display only: nothing stored changes.

export type BlockLike = { kind: string; text?: string; bid?: string };

// Live ids are <API message id>:<block index>. Replay ids are <transcript row uuid>:0, one row per
// block, so they say nothing about the message and adjacency alone decides.
const messageId = (bid: string | undefined): string | null => (bid?.startsWith("msg_") ? bid.slice(0, bid.lastIndexOf(":")) : null);

// Two neighbouring items that are thinking blocks of (as far as the ids tell) one API message.
function paired(a: BlockLike | undefined, b: BlockLike | undefined): boolean {
  if (a?.kind !== "thinking" || b?.kind !== "thinking") return false;
  const x = messageId(a.bid), y = messageId(b.bid);
  return x === null || y === null || x === y;
}

// Index i is a status thought when it has text and is the SECOND of a linked run. A run of 3 or
// more (never seen in a real message) promotes only its second block.
export function isStatusThought(items: readonly BlockLike[], i: number): boolean {
  const it = items[i];
  return !!it?.text?.trim() && paired(items[i - 1], it) && !paired(items[i - 2], items[i - 1]);
}

// The same array with each status thought swapped for `promote(item)`, at the SAME index (edit,
// delete and the menu address the store by index). The swapped object is cached per source item so
// memoised rows keep their identity; `promote` must therefore depend on the item alone.
const promoted = new WeakMap<BlockLike, BlockLike>();
export function promoteStatusThoughts<T extends BlockLike>(items: T[], promote: (it: T) => T): T[] {
  let out: T[] | null = null;
  for (let i = 1; i < items.length; i++) {
    if (!isStatusThought(items, i)) continue;
    const src = items[i];
    let to = promoted.get(src) as T | undefined;
    if (!to) { to = promote(src); promoted.set(src, to); }
    out = out || items.slice();
    out[i] = to;
  }
  return out || items;
}
