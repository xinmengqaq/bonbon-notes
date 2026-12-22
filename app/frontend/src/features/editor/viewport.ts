import type { Chapter, ChapterSource } from "../../shared/chapters.ts";
import { chapterScroll, markChapter } from "../../ui-kit/index.ts";

interface Heading extends Chapter {
  node: HTMLElement;
  top: number;
}

interface Bookmark {
  top: number;
  anchor?: string;
  offset: number;
}

function anchor(heading: Chapter) {
  return `${heading.level}:${heading.title}`;
}

function atLine(headings: Heading[], line: number) {
  let start = 0;
  let end = headings.length;
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (headings[mid]!.top <= line) start = mid + 1;
    else end = mid;
  }
  return headings[start - 1];
}

/** 每个工作区一个视口；只有当前页持有 DOM，关页即释放阅读位置。 */
export function createViewport() {
  const listeners = new Set<() => void>();
  const positions = new Map<string, Bookmark>();
  let state: ReturnType<ChapterSource["get"]> = { note: "", chapters: [], current: null };
  let navigate: ((id: number) => void) | undefined;
  let serial = 0;

  function publish(next: typeof state) {
    state = next;
    listeners.forEach((listener) => listener());
  }

  function attach(view: HTMLElement, note: string) {
    const paper = view.querySelector<HTMLElement>(".paper")!;
    const root = paper.querySelector<HTMLElement>(".paper__block-editor")!;
    const ids = new WeakMap<HTMLElement, number>();
    let headings: Heading[] = [];
    const pending = positions.get(note) ?? { top: 0, offset: 0 };
    let destination: Heading | undefined;
    let highlight: Animation | undefined;
    let arrived = false;
    let composing = false;
    let measured = false;
    let frame = 0;

    function current() {
      if (destination) return destination;
      if (view.scrollTop > 0 && view.scrollTop + view.clientHeight >= view.scrollHeight - 1) {
        return headings.at(-1);
      }
      return atLine(headings, view.scrollTop + Math.min(view.clientHeight * .15, 100));
    }

    function follow() {
      if (!measured) return;
      if (arrived && destination && Math.abs(view.scrollTop - targetTop(destination)) > 1) {
        destination = undefined;
        highlight?.cancel();
      }
      const active = current()?.id ?? null;
      if (state.current !== active) publish({ ...state, current: active });
    }

    function targetTop(item: Heading) {
      return Math.max(0, Math.min(view.scrollHeight - view.clientHeight, item.top - 40));
    }

    function arrive() {
      if (!destination || Math.abs(view.scrollTop - targetTop(destination)) > 1) return;
      highlight?.cancel();
      arrived = true;
      highlight = markChapter(destination.node);
    }

    function cancelJump() {
      if (!destination) return;
      destination = undefined;
      highlight?.cancel();
      view.scrollTo({ top: view.scrollTop, behavior: "instant" });
      follow();
    }

    // shortcut: 0.2.4 的 getDocumentSnapshot 只有纯文本块树，没有 DOM 节点和坐标；正式接口可用后替换此处，不解析 Markdown。
    function measure() {
      cancelAnimationFrame(frame);
      frame = 0;
      if (composing) return;
      const origin = view.getBoundingClientRect().top - view.scrollTop;
      const next: Heading[] = [];
      for (const node of root.querySelectorAll<HTMLElement>("h1,h2,h3,h4")) {
        const title = node.textContent?.trim();
        if (!title || node.getClientRects().length === 0) continue;
        const id = ids.get(node) ?? ++serial;
        ids.set(node, id);
        next.push({ id, node, title, level: Number(node.tagName[1]), top: node.getBoundingClientRect().top - origin });
      }
      const changed = !measured || next.length !== headings.length || next.some((item, i) => {
        const old = headings[i];
        return old?.id !== item.id || old.title !== item.title || old.level !== item.level;
      });
      headings = next;
      if (!measured) {
        const matches = headings.filter((item) => anchor(item) === pending.anchor);
        const top = matches.length === 1 ? matches[0]!.top + pending.offset : pending.top;
        view.scrollTo({ top, behavior: "instant" });
        measured = true;
      }
      if (destination) {
        const previous = destination;
        destination = headings.find((item) => item.node === previous.node);
        if (!destination) {
          view.scrollTo({ top: view.scrollTop, behavior: "instant" });
          highlight?.cancel();
        } else if (previous.top !== destination.top && !arrived) {
          view.scrollTo({ top: targetTop(destination), behavior: "instant" });
          arrive();
        }
      }
      if (changed) {
        publish({ note, chapters: next.map(({ id, title, level }) => ({ id, title, level })), current: current()?.id ?? null });
      } else follow();
    }

    function schedule() {
      if (!frame && !composing) frame = requestAnimationFrame(measure);
    }

    navigate = (id) => {
      cancelJump();
      if (composing) return;
      measure();
      const item = headings.find((entry) => entry.id === id);
      if (!item || !root.contains(item.node)) return;
      destination = item;
      arrived = false;
      highlight = undefined;
      const top = targetTop(item);
      follow();
      view.scrollTo({ top, behavior: chapterScroll(top - view.scrollTop, view.clientHeight) });
      arrive();
    };

    const controller = new AbortController();
    const { signal } = controller;
    view.addEventListener("scroll", follow, { signal });
    view.addEventListener("scrollend", () => { if (!arrived) arrive(); }, { signal });
    for (const type of ["wheel", "pointerdown", "touchstart", "keydown", "beforeinput"]) {
      view.addEventListener(type, cancelJump, { signal, passive: true, capture: true });
    }
    view.addEventListener("compositionstart", () => { composing = true; }, { signal });
    view.addEventListener("compositionend", () => { composing = false; schedule(); }, { signal });
    document.fonts.addEventListener("loadingdone", schedule, { signal });
    const size = new ResizeObserver(schedule);
    size.observe(view);
    size.observe(paper);
    const changes = new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        if (record.type === "attributes" || target?.closest("h1,h2,h3,h4")) {
          schedule();
          return;
        }
        if (record.type === "childList" && [...record.addedNodes, ...record.removedNodes].some(
          (node) => node instanceof Element && (node.matches("h1,h2,h3,h4") || node.querySelector("h1,h2,h3,h4")),
        )) {
          schedule();
          return;
        }
      }
    });
    changes.observe(root, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["open", "aria-expanded", "contenteditable"] });
    changes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-code-block", "data-body-font", "data-code-font"] });
    schedule();
    return () => {
      controller.abort();
      size.disconnect();
      changes.disconnect();
      cancelAnimationFrame(frame);
      highlight?.cancel();
      if (measured) {
        const top = view.scrollTop;
        const item = atLine(headings, top + 40);
        positions.set(note, { top, anchor: item && anchor(item), offset: item ? top - item.top : 0 });
        view.scrollTo({ top, behavior: "instant" });
      }
      navigate = undefined;
      publish({ note: "", chapters: [], current: null });
    };
  }

  return {
    attach,
    retain(open: Set<string>) {
      for (const note of positions.keys()) if (!open.has(note)) positions.delete(note);
    },
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    jump(id: number) { navigate?.(id); },
  };
}
