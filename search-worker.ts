// The writing side of the search index (search-index.ts), off the server's event loop: reading and indexing
// every transcript takes minutes of CPU the first time.
import { metaLine } from "./chat-meta";
import { SearchIndex, type FromWorker, type SourceFile, type ToWorker } from "./search-index";

declare const self: Worker;
const post = (m: FromWorker) => self.postMessage(m);
let index: SearchIndex | null = null;
let files: SourceFile[] = [];

self.onmessage = (e: MessageEvent<ToWorker>) => {
  if ("open" in e.data) {
    index = new SearchIndex(e.data.open, { list: async () => files, metaLine, progressed: (percent) => post({ percent }) });
    return;
  }
  files = e.data.files;
  index!.sync().then(() => post({ done: true }), (err: Error) => { console.error("[search]", err); post({ failed: err.message }); });
};
