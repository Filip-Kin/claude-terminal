// What the app shows when it opens: the map, unless the address names a chat (a deep link, a notification, a
// reload with a chat open). `?map=1` is the map whatever else is there. Offline the map has nothing to load,
// so the chat view, which works from what is cached.
export function opensChat(search: string, online: boolean): boolean {
  const q = new URLSearchParams(search);
  return q.get("map") !== "1" && (q.has("c") || !online);
}
