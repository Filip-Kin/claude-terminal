// Word index over the chats' message text for the sidebar search. An interim until the chat store's own word index
// (docs/design/chat-store.md, 6.6) replaces it: delete this file, its test and the callers in app-server.ts.
// The database is derived from the transcripts and can be deleted at any time.
//
// A message's rowid is chat number * SPAN + its place in the chat, so hits are grouped, counted and ordered
// inside the word index alone, without reading a message.
import { Database } from "bun:sqlite";
import { existsSync, rmSync, statSync } from "node:fs";
import { newState, readAppended, type ReadState } from "./transcript-lines";
import { findMatch, searchTerms } from "./app/search-match";
import { HIDDEN_STRIP } from "./user-rows";
import type { ChatMeta as LineMeta } from "./chat-meta";

const SPAN = 16_777_216; // messages one chat can hold
const VERSION = 1; // of the tables and of what is indexed: another one starts over

export type ChatMeta = Required<LineMeta>;
export interface SourceFile { path: string; sessionId: string; project: string; mtime: number }
export interface IndexedChat extends ChatMeta { path: string; sessionId: string; project: string; mtime: number }
export interface MessageHit { chat: IndexedChat; title: string; count: number; snippet: string }
export interface SearchSource {
  list: () => Promise<SourceFile[]>; // every chat's transcript, newest first
  metaLine: (meta: ChatMeta, line: string) => void; // title and folder, the same way the chat list reads them
  progressed?: (percent: number | null) => void;
}

interface FileRow extends ChatMeta {
  id: number; path: string; chat: string; project: string; mtime: number;
  size: number; statMtime: number; ino: number; at: number; sig: string; n: number;
}

const emptyMeta = (): ChatMeta => ({ title: null, cwd: null, first: null, aiTitle: null, entry: null, short: null });
const chatOf = (r: FileRow): IndexedChat => ({ path: r.path, sessionId: r.chat, project: r.project, mtime: r.mtime, title: r.title, cwd: r.cwd, first: r.first, aiTitle: r.aiTitle, entry: r.entry, short: r.short });
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

// The words a person typed or read: string content or text blocks of a user or assistant line.
export function messageText(line: string): string | null {
  if (!line.includes('"user"') && !line.includes('"assistant"')) return null;
  let o: { type?: unknown; message?: { content?: unknown } };
  try { o = JSON.parse(line); } catch { return null; }
  if (o?.type !== "user" && o?.type !== "assistant") return null;
  const c = o.message?.content;
  const text = typeof c === "string" ? c
    : Array.isArray(c) ? c.map((b: { type?: unknown; text?: unknown } | null) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).filter(Boolean).join(" ")
    : "";
  return text.replace(HIDDEN_STRIP, " ").trim() || null;
}

function openDb(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  if (version !== VERSION) {
    db.exec(`DROP TABLE IF EXISTS words; DROP TABLE IF EXISTS msg; DROP TABLE IF EXISTS file; DROP TABLE IF EXISTS state;`);
    db.exec(`
      CREATE TABLE file (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, chat TEXT NOT NULL, project TEXT NOT NULL, mtime REAL NOT NULL,
        size INTEGER NOT NULL, statMtime REAL NOT NULL, ino INTEGER NOT NULL, at INTEGER NOT NULL, sig TEXT NOT NULL, n INTEGER NOT NULL,
        title TEXT, cwd TEXT, first TEXT, aiTitle TEXT, entry TEXT, short TEXT);
      CREATE TABLE msg (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE VIRTUAL TABLE words USING fts5(body, content='msg', content_rowid='id', prefix='2 3', tokenize='unicode61 remove_diacritics 2');
      CREATE TRIGGER msg_ai AFTER INSERT ON msg BEGIN INSERT INTO words(rowid, body) VALUES (new.id, new.body); END;
      CREATE TRIGGER msg_ad AFTER DELETE ON msg BEGIN INSERT INTO words(words, rowid, body) VALUES ('delete', old.id, old.body); END;
    `);
    db.exec(`PRAGMA user_version = ${VERSION}`);
  }
  return db;
}

// What the index already read of each transcript, for a server that has just started: the title and folder
// with the position they were read to, so only what was appended since is read again. Null: not indexed,
// no index, or one of another version.
export type SavedRead = { st: ReadState; size: number; mtimeMs: number; meta: ChatMeta };
export function savedReads(path: string): (file: string) => SavedRead | null {
  let db: Database | null = null, broken = false;
  return (file) => {
    if (broken) return null;
    try {
      if (!db) {
        if (!existsSync(path)) return null; // not built yet: looked for again at the next ask
        db = new Database(path, { readonly: true });
        if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version !== VERSION) { broken = true; db.close(); return null; }
      }
      const r = db.query<FileRow, [string]>("SELECT * FROM file WHERE path = ?").get(file);
      if (!r || !r.at) return null;
      return { st: { ino: r.ino, at: r.at, sig: r.sig }, size: r.size, mtimeMs: r.statMtime, meta: { title: r.title, cwd: r.cwd, first: r.first, aiTitle: r.aiTitle, entry: r.entry, short: r.short } };
    } catch (e) { broken = true; console.error("[search] saved reads not used:", (e as Error).message); return null; }
  };
}

