// What of the map is alive. A closed chat is on it only while it is looked at or holds something unread, a
// branch only while it is active; the rest is found with the launcher (launcher.tsx). Applied where the data
// enters the page, before layout: what is hidden costs no layout, no element and no drawing, and its stored
// place is not touched (map-places.ts keeps it).
import { subFocus } from "./map-focus";
import type { MapData, MapItem, MapLink, MapObject } from "./map-model";

export const ACTIVE_MS = 6 * 3_600_000;  // a branch nobody works in stays this long after its last change
export const BRANCH_CAP = 6;             // at most so many of those per project, and of the worked-in ones before they stack
export const AGENT_STAY_MS = 10 * 60_000; // a finished subagent of a live chat, so that its result is seen coming in
export type Held = {
  chats: ReadonlySet<string>;               // picked, open or being gone to: chat ids, a subagent's object id or panel id (map-focus.ts)
  revealed: ReadonlyMap<string, MapObject>; // brought back with the launcher, by object id
  asks: ReadonlySet<string>;                // chats with a result or a notice nobody has read
  stay: ReadonlySet<string>;                // object ids that are not taken away now: a finger is down, or one is written in
};
export const NOTHING: Held = { chats: new Set(), revealed: new Map(), asks: new Set(), stay: new Set() };

// #region rules
// The notes' stack is sent as a branch stack (map-tap.ts holdsKind): it is no branch stack here.
export const isBranchStack = (o: Pick<MapObject, "id" | "kind">): boolean => o.kind === "branch-stack" && !o.id.startsWith("notes:");
export const isLive = (o: Pick<MapObject, "kind" | "status">): boolean => o.kind === "chat" && o.status !== "off";
// A chat that has ended. The server sends some of them as "chat" still (they wrote to one, or began one).
export const isClosed = (o: Pick<MapObject, "kind" | "status" | "inner">): boolean => o.kind === "past-chat" || (o.kind === "chat" && !o.inner && o.status === "off");
// #endregion

// One object for one source and one set of members, so that a poll that changes nothing renders nothing.
const made = new WeakMap<object, { sig: string; out: MapObject }>();
function remade(from: object, sig: string, make: () => MapObject): MapObject {
  const had = made.get(from);
  if (had?.sig === sig) return had.out;
  const out = make();
  made.set(from, { sig, out });
  return out;
}

// A branch that may be shown: an object of its own, or a row of the server's stack.
type Branch = { id: string; hub: string; at: number; object?: MapObject; item?: MapItem };
const newest = (a: Branch, b: Branch): number => b.at - a.at || (a.id < b.id ? -1 : 1);
const asItem = (b: Branch): MapItem => b.item ?? { id: b.id, label: b.object!.label, sub: b.object!.sub, at: b.object!.at };

