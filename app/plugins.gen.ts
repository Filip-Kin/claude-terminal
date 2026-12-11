// The plug-in list. Empty in the repo (tests and type checks use this); app/build.ts swaps in the real
// list, one lazy import per plug-in app.tsx, inside the bundle only.
import type { AppPlugin } from "./plugin-api";
export const PLUGIN_APPS: Record<string, () => Promise<{ default: AppPlugin }>> = {};