export class SearchIndex {
  private db: Database;
  private running: Promise<void> | null = null;
  private built: boolean; // every chat has been read once
  private done = 0;
  private total = 0;
  private closed = false;
  private unreadable = new Map<string, number>(); // path -> mtime it failed at: logged once, tried again after a change

  constructor(path: string, private source: SearchSource) {
    try { this.db = openDb(path); }
    catch (e) {
      console.error("[search] index unreadable, starting over:", e);
      for (const f of [path, path + "-wal", path + "-shm"]) rmSync(f, { force: true });
      this.db = openDb(path);
    }
    this.built = !!this.db.query("SELECT 1 FROM state WHERE key = 'built'").get();
  }

  // Percent of the first build, by bytes; null once every chat has been read (by this connection or the worker's).
  progress(): number | null {
    this.built ||= !!this.db.query("SELECT 1 FROM state WHERE key = 'built'").get();
    return this.built ? null : this.total ? Math.min(99, Math.floor((this.done / this.total) * 100)) : 0;
  }

  // Reads what is new in every chat. One run at a time: a call during a run gets that run.
  sync(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.running ??= this.sweep().finally(() => { this.running = null; });
    return this.running;
  }

  private async sweep(): Promise<void> {
    const list = await this.source.list();
    const known = new Map(this.db.query<FileRow, []>("SELECT * FROM file").all().map((r) => [r.path, r]));
    const todo: { f: SourceFile; size: number; statMtime: number; row: FileRow | undefined }[] = [];
    const touch = this.db.query("UPDATE file SET mtime = ? WHERE id = ?");
    let seen = 0;
    for (const f of list) {
      if (++seen % 200 === 0) await yieldLoop();
      if (this.closed) return;
      let st; try { st = statSync(f.path); } catch { continue; }
      const row = known.get(f.path);
      known.delete(f.path);
      if (this.unreadable.get(f.path) === st.mtimeMs) continue;
      if (!row || row.size !== st.size || row.statMtime !== st.mtimeMs) todo.push({ f, size: st.size, statMtime: st.mtimeMs, row });
      else if (row.mtime !== f.mtime) touch.run(f.mtime, row.id);
    }
    // What is left was not listed: deleted chats. An empty list means the folder could not be read.
    if (list.length) for (const r of known.values()) this.drop(r.id);
    this.done = 0;
    this.total = todo.reduce((sum, t) => sum + Math.max(0, t.size - (t.row?.at ?? 0)), 0);
    for (const t of todo) {
      await yieldLoop();
      if (this.closed) return;
      try { await this.read(t.f, t.size, t.statMtime, t.row); this.unreadable.delete(t.f.path); }
      catch (e) { this.unreadable.set(t.f.path, t.statMtime); console.error(`[search] ${t.f.path} not indexed: ${(e as Error).message}`); }
      this.done += Math.max(0, t.size - (t.row?.at ?? 0));
      this.source.progressed?.(this.progress());
    }
    if (!this.built && list.length) {
      this.db.query("INSERT OR REPLACE INTO state (key, value) VALUES ('built', '1')").run();
      this.built = true;
    }
  }

  private async read(f: SourceFile, size: number, statMtime: number, row: FileRow | undefined): Promise<void> {
    const st: ReadState = row ? { ino: row.ino, at: row.at, sig: row.sig } : newState();
    let meta: ChatMeta = row ? chatOf(row) : emptyMeta();
    let n = row?.n ?? 0, reset = false;
    let bodies: string[] = [];
    await readAppended(f.path, st, (line) => {
      this.source.metaLine(meta, line);
      const text = messageText(line);
      if (text) bodies.push(text);
    }, () => { reset = true; meta = emptyMeta(); bodies = []; n = 0; });
    if (this.closed) return;
    // Rows and read position in one transaction: a stop in between repeats the read, never doubles a message.
    this.db.transaction(() => {
      const id = row?.id ?? Number(this.db.query("INSERT INTO file (path, chat, project, mtime, size, statMtime, ino, at, sig, n) VALUES (?, ?, ?, ?, 0, 0, 0, 0, '', 0)")
        .run(f.path, f.sessionId, f.project, f.mtime).lastInsertRowid);
      if (reset) this.deleteMessages(id);
      const add = this.db.query("INSERT INTO msg (id, body) VALUES (?, ?)");
      for (const body of bodies) add.run(id * SPAN + n++, body);
      this.db.query("UPDATE file SET mtime = ?, size = ?, statMtime = ?, ino = ?, at = ?, sig = ?, n = ?, title = ?, cwd = ?, first = ?, aiTitle = ?, entry = ?, short = ? WHERE id = ?")
        .run(f.mtime, size, statMtime, st.ino, st.at, st.sig, n, meta.title, meta.cwd, meta.first, meta.aiTitle, meta.entry, meta.short, id);
    })();
  }

