// What of the map is alive. Past chats are never on it, a branch only while it is active; the rest is found with
// the launcher (launcher.tsx). Applied where the data enters the page, before layout: what is hidden costs no
// layout, no element and no drawing, and its stored place is not touched (map-places.ts keeps it).
import type { MapData, MapItem, MapLink, MapObject } from "./map-model";

export const ACTIVE_MS = 48 * 3_600_000;
export type Held = {
  chats: ReadonlySet<string>;                    // picked, open or being gone to
  revealed: ReadonlyMap<string, MapObject>;      // brought back with the launcher, by object id
  lists: ReadonlyMap<string, readonly MapItem[]>; // whole lists of branch stacks, where the poll's few are not enough
};
export const NOTHING: Held = { chats: new Set(), revealed: new Map(), lists: new Map() };

// #region rules
// The notes' stack is sent as a branch stack (map-tap.ts holdsKind): it is no branch stack here.
export const isBranchStack = (o: Pick<MapObject, "id" | "kind">): boolean => o.kind === "branch-stack" && !o.id.startsWith("notes:");
export const isLive = (o: Pick<MapObject, "kind" | "status">): boolean => o.kind === "chat" && o.status !== "off";
export const fresh = (at: number | undefined, now: number): boolean => at !== undefined && now - at <= ACTIVE_MS;
// A stack whose listed members are all active may hold more active ones than the poll carries: its whole list is asked for.
export function wantsList(o: MapObject, now: number): boolean {
  const listed = o.items ?? [];
  return isBranchStack(o) && listed.length > 0 && listed.length < (parseInt(o.sub ?? "", 10) || 0) && listed.every((m) => fresh(m.at, now));
}
// #endregion

// One object for one stack and one set of members, so that a poll that changes nothing renders nothing.
const made = new WeakMap<object, { sig: string; out: MapObject }>();
function remade(from: object, sig: string, make: () => MapObject): MapObject {
  const had = made.get(from);
  if (had?.sig === sig) return had.out;
  const out = make();
  made.set(from, { sig, out });
  return out;
}

export function archive(data: MapData, held: Held = NOTHING): MapData {
  const live = data.objects.filter(isLive), liveIds = new Set(live.map((o) => o.id)), liveHubs = new Set(live.map((o) => o.group));
  // what a live chat is wired to; a project holding its members is no wire
  const wired = new Set<string>();
  for (const l of data.links) if (l.kind !== "member") { if (liveIds.has(l.from)) wired.add(l.to); if (liveIds.has(l.to)) wired.add(l.from); }
  const there = new Set(data.objects.map((o) => o.id));
  const objects: MapObject[] = [], gone = new Set<string>(), added: MapLink[] = [];
  for (const o of data.objects) {
    const back = held.revealed.has(o.id);
    if (o.kind === "past-stack") gone.add(o.id);
    else if (o.kind === "past-chat") {
      if (back || wired.has(o.id) || held.chats.has(o.open?.chat ?? o.id)) objects.push(o); else gone.add(o.id);
    } else if (o.kind === "branch") {
      if (back || wired.has(o.id) || fresh(o.at, data.now) || (o.sub === "Default" && liveHubs.has(o.group))) objects.push(o); else gone.add(o.id);
    } else if (isBranchStack(o)) {
      const list = held.lists.get(o.id) ?? o.items ?? [];
      const members = list.filter((m) => fresh(m.at, data.now) && !there.has(m.id) && !held.revealed.has(m.id));
      if (members.length > 1) objects.push(remade(o, members.map((m) => m.id).join(), () => ({ ...o, sub: String(members.length), items: members, detail: undefined })));
      else {
        gone.add(o.id);
        const m = members[0];
        if (!m) continue;
        objects.push(remade(o, "one " + m.id + m.at, () => ({ id: m.id, kind: "branch", label: m.label, sub: m.sub, group: o.group, at: m.at, weight: 0.1 })));
        if (o.group) added.push({ from: o.group, to: m.id, kind: "member" });
      }
    } else objects.push(o);
  }
  // brought back from out of a stack: an object of its own, in its project
  for (const [id, o] of held.revealed) {
    if (there.has(id) || !o.group || !there.has(o.group)) continue;
    objects.push(o);
    added.push({ from: o.group, to: id, kind: "member" });
  }
  const both = (x: { from: string; to: string }) => !gone.has(x.from) && !gone.has(x.to);
  return { ...data, objects, links: [...data.links.filter(both), ...added], events: data.events.filter(both) };
}