export function archive(data: MapData, held: Held = NOTHING): MapData {
  const live = data.objects.filter(isLive), liveIds = new Set(live.map((o) => o.id));
  // how many live chats each thing is wired to; a project holding its members is no wire
  const worked = new Map<string, number>();
  for (const l of data.links) {
    if (l.kind === "member") continue;
    for (const [from, to] of [[l.from, l.to], [l.to, l.from]]) if (liveIds.has(from)) worked.set(to, (worked.get(to) ?? 0) + 1);
  }
  const ended = new Map<string, number>(); // when each subagent reported back
  for (const e of data.events) if (e.from.startsWith("sub:")) ended.set(e.from, Math.max(e.ts, ended.get(e.from) ?? 0));
  const there = new Set(data.objects.map((o) => o.id));
  const kept = (id: string) => held.revealed.has(id) || held.stay.has(id);

  // #region branches
  const branches: Branch[] = [], stacks = new Map<string, MapObject>();
  for (const o of data.objects) {
    if (!o.group) continue;
    if (o.kind === "branch") branches.push({ id: o.id, hub: o.group, at: o.at ?? 0, object: o });
    else if (isBranchStack(o)) {
      stacks.set(o.group, o);
      for (const item of o.items ?? []) if (!there.has(item.id)) branches.push({ id: item.id, hub: o.group, at: item.at ?? 0, item });
    }
  }
  const own = new Set<string>(), folded = new Map<string, Branch[]>(), into = new Map<string, string>(); // into: folded branch -> its stack
  for (const hub of new Set(branches.map((b) => b.hub))) {
    const all = branches.filter((b) => b.hub === hub).sort(newest);
    // worked in by a live chat: the ones most chats are in stand on their own, the rest stack up
    const busy = all.filter((b) => worked.has(b.id)).sort((a, b) => worked.get(b.id)! - worked.get(a.id)! || newest(a, b));
    const over = busy.length > BRANCH_CAP + 1 ? busy.slice(BRANCH_CAP).filter((b) => !kept(b.id)) : [];
    const rest = all.filter((b) => !worked.has(b.id) && b.object?.sub !== "Default" && data.now - b.at <= ACTIVE_MS).slice(0, BRANCH_CAP);
    for (const b of [...busy.filter((b) => !over.includes(b)), ...rest]) own.add(b.id);
    for (const b of all) if (kept(b.id)) own.add(b.id);
    if (over.length > 1) folded.set(hub, over); else for (const b of over) own.add(b.id);
  }
  // #endregion

  const objects: MapObject[] = [], gone = new Set<string>(), added: MapLink[] = [];
  const add = (o: MapObject) => { objects.push(o); added.push({ from: o.group!, to: o.id, kind: "member" }); };
  for (const o of data.objects) {
    if (o.kind === "past-stack") gone.add(o.id);
    else if (isClosed(o)) {
      const chat = o.open?.chat ?? o.id;
      if (kept(o.id) || held.chats.has(chat) || held.asks.has(chat)) objects.push(o); else gone.add(o.id);
    } else if (o.inner && o.status === "off") {
      const lately = liveIds.has(o.open?.chat ?? "") && data.now - Math.max(o.at ?? 0, ended.get(o.id) ?? 0) <= AGENT_STAY_MS;
      const open = held.chats.has(o.id) || held.chats.has(subFocus(o.open?.chat ?? "", o.open?.spawned ?? "")); // picked, or the panel is on it
      if (lately || open || kept(o.id)) objects.push(o); else gone.add(o.id);
    } else if (o.kind === "branch" && o.group) {
      if (own.has(o.id)) objects.push(o); else gone.add(o.id);
    } else if (isBranchStack(o)) gone.add(o.id); // made anew below, from what qualifies
    else objects.push(o);
  }
  // rows of a server stack that stand on their own
  for (const b of branches) if (b.item && own.has(b.id)) {
    const m = b.item;
    add(remade(m, b.hub, () => ({ id: m.id, kind: "branch", label: m.label, sub: m.sub, group: b.hub, at: m.at, weight: 0.1 })));
  }
  for (const [hub, over] of folded) {
    const had = stacks.get(hub), id = had?.id ?? `branches:${hub.slice(hub.indexOf(":") + 1)}`;
    const items = over.map(asItem);
    gone.delete(id);
    add(remade(had ?? over[0].object ?? over[0].item!, items.map((m) => m.id).join(), () => ({ id, kind: "branch-stack", label: "Branches", group: hub, sub: String(items.length), items, weight: 0.1 })));
    for (const b of over) into.set(b.id, id);
  }
  // brought back and not in the server's answer as it is: an object of its own, in its project
  const here = new Set(objects.map((o) => o.id));
  for (const [id, o] of held.revealed) if (!here.has(id) && !there.has(id) && o.group && here.has(o.group)) add(o);
  // a wire to a folded branch goes to its stack; none ends at what is hidden
  const moved = <T extends { from: string; to: string }>(list: readonly T[]): T[] =>
    list.flatMap((x) => {
      const from = into.get(x.from) ?? x.from, to = into.get(x.to) ?? x.to;
      return gone.has(from) || gone.has(to) ? [] : [from === x.from && to === x.to ? x : { ...x, from, to }];
    });
  const links = new Map(moved(data.links.filter((l) => l.kind !== "member" || !into.has(l.to))).map((l) => [`${l.from} ${l.to} ${l.kind}`, l]));
  for (const l of added) links.set(`${l.from} ${l.to} ${l.kind}`, l);
  return { ...data, objects, links: [...links.values()], events: moved(data.events) };
}

