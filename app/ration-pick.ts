// Which ration track the bar shows: the tighter one, only when nearly empty.
// overlay.js repeats this rule inline (plain browser JS); keep the two in step.

export type RationTrack = { active: boolean; spent: boolean; used: number; allowance: number; remaining: number; nextAtLabel: string | null };
export type RationName = "weekly" | "fable";
export type RationTracks = { weekly: RationTrack | null; fable: RationTrack | null };

/** A track shows only while its remaining percentage is under this. */
export const RATION_SHOW_BELOW = 10;

/**
 * Candidates: the weekly track if active, the fable track if active and a Fable model is selected.
 * The lowest `remaining` wins (tie: weekly). It shows only when under RATION_SHOW_BELOW; a spent track counts.
 */
export function pickRationTrack(tracks: RationTracks | null | undefined, fableSelected: boolean): { name: RationName; track: RationTrack } | null {
  const weekly = tracks?.weekly?.active ? tracks.weekly : null;
  const fable = fableSelected && tracks?.fable?.active ? tracks.fable : null;
  let pick: { name: RationName; track: RationTrack } | null = null;
  if (weekly) pick = { name: "weekly", track: weekly };
  if (fable && (!pick || fable.remaining < pick.track.remaining)) pick = { name: "fable", track: fable };
  if (!pick) return null;
  return pick.track.spent || pick.track.remaining < RATION_SHOW_BELOW ? pick : null;
}