  private deleteMessages(id: number): void {
    this.db.query("DELETE FROM msg WHERE id >= ? AND id < ?").run(id * SPAN, (id + 1) * SPAN);
  }

  private drop(id: number): void {
    this.db.transaction(() => { this.deleteMessages(id); this.db.query("DELETE FROM file WHERE id = ?").run(id); })();
  }

  // Every indexed chat, newest first.
  chats(): IndexedChat[] {
    return this.db.query<FileRow, []>("SELECT * FROM file ORDER BY mtime DESC").all().map(chatOf);
  }

  // Chats with a message holding every word of `q`, newest first. `accept` gives the chat's title, or null to leave it out.
  messages(q: string, accept: (chat: IndexedChat) => string | null, cap: number): MessageHit[] {
    const terms = searchTerms(q);
    if (!terms.length) return [];
    // Quoted words: nothing typed is read as query syntax.
    const match = terms.map((t) => `"${t}"*`).join(" ");
    const groups = this.db.query<{ f: number; count: number; hit: number }, [string]>(
      `SELECT rowid / ${SPAN} AS f, COUNT(*) AS count, MIN(rowid) AS hit FROM words WHERE words MATCH ? GROUP BY f`).all(match);
    const byFile = new Map(groups.map((g) => [g.f, g]));
    const files = this.db.query<{ id: number }, []>("SELECT id FROM file ORDER BY mtime DESC").all().filter((r) => byFile.has(r.id));
    const file = this.db.query<FileRow, [number]>("SELECT * FROM file WHERE id = ?");
    const body = this.db.query<{ body: string }, [number]>("SELECT body FROM msg WHERE id = ?");
    const hits: MessageHit[] = [], seen = new Set<string>();
    for (const { id } of files) {
      const chat = chatOf(file.get(id)!), g = byFile.get(id)!;
      if (seen.has(chat.sessionId) || !existsSync(chat.path)) continue; // deleted since the last run
      const title = accept(chat);
      if (title === null) continue;
      seen.add(chat.sessionId);
      hits.push({ chat, title, count: g.count, snippet: snippetOf(body.get(g.hit)?.body ?? "", q) });
      if (hits.length >= cap) break;
    }
    return hits;
  }

  close(): void { this.closed = true; this.db.close(); }
}

// #region the server's handle: reads here, writes in a worker thread so that no request waits for a transcript
export interface BackgroundIndex {
  index: SearchIndex; // for reading only
  sync: () => Promise<void>;
  progress: () => number | null;
  close: () => void;
}
export type ToWorker = { open: string } | { files: SourceFile[] };
export type FromWorker = { percent: number | null } | { done: true } | { failed: string };

export function backgroundIndex(path: string, list: () => Promise<SourceFile[]>): BackgroundIndex {
  // opened here first: the tables exist (or a damaged file is replaced) before the worker opens it
  const index = new SearchIndex(path, { list: async () => [], metaLine: () => {} });
  let worker: Worker | null = null, running: Promise<void> | null = null, percent = 0;
  let settle: { resolve: () => void; reject: (e: Error) => void } | null = null;
  const fail = (why: string) => { settle?.reject(new Error(why)); worker?.terminate(); worker = null; };
  const start = (): Worker => {
    const w = new Worker(new URL("./search-worker.ts", import.meta.url).href);
    w.unref();
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      if ("percent" in e.data) percent = e.data.percent ?? 100;
      else if ("failed" in e.data) settle?.reject(new Error(e.data.failed));
      else settle?.resolve();
    };
    w.onerror = (e) => fail(e.message || "search worker stopped");
    w.postMessage({ open: path } satisfies ToWorker);
    return w;
  };
  const run = async () => {
    const files = await list();
    worker ??= start();
    await new Promise<void>((resolve, reject) => { settle = { resolve, reject }; worker!.postMessage({ files } satisfies ToWorker); });
  };
  return {
    index,
    sync: () => (running ??= run().finally(() => { running = null; settle = null; })),
    progress: () => (index.progress() === null ? null : Math.min(99, percent)),
    close: () => { fail("closed"); index.close(); },
  };
}
// #endregion

export function snippetOf(text: string, q: string): string {
  const m = findMatch(text, q) ?? { at: 0, length: 0 };
  const from = Math.max(0, m.at - 40);
  return (from > 0 ? "…" : "") + text.slice(from, m.at + m.length + 70).replace(/\s+/g, " ").trim() + "…";
}
