// The map's layers: which kinds each hides. Hubs of projects are in no layer: they are the map.
import type { MapData } from "./map-model";
import { kindOf } from "./map-kinds";

export const LAYERS = [{ id: "agents", label: "Agents" }, { id: "files", label: "Files" }, { id: "machines", label: "Machines" }] as const;
export type Layer = (typeof LAYERS)[number]["id"];

export function withoutLayers(data: MapData, hidden: ReadonlySet<string>): MapData {
  if (!hidden.size) return data;
  const objects = data.objects.filter((o) => { const layer = kindOf(o.kind).layer; return !layer || !hidden.has(layer); });
  const there = new Set(objects.map((o) => o.id)), both = (x: { from: string; to: string }) => there.has(x.from) && there.has(x.to);
  return { ...data, objects, links: data.links.filter(both), events: data.events.filter(both) };
}
const KEY = "ct-map-layers";
export function readHidden(): Set<string> {
  try { const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]"); return new Set(Array.isArray(v) ? v.map(String) : []); }
  catch (e) { console.error("[chatmap] layers not read:", e); return new Set(); }
}
export function saveHidden(hidden: ReadonlySet<string>): void {
  try { localStorage.setItem(KEY, JSON.stringify([...hidden])); }
  catch (e) { console.error("[chatmap] layers not saved:", e); }
}