// #region finished subagents
// The server keeps a finished one for ten minutes (map-inner.ts LINGER_MS), as long as AGENT_STAY_MS, and
// only while its chat is open: what the page saw of one is kept, for the map and for the launcher to find it.
export type Agents = Map<string, MapObject>;
export function withAgents(data: MapData, seen: Agents): MapData {
  const here = new Set(data.objects.map((o) => o.id)), hubs = new Set(data.objects.filter((o) => !o.group).map((o) => o.id));
  for (const o of data.objects) if (o.inner) {
    // one that leaves while still at work ended after what was last said of it
    seen.set(o.id, o.status === "off" ? o : { ...o, status: "off", dim: true, at: data.now });
  }
  const back = [...seen.values()].filter((o) => !here.has(o.id) && hubs.has(o.group ?? ""));
  if (!back.length) return data;
  const links = back.flatMap((o): MapLink[] => [{ from: o.group!, to: o.id, kind: "member" }, ...(here.has(o.open!.chat) ? [{ from: o.open!.chat, to: o.id, kind: "parent" }] : [])]);
  return { ...data, objects: [...data.objects, ...back], links: [...data.links, ...links] };
}
// #endregion

// #region overlaps
// What comes back from the archive has its old place, where something else may stand by now: it is drawn at
// the nearest free one instead. Only drawn: the place that is kept and sent stays the old one.
export type Box = { w: number; h: number; circle?: boolean; pad?: number }; // pad: room its name takes on each side
type Spot = { x: number; y: number; w: number; h: number; round: boolean }; // x, y: the centre
const meets = (a: Spot, b: Spot): boolean => {
  const dx = Math.abs(a.x - b.x), dy = Math.abs(a.y - b.y);
  if (a.round && b.round) return Math.hypot(dx, dy) < (a.w + b.w) / 2;
  if (a.round || b.round) { const c = a.round ? a : b, r = a.round ? b : a; return Math.hypot(Math.max(0, dx - r.w / 2), Math.max(0, dy - r.h / 2)) < c.w / 2; }
  return dx < (a.w + b.w) / 2 && dy < (a.h + b.h) / 2;
};
const STEP = 16, ARC = 28, RINGS = 200;
// `at`: top left corners, as the layout gives them; `boxes`: the room each object takes; `groups`: its project.
export function nudge(at: ReadonlyMap<string, { x: number; y: number }>, came: ReadonlySet<string>, boxes: ReadonlyMap<string, Box>, groups: ReadonlyMap<string, string>): { at: Map<string, { x: number; y: number }>; nudged: string[] } {
  const out = new Map(at), nudged: string[] = [];
  const spot = (id: string, p: { x: number; y: number }): Spot => { const b = boxes.get(id)!; return { x: p.x + b.w / 2, y: p.y + b.h / 2, w: b.w + 2 * (b.pad ?? 0), h: b.h, round: !!b.circle }; };
  const waiting = new Set([...came].filter((id) => out.has(id) && boxes.has(id)));
  for (const id of [...waiting].sort()) {
    waiting.delete(id); // those still to be placed are in nobody's way
    const others = [...boxes.keys()].filter((o) => o !== id && !waiting.has(o) && out.has(o) && groups.get(o) === groups.get(id)).map((o) => spot(o, out.get(o)!));
    const own = spot(id, out.get(id)!), free = (s: Spot) => !others.some((o) => meets(s, o));
    if (free(own)) continue;
    search: for (let ring = 1; ring <= RINGS; ring++) {
      const d = ring * STEP, n = Math.ceil((2 * Math.PI * d) / ARC);
      for (let i = 0; i < n; i++) {
        const t = (2 * Math.PI * i) / n, s = { ...own, x: own.x + Math.cos(t) * d, y: own.y + Math.sin(t) * d };
        if (!free(s)) continue;
        out.set(id, { x: s.x - boxes.get(id)!.w / 2, y: s.y - s.h / 2 });
        nudged.push(id);
        break search;
      }
    }
  }
  return { at: out, nudged };
}
// #endregion
