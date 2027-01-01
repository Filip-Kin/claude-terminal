// The chip of a chat link (chat-links.ts): as a React element, and painted into a message's HTML.
import React, { useEffect, useLayoutEffect, useSyncExternalStore, type RefObject } from "react";
import { chatByName, chatsVersion, chipLook, findChat, watchChats } from "./chat-links";

const mask = (svg: string): string => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;

function paint(root: Element): void {
  for (const a of root.querySelectorAll<HTMLAnchorElement>("a[data-chat-link]")) {
    const id = a.dataset.chatLink!, { title, status, icon } = chipLook(id);
    const [mark, label, dot] = [a.children[0] as HTMLElement, a.children[2] as HTMLElement, a.children[1] as HTMLElement];
    if (title === undefined) { void findChat(id); continue; }
    if (label.textContent !== title) label.textContent = title;
    mark.className = "model-icon" + (icon ? "" : " none");
    mark.style.maskImage = mark.style.webkitMaskImage = icon ? mask(icon) : "";
    dot.className = "conv-status" + (status ? " " + status : "");
  }
}

// Fills the chips in `ref`'s HTML, and again whenever a chat's title or status changes.
export function useChatChips(ref: RefObject<HTMLElement | null>, inner: { __html: string }): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !inner.__html.includes("data-chat-link")) return;
    paint(el);
    return watchChats(() => paint(el));
  }, [inner]);
}

export function ChatChip({ id, fallback }: { id: string; fallback: string }) {
  useSyncExternalStore(watchChats, chatsVersion, chatsVersion);
  const { title, status, icon } = chipLook(id);
  useEffect(() => { if (title === undefined) void findChat(id); }, [id, title]);
  const url = icon ? mask(icon) : undefined;
  return (
    <a className="chat-chip" data-chat-link={id} href={`/app?c=${id}`}>
      <i className={"model-icon" + (url ? "" : " none")} aria-hidden="true" style={url ? { maskImage: url, WebkitMaskImage: url } : undefined} />
      <i className={"conv-status" + (status ? " " + status : "")} aria-hidden="true" />
      <span className="chat-chip-t">{title ?? fallback}</span>
    </a>
  );
}

// A chat another line names by its name or id: the chip where that is one chat, else the words as they are.
export function ChatName({ name, id, own }: { name: string; id?: string | null; own?: string | null }) {
  useSyncExternalStore(watchChats, chatsVersion, chatsVersion);
  const chat = id ?? chatByName(name);
  return chat && chat !== own ? <ChatChip id={chat} fallback={name} /> : <>{name}</>;
}
