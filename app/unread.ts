// The one definition of an unread chat, for the sidebar's dot and the chat map's "result ready" ring. Only
// a chat that was opened has a read marker, so the backlog does not all light up.
export function isUnread(id: string, mtime: number, lastRead: Record<string, number>, activeId: string | null): boolean {
  const read = lastRead[id];
  return id !== activeId && read != null && mtime > read;
}
