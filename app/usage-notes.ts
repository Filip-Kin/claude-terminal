// #region usage notes
// public/index.html has a plain-JS copy of this formatter (usageNotesLine). Change both together.
/** `text` shows as it is; `label` shows as "<label> until <when>". Both go away at `until`. */
export type UsageNote = { until: string; label?: string; text?: string; show?: string };

const DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/Detroit", month: "short", day: "numeric" });
const TIME = new Intl.DateTimeFormat("en-US", { timeZone: "America/Detroit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** The live notes as one line, joined by " · ", or null when every note has expired. */
export function usageNotesLine(notes: UsageNote[], nowMs: number): string | null {
  const parts = notes
    .filter((n) => Date.parse(n.until) > nowMs)
    .map((n) => n.text ?? `${n.label} until ${n.show ?? `${DAY.format(Date.parse(n.until))} ${TIME.format(Date.parse(n.until))}`}`);
  return parts.length ? parts.join(" · ") : null;
}
// #endregion
