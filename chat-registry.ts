// chat-registry.ts — single owner of live Conversation objects and active process claims.
// Invariants:
//   1. At most one non-closed Conversation per id.
//   2. A dropped Conversation never starts a process (claimRun refuses it; drop marks dropped = true).
//   3. A non-closed Conversation is never dropped (discard closes first; drop refuses live objects).

export interface RegistryEntry {
  id: string;
  dropped: boolean;
  lastActivity: number;
  isClosed(): boolean;
  hasSubscribers(): boolean;
  close(): void;
}

export type ClaimResult = "ok" | "dropped" | "duplicate";

export class ChatRegistry<T extends RegistryEntry> {
  private byKey = new Map<string, T>();
  // Active (starting or running) conversations, owned alongside the registry map so one place
  // enforces "at most one live process per id; a dropped object never starts a process" even for
  // an unregistered object or a mutated id.
  private active = new Set<T>();

  get(key: string): T | undefined {
    return this.byKey.get(key);
  }

  // Return an existing entry for `key`, or create and register a new one under `key` (or a fresh UUID).
  getOrCreate(key: string | null, make: (id: string) => T): { conv: T; created: boolean } {
    if (key) {
      const existing = this.byKey.get(key);
      if (existing) {
        existing.lastActivity = Date.now();
        return { conv: existing, created: false };
      }
    }
    const id = key || crypto.randomUUID();
    const conv = make(id);
    this.byKey.set(id, conv);
    return { conv, created: true };
  }

  // Register an additional key (such as the real or forked sessionId assigned on init) for `c`.
  // Refuses dropped objects and never displaces a different non-closed conversation.
  alias(key: string, c: T): boolean {
    if (!key || c.dropped) return false;
    const existing = this.byKey.get(key);
    if (existing === c) return true;
    if (existing) {
      if (!existing.isClosed()) {
        console.error(`[registry] alias refused: ${key} already held by live conversation`);
        return false;
      }
      this.drop(existing);
    }
    this.byKey.set(key, c);
    return true;
  }

  // Replace the entry at `key` with `c`, closing and dropping any prior entry first.
  replace(key: string, c: T): boolean {
    if (!key || c.dropped) {
      console.error(`[registry] replace refused: ${key || "(empty)"} dropped=${c.dropped}`);
      return false;
    }
    const prev = this.byKey.get(key);
    if (prev && prev !== c) {
      prev.close();
      this.drop(prev);
    }
    this.byKey.set(key, c);
    return true;
  }

  // Remove a closed conversation from every key and permanently mark it dropped.
  // Never drops a non-closed conversation: close it first (or use discard).
  drop(c: T): boolean {
    if (!c.isClosed()) {
      console.error(`[registry] drop refused: ${c.id} is not closed`);
      return false;
    }
    c.dropped = true;
    this.active.delete(c);
    for (const [k, v] of this.byKey) if (v === c) this.byKey.delete(k);
    return true;
  }

  // Close the entry at `key` and drop it from the registry.
  discard(key: string): T | undefined {
    const c = this.byKey.get(key);
    if (!c) return undefined;
    c.close();
    this.drop(c);
    return c;
  }

  // Drop a closed conversation only when no client is subscribed.
  reapIfIdle(c: T): boolean {
    if (c.hasSubscribers() || !c.isClosed()) return false;
    return this.drop(c);
  }

  // Synchronously claim permission to start a process for `c`.
  claimRun(c: T): ClaimResult {
    if (c.dropped) return "dropped";
    for (const other of this.active) {
      if (other !== c && other.id === c.id && !other.isClosed()) return "duplicate";
    }
    for (const other of this.byKey.values()) {
      if (other !== c && other.id === c.id && !other.isClosed()) return "duplicate";
    }
    this.active.add(c);
    return "ok";
  }

  releaseRun(c: T): void {
    this.active.delete(c);
  }

  isActive(c: T): boolean {
    return this.active.has(c);
  }

  all(): T[] {
    return [...new Set(this.byKey.values())];
  }

  keyCount(): number {
    return this.byKey.size;
  }
}
