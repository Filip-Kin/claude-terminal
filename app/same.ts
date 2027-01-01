// Value equality for plain JSON data (chat items).
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  const defined = (o: Record<string, unknown>) => Object.keys(o).filter((k) => o[k] !== undefined);
  const keys = defined(x);
  return keys.length === defined(y).length && keys.every((k) => same(x[k], y[k]));
}

// The value to hold after a poll: the held one when the answer says the same, so that setting it renders
// nothing. Sets by their members.
export function kept<T>(held: T, next: T): T {
  if (held instanceof Set && next instanceof Set) return held.size === next.size && [...next].every((x) => held.has(x)) ? held : next;
  return same(held, next) ? held : next;
}

// `next`, with each entry that equals the one held at its place replaced by the held object. Whatever is
// kept by identity (drawn blocks, the offline cache's changed-tail check) then sees only real changes.
export function keepSame<T>(held: readonly T[], next: readonly T[]): T[] {
  return next.map((x, i) => (i < held.length && same(held[i], x) ? held[i]! : x));
}
