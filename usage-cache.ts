// A non-blocking snapshot cache keyed by plan id: get() returns what is cached now and starts a
// background fetch when the entry is missing or older than ttl. Each key has its own snapshot.
export function makeUsageCache<T>(fetcher: (key: string) => Promise<T | null>, ttl: number, now: () => number = Date.now) {
  const snaps = new Map<string, { value: T; at: number }>();
  const busy = new Set<string>();
  const refresh = async (key: string): Promise<void> => {
    if (busy.has(key)) return;
    busy.add(key);
    try { const v = await fetcher(key); if (v) snaps.set(key, { value: v, at: now() }); } catch { /* keep the last snapshot */ }
    finally { busy.delete(key); }
  };
  return {
    refresh,
    get(key: string): T | null {
      const s = snaps.get(key);
      if (!s || now() - s.at > ttl) void refresh(key);
      return s?.value ?? null;
    },
    peek: (key: string): T | null => snaps.get(key)?.value ?? null, // starts nothing
    refreshing: (key: string): boolean => busy.has(key),
    drop(key: string): void { snaps.delete(key); },
  };
}
