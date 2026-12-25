import assert from "node:assert/strict";
import { test } from "node:test";
import { leaveEditor } from "./focus.ts";

class FakeFocusEvent extends Event {
  readonly relatedTarget: EventTarget | null;

  constructor(type: string, init: { bubbles?: boolean; relatedTarget?: EventTarget | null } = {}) {
    super(type, { bubbles: init.bubbles ?? false });
    this.relatedTarget = init.relatedTarget ?? null;
  }
}

interface FakeDomOptions {
  /** 原生 blur 是否像前台窗口那样同步派发 focusout。 */
  nativeFocusOut: boolean;
  /** 活动元素是否位于正文编辑器内。 */
  inEditor?: boolean;
}

function installFakeDom(t: { after(fn: () => void): void }, options: FakeDomOptions) {
  const state: { active: FakeElement | null } = { active: null };
  const events: Event[] = [];
  let blurCalls = 0;

  class FakeElement extends EventTarget {
    focused = true;

    constructor() {
      super();
      this.addEventListener("focusout", (event) => {
        events.push(event);
      });
    }

    closest(selector: string): FakeElement | null {
      return (options.inEditor ?? true) && selector === ".block-editor" ? this : null;
    }

    blur(): void {
      if (!this.focused) {
        return;
      }
      blurCalls += 1;
      this.focused = false;
      state.active = null;
      if (options.nativeFocusOut) {
        this.dispatchEvent(new FakeFocusEvent("focusout", { bubbles: true }));
      }
    }
  }

  const element = new FakeElement();
  state.active = element;
  const fakeDocument = {
    get activeElement() {
      return state.active;
    },
  };

  const names = ["document", "HTMLElement", "FocusEvent"] as const;
  const originals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true });
  Object.defineProperty(globalThis, "HTMLElement", { value: FakeElement, configurable: true });
  Object.defineProperty(globalThis, "FocusEvent", { value: FakeFocusEvent, configurable: true });
  t.after(() => {
    names.forEach((name, index) => {
      const original = originals[index];
      if (original === undefined) {
        Reflect.deleteProperty(globalThis, name);
      } else {
        Object.defineProperty(globalThis, name, original);
      }
    });
  });

  return {
    element,
    state,
    events,
    blurCalls: () => blurCalls,
  };
}

test("原生 focusout 已派发时只失焦一次，不再补发合成事件", (t) => {
  const h = installFakeDom(t, { nativeFocusOut: true });

  leaveEditor();

  assert.equal(h.blurCalls(), 1);
  assert.equal(h.element.focused, false);
  assert.equal(h.state.active, null);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0]?.type, "focusout");
});

test("窗口不在前台时 blur 不派发 focusout，leaveEditor 补发合成 focusout", (t) => {
  const h = installFakeDom(t, { nativeFocusOut: false });

  leaveEditor();

  assert.equal(h.blurCalls(), 1);
  assert.equal(h.element.focused, false);
  assert.equal(h.state.active, null);
  assert.equal(h.events.length, 1);
  const event = h.events[0] as FakeFocusEvent | undefined;
  assert.equal(event?.type, "focusout");
  assert.equal(event?.bubbles, true);
  assert.equal(event?.relatedTarget, null);
});

test("焦点不在正文编辑器内时既不 blur 也不补发事件", (t) => {
  const h = installFakeDom(t, { nativeFocusOut: false, inEditor: false });

  leaveEditor();

  assert.equal(h.blurCalls(), 0);
  assert.equal(h.element.focused, true);
  assert.notEqual(h.state.active, null);
  assert.equal(h.events.length, 0);
});
