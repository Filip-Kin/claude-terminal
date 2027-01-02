// The one line for something on its way.
import React, { useEffect, useState } from "react";

export const SLOW_MS = 15_000;
export const loadText = (waited: number, what = "conversation"): string => `Loading ${what}${waited < SLOW_MS ? "" : ": over 15 s"}`;

export function useWaited(since: number | null): number {
  const [, again] = useState(0);
  useEffect(() => {
    if (since === null) return;
    const left = since + SLOW_MS - Date.now();
    if (left <= 0) return;
    const t = setTimeout(() => again((n) => n + 1), left + 20);
    return () => clearTimeout(t);
  }, [since]);
  return since === null ? 0 : Date.now() - since;
}

export function LoadLine({ since, what }: { since: number; what?: string }) {
  return <div className="load-line" role="status">{loadText(useWaited(since), what)}</div>;
}

// A read that did not arrive: why, and the way to ask again.
export function LoadFailed({ why, onRetry }: { why: string; onRetry: () => void }) {
  return (
    <div className="net-banner warn" role="alert">
      Load failed: {why}
      <button type="button" className="load-retry" onClick={onRetry}>Retry</button>
    </div>
  );
}
