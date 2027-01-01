// Read marks go to the server once: what one tap sets in several places is sent in one POST, and a mark
// that was sent is not sent again.
export function createReadPusher(post: (reads: Record<string, number>) => Promise<unknown>, later: (run: () => void) => void = (run) => void setTimeout(run, 300)) {
  const sent = new Map<string, number>();
  let waiting: Record<string, number> = {};
  const flush = () => {
    const out = waiting;
    waiting = {};
    if (!Object.keys(out).length) return;
    post(out).catch((e) => { // the local mark holds; the next mark or a sync sends it
      console.error("[reads]", e);
      for (const id in out) if (sent.get(id) === out[id]) sent.delete(id);
    });
  };
  return {
    flush,
    push(id: string, mark: number): void {
      if ((sent.get(id) ?? -Infinity) >= mark) return;
      sent.set(id, mark);
      if (!Object.keys(waiting).length) later(flush);
      waiting[id] = mark;
    },
  };
}
