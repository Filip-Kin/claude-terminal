// app/trail.ts — "follow the newest text" for a scrolling pane (the thread, the live thinking box).
// Following stops on the first upward input and resumes only when the reader goes back to the bottom.
// Intent is taken from the input events themselves: new text can pin the pane to the bottom before the
// scroll event of the reader's own movement arrives.
import { useState, type PointerEvent, type TouchEvent, type WheelEvent } from "react";

const NEAR = 32; // px from the bottom that counts as "back down" while scrolling downwards

export const fromBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;

// A scrollable box inside the pane (tool output, thinking box) that takes this movement itself.
function innerTakes(target: EventTarget, pane: HTMLElement, up: boolean): boolean {
  for (let n = target instanceof Element ? target : null; n && n !== pane; n = n.parentElement) {
    if (n.scrollHeight <= n.clientHeight + 1) continue;
    const s = getComputedStyle(n);
    if (s.overflowY !== "auto" && s.overflowY !== "scroll") continue;
    if (s.overscrollBehaviorY !== "auto" || (up ? n.scrollTop > 0 : fromBottom(n as HTMLElement) > 1)) return true;
  }
  return false;
}

function createTrail() {
  let stick = true;
  let held = false;  // the last input went up: no scroll event may resume following
  let top = 0;       // scrollTop and scrollHeight as last seen, to tell which way the pane moved
  let height = 0;
  let count = -1;
  // Where the bottom was at the last downward input. Text keeps arriving while the scroll is under way
  // (WebKit and touch momentum animate it, clamped to that bottom), so arriving there is arriving at the bottom.
  let goal = Infinity;
  let touching = false; // a finger is down: the view is the reader's

  const stop = () => { stick = false; held = true; goal = Infinity; };
  const up = (el: HTMLElement) => { if (el.scrollHeight - el.clientHeight > 1) stop(); };
  const down = (el: HTMLElement) => { held = false; goal = el.scrollHeight - el.clientHeight; if (fromBottom(el) <= 2) stick = true; };
  const pinNow = (el: HTMLElement) => { el.scrollTop = el.scrollHeight; top = el.scrollTop; height = el.scrollHeight; };

  return {
    get following() { return stick; },
    stop,
    up,
    down,
    resume() { stick = true; held = false; top = 0; },
    // New content: go to the bottom, if following. `items` is the number of blocks: while it is unchanged,
    // a position above where the last pin left it can only be the reader, whose scroll event is still due.
    pin(el: HTMLElement, items: number) {
      if (touching) return;
      if (stick && items === count && el.scrollTop < top - 1 && el.scrollTop < height - el.clientHeight - 1 && fromBottom(el) > 1) stop();
      count = items;
      if (!stick) return;
      pinNow(el);
    },
    scrolled(el: HTMLElement) {
      const now = el.scrollTop, gap = fromBottom(el);
      // Content that shrinks makes the browser clamp scrollTop: that move ends at the bottom (gap 0).
      if (now < top - 0.5 && gap > 1) { stick = false; goal = Infinity; }
      else if (now > top + 0.5 && (gap <= NEAR || now >= goal - NEAR) && !held) stick = true;
      top = now; height = el.scrollHeight;
    },
    handlers: {
      onWheel(e: WheelEvent<HTMLElement>) {
        if (e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX) || innerTakes(e.target, e.currentTarget, e.deltaY < 0)) return;
        (e.deltaY < 0 ? up : down)(e.currentTarget);
      },
      // While a finger is down nothing is pinned, so the drag shows up in scrolled(). The browser does not
      // promise a touchmove once it starts scrolling (and sends none inside its touch slop), so the direction
      // is read again at release. The end listeners sit on the touched node: streaming text can remove it,
      // and a detached node's events no longer reach the pane.
      onTouchStart(e: TouchEvent<HTMLElement>) {
        const t = e.touches[0], node = e.target, pane = e.currentTarget;
        if (!t || touching) return;
        touching = true; held = false; goal = Infinity; // a new gesture: its own movement decides
        const from = { x: t.clientX, y: t.clientY };
        const read = (at: { clientX: number; clientY: number } | undefined) => {
          if (!at) return;
          const dx = at.clientX - from.x, dy = at.clientY - from.y;
          if (Math.abs(dy) < 4 || Math.abs(dy) <= Math.abs(dx)) return; // a tap, or a sideways swipe
          if (!innerTakes(node, pane, dy > 0)) (dy > 0 ? up : down)(pane); // finger moving down reads back up
        };
        const move = (ev: Event) => read((ev as globalThis.TouchEvent).touches[0]);
        const end = (ev: Event) => {
          const te = ev as globalThis.TouchEvent;
          read(te.changedTouches[0]);
          if (te.touches.length) return;
          touching = false;
          node.removeEventListener("touchmove", move); node.removeEventListener("touchend", end); node.removeEventListener("touchcancel", end);
          if (stick) pinNow(pane);
        };
        node.addEventListener("touchmove", move, { passive: true });
        node.addEventListener("touchend", end);
        node.addEventListener("touchcancel", end);
      },
      // A press on the scrollbar. Dragging it back to the bottom resumes through scrolled().
      onPointerDown(e: PointerEvent<HTMLElement>) {
        const el = e.currentTarget;
        if (e.target === el && e.pointerType === "mouse" && e.nativeEvent.offsetX >= el.clientWidth) { up(el); held = false; }
      },
    },
  };
}

export function useTrail() {
  return useState(createTrail)[0];
}
