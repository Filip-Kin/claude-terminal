// A read with a limit: a link that hangs rather than fails never settles a bare fetch.
export const HISTORY_MS = 30_000; // a chat's or a subagent's history: long ones take this on a loaded box

// `read` takes the body too: the limit covers all of it, and the request is dropped when it runs out.
export async function readTimed<T>(url: string, read: (r: Response) => Promise<T>, ms = HISTORY_MS): Promise<T> {
  const stop = new AbortController(), late = new Error("timeout");
  const timer = setTimeout(() => stop.abort(late), ms);
  try { return await read(await fetch(url, { signal: stop.signal })); }
  catch (e) { throw stop.signal.aborted ? late : e; }
  finally { clearTimeout(timer); }
}

// Asked once more after a timeout, while it is still `wanted`.
export async function retryTimeout<T>(read: () => Promise<T>, wanted: () => boolean = () => true): Promise<T> {
  try { return await read(); }
  catch (e) {
    if (!(e instanceof Error) || e.message !== "timeout" || !wanted()) throw e;
    console.warn("[load] timed out, asking again");
    return read();
  }
}
