import assert from "node:assert/strict";
import { test } from "node:test";
import { createImageDraft } from "md-blockkit";
import type { ImageDraft } from "md-blockkit";
import { createCache } from "./api/cache.ts";
import type { NoteCache } from "./api/cache.ts";
import {
  IMAGE_SAVE_ERROR_PREFIX,
  refreshDisplayedMedia,
  startImageCleanup,
  uploadImageDraft,
} from "./app-images.ts";
import type { ImageUploadDeps } from "./app-images.ts";
import { createEditorStore } from "./features/editor/store.ts";
import { createImageStore } from "./features/image/store.ts";
import { bodyReferencesImage } from "./features/image/url.ts";
import type { Outcome } from "./shared/call.ts";
import type { Note, NoteTarget } from "./shared/types.ts";

function note(overrides: Partial<Note> & { id: string }): Note {
  return {
    title: overrides.id,
    path: `${overrides.id}.md`,
    tags: [],
    body: "",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
    ...overrides,
  };
}

function draft(): ImageDraft {
  return createImageDraft(new File(["image"], "a.png", { type: "image/png" }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface DepsOptions {
  upload?: ImageUploadDeps["image"]["upload"];
  blockedReason?: ImageUploadDeps["image"]["blockedReason"];
  isDisposed?: ImageUploadDeps["image"]["isDisposed"];
  bodyOf?: ImageUploadDeps["editor"]["bodyOf"];
  touch?: (target: NoteTarget) => void;
  confirmed?: NoteCache["confirmed"];
  resolveTarget?: ImageUploadDeps["resolveTarget"];
  isCurrentSession?: ImageUploadDeps["isCurrentSession"];
  showError?: ImageUploadDeps["showError"];
}

function makeDeps(options: DepsOptions = {}) {
  const touched: NoteTarget[] = [];
  const errors: string[] = [];
  const bodyRefs: { id: string; path: string }[] = [];
  const deps: ImageUploadDeps = {
    image: {
      upload: options.upload ?? (async () => "done"),
      blockedReason: options.blockedReason ?? (() => null),
      isDisposed: options.isDisposed ?? (() => false),
    },
    editor: {
      bodyOf:
        options.bodyOf ??
        ((ref) => {
          bodyRefs.push(ref);
          return "";
        }),
    },
    autosave: {
      touch:
        options.touch ??
        ((target) => {
          touched.push(target);
        }),
    },
    cache: {
      confirmed:
        options.confirmed ??
        ((ref) => note({ id: ref.id, path: ref.path, mtime: 222 })),
    },
    resolveTarget: options.resolveTarget ?? ((target) => target),
    isCurrentSession: options.isCurrentSession ?? (() => true),
    showError:
      options.showError ??
      ((message) => {
        errors.push(message);
      }),
  };
  return { deps, touched, errors, bodyRefs };
}

const TARGET: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };

test("上传被忽略、换会话或目标已删除时不 touch、不提示、不改编辑器草稿", async () => {
  const item = draft();

  const ignored = makeDeps({ upload: async () => "ignored" });
  assert.equal(await uploadImageDraft(TARGET, item, ignored.deps), "ignored");
  assert.deepEqual(ignored.touched, []);
  assert.deepEqual(ignored.errors, []);

  const gate = deferred<"done" | "failed" | "ignored">();
  let current = true;
  const switched = makeDeps({
    upload: () => gate.promise,
    isCurrentSession: () => current,
  });
  const pendingSwitch = uploadImageDraft(TARGET, item, switched.deps);
  current = false;
  gate.resolve("failed");
  assert.equal(await pendingSwitch, "ignored");
  assert.deepEqual(switched.touched, []);
  assert.deepEqual(switched.errors, []);

  const deleted = makeDeps({
    upload: async () => "failed",
    confirmed: () => undefined,
    blockedReason: () => "这张图片打不开，换一张试试",
  });
  assert.equal(await uploadImageDraft(TARGET, item, deleted.deps), "ignored");
  assert.deepEqual(deleted.touched, []);
  assert.deepEqual(deleted.errors, []);
});

test("仍有效的失败/完成才通知自动保存最新确认目标并显示阻塞原因", async () => {
  const item = draft();
  const failed = makeDeps({
    upload: async () => "failed",
    blockedReason: (body) => (body.includes("blob:") ? "这张图片打不开，换一张试试" : null),
    confirmed: (ref) =>
      ref.id === "n1" && ref.path === "改名.md"
        ? note({ id: "n1", path: "改名.md", mtime: 222 })
        : undefined,
    resolveTarget: (target) => ({ ...target, path: "改名.md" }),
    bodyOf: () => "![图](blob:preview)",
  });
  assert.equal(await uploadImageDraft(TARGET, item, failed.deps), "failed");
  assert.deepEqual(failed.touched, [{ id: "n1", path: "改名.md", baseMtime: 222 }]);
  assert.deepEqual(failed.errors, [`${IMAGE_SAVE_ERROR_PREFIX}这张图片打不开，换一张试试`]);

  const done = makeDeps({ upload: async () => "done", blockedReason: () => null });
  assert.equal(await uploadImageDraft(TARGET, item, done.deps), "done");
  assert.deepEqual(done.touched, [{ id: "n1", path: "一.md", baseMtime: 222 }]);
  assert.deepEqual(done.errors, []);
});

test("多草稿共享引用时保留，最后草稿引用消失由清理订阅只释放一次", async () => {
  const cache = createCache(
    async () => ({
      ok: true,
      data: {
        gen: 1,
        notes: [note({ id: "n1", path: "一.md" }), note({ id: "n2", path: "二.md" })],
      },
    }),
    () => 1,
  );
  await cache.load();
  const editor = createEditorStore(cache, bodyReferencesImage);
  const image = createImageStore({
    saveImage: async () => ({ ok: true, data: "media/2026/a.png" }),
    readBlob: async () => "QUJD",
    previewReferenced: (url) => editor.usesImage(url),
  });
  const stop = startImageCleanup(editor, image);
  const revoked: string[] = [];
  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  try {
    let notified = 0;
    image.subscribe(() => {
      notified += 1;
    });
    const item = draft();
    assert.equal(await image.upload(TARGET, item), "done");
    const body = `![图](${item.previewUrl})`;
    editor.setBody({ id: "n1", path: "一.md" }, body);
    editor.setBody({ id: "n2", path: "二.md" }, body);

    // md-blockkit 回调当前实例不再引用，但两个草稿都还引用：保留。
    image.markEditorReleased(item.previewUrl);
    assert.equal(image.drafts().has(item.previewUrl), true);
    editor.forget({ id: "n1", path: "一.md" });
    assert.equal(image.drafts().has(item.previewUrl), true);
    assert.deepEqual(revoked, []);

    // 最后一个草稿引用消失，清理订阅回收一次。
    editor.forget({ id: "n2", path: "二.md" });
    assert.equal(image.drafts().has(item.previewUrl), false);
    assert.deepEqual(revoked, [item.previewUrl]);
    const afterDrop = notified;
    assert.equal(afterDrop, 3);

    editor.forget({ id: "n2", path: "二.md" });
    image.cleanupReleased();
    image.markEditorReleased(item.previewUrl);
    image.release(item.previewUrl);
    image.dispose();
    assert.equal(notified, afterDrop);
    assert.deepEqual(revoked, [item.previewUrl]);
    stop();
  } finally {
    URL.revokeObjectURL = originalRevoke;
  }
});

test("草稿已不再引用但 md-blockkit 未回调时不得提前释放，回调后才回收", async () => {
  const cache = createCache(
    async () => ({ ok: true, data: { gen: 1, notes: [note({ id: "n1", path: "一.md" })] } }),
    () => 1,
  );
  await cache.load();
  const editor = createEditorStore(cache, bodyReferencesImage);
  const image = createImageStore({
    saveImage: async () => ({ ok: true, data: "media/2026/a.png" }),
    readBlob: async () => "QUJD",
    previewReferenced: (url) => editor.usesImage(url),
  });
  const stop = startImageCleanup(editor, image);
  const item = draft();
  await image.upload(TARGET, item);
  editor.setBody({ id: "n1", path: "一.md" }, `![图](${item.previewUrl})`);

  // 草稿忘掉、清理订阅已跑，但当前编辑器实例可能仍有撤销/重做历史引用。
  editor.forget({ id: "n1", path: "一.md" });
  assert.equal(image.drafts().has(item.previewUrl), true);

  image.markEditorReleased(item.previewUrl);
  assert.equal(image.drafts().has(item.previewUrl), false);
  stop();
});

test("上传中释放并删除目标后迟到回包不重激活草稿、不 touch 自动保存、不提示", async () => {
  const cache = createCache(
    async () => ({
      ok: true,
      data: { gen: 1, notes: [note({ id: "n1", path: "一.md", body: "旧正文" })] },
    }),
    () => 1,
  );
  await cache.load();
  const editor = createEditorStore(cache, bodyReferencesImage);
  const gate = deferred<Outcome<string>>();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const image = createImageStore({
    saveImage: () => {
      started();
      return gate.promise;
    },
    readBlob: async () => "QUJD",
    targetValid: (target) => cache.confirmed({ id: target.id, path: target.path }) !== undefined,
    resolveTarget: (target) => target,
    previewReferenced: (url) => editor.usesImage(url),
  });
  const stop = startImageCleanup(editor, image);
  const touched: NoteTarget[] = [];
  const errors: string[] = [];
  const item = draft();
  const ref = { id: "n1", path: "一.md" };
  editor.setBody(ref, `![图](${item.previewUrl})`);
  const pending = uploadImageDraft(TARGET, item, {
    image,
    editor,
    autosave: {
      touch: (target) => {
        touched.push(target);
      },
    },
    cache,
    resolveTarget: (target) => target,
    isCurrentSession: () => true,
    showError: (message) => {
      errors.push(message);
    },
  });
  await waiting;

  // 删除/外部移除清理：忘掉草稿、取消目标任务、移除确认副本，再收到编辑器释放回调。
  editor.forget(ref);
  image.cancelTarget(ref);
  cache.remove("一.md", "n1");
  image.markEditorReleased(item.previewUrl);
  gate.resolve({ ok: true, data: "media/2026/a.png" });

  assert.equal(await pending, "ignored");
  assert.deepEqual(touched, []);
  assert.deepEqual(errors, []);
  assert.equal(editor.hasDraft(ref), false);
  assert.equal(editor.bodyOf(ref).includes(item.previewUrl), false);
  assert.equal(image.drafts().size, 0);
  assert.equal(image.toDisk(`![图](${item.previewUrl})`), null);
  stop();
  image.dispose();
});

test("切回草稿页后旧释放回调失效：移除图片仍需等新的 md-blockkit 回调才回收", async () => {
  const cache = createCache(
    async () => ({
      ok: true,
      data: {
        gen: 1,
        notes: [note({ id: "n1", path: "一.md" }), note({ id: "n2", path: "二.md" })],
      },
    }),
    () => 1,
  );
  await cache.load();
  const editor = createEditorStore(cache, bodyReferencesImage);
  const image = createImageStore({
    saveImage: async () => ({ ok: true, data: "media/2026/a.png" }),
    readBlob: async () => "QUJD",
    previewReferenced: (url) => editor.usesImage(url),
  });
  const item = draft();
  const preview = item.previewUrl;
  await image.upload(TARGET, item);
  editor.setBody({ id: "n1", path: "一.md" }, `![图](${preview})`);

  // 页签 B：当前实例没有显示 P，md-blockkit 回调释放；但 A 的草稿仍引用，保留。
  let stop = startImageCleanup(editor, image, { id: "n2", path: "二.md" });
  image.markEditorReleased(preview);
  assert.equal(image.drafts().has(preview), true);
  stop();

  // 切回 A：当前正文重新包含 P，旧的释放标记失效。
  stop = startImageCleanup(editor, image, { id: "n1", path: "一.md" });
  editor.setBody({ id: "n1", path: "一.md" }, "没有图了");
  assert.equal(editor.usesImage(preview), false);
  assert.equal(image.drafts().has(preview), true);

  // 等 md-blockkit 再次确认当前实例不再引用（含撤销/重做历史）才回收。
  image.markEditorReleased(preview);
  assert.equal(image.drafts().has(preview), false);
  stop();
});

test("目标失效时图片任务结算为明确失败，根层仍忽略通知且不卡在 uploading", async () => {
  let saveCalls = 0;
  const image = createImageStore({
    saveImage: async () => {
      saveCalls += 1;
      return { ok: true, data: "media/2026/a.png" };
    },
    readBlob: async () => "QUJD",
    targetValid: () => false,
  });
  const item = draft();
  const touched: NoteTarget[] = [];
  const errors: string[] = [];
  const status = await uploadImageDraft(TARGET, item, {
    image,
    editor: { bodyOf: () => "" },
    autosave: {
      touch: (target) => {
        touched.push(target);
      },
    },
    cache: { confirmed: () => undefined },
    resolveTarget: (target) => target,
    isCurrentSession: () => true,
    showError: (message) => {
      errors.push(message);
    },
  });

  assert.equal(status, "ignored");
  assert.equal(saveCalls, 0);
  assert.deepEqual(touched, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(image.blockedFailure(`![图](${item.previewUrl})`), {
    code: 1001,
    message: "这篇笔记已经不在文件夹里了",
  });
  assert.equal(image.toDisk(`![图](${item.previewUrl})`), null);
  image.dispose();
});

test("代码块/普通文本里的同串不阻止预览释放，真实 Markdown/HTML 图片引用仍保留", async () => {
  const cache = createCache(
    async () => ({ ok: true, data: { gen: 1, notes: [note({ id: "n1", path: "一.md" })] } }),
    () => 1,
  );
  await cache.load();
  const editor = createEditorStore(cache, bodyReferencesImage);
  const image = createImageStore({
    saveImage: async () => ({ ok: true, data: "media/2026/a.png" }),
    readBlob: async () => "QUJD",
    previewReferenced: (url) => editor.usesImage(url),
  });
  const stop = startImageCleanup(editor, image);
  const ref = { id: "n1", path: "一.md" };
  const first = draft();
  await image.upload(TARGET, first);
  const textOnly = [
    `普通文本 ${first.previewUrl}`,
    `\`\`\`md\n![图](${first.previewUrl})\n\`\`\``,
    `行内 \`![图](${first.previewUrl})\` 文本`,
    `<!-- ![图](${first.previewUrl}) -->`,
  ].join("\n\n");
  editor.setBody(ref, textOnly);
  assert.equal(editor.usesImage(first.previewUrl), false);
  image.markEditorReleased(first.previewUrl);
  assert.equal(image.drafts().has(first.previewUrl), false);

  const second = draft();
  await image.upload(TARGET, second);
  editor.setBody(ref, `![图](${second.previewUrl})`);
  assert.equal(editor.usesImage(second.previewUrl), true);
  image.markEditorReleased(second.previewUrl);
  assert.equal(image.drafts().has(second.previewUrl), true);
  editor.setBody(ref, `<img alt="图" src="${second.previewUrl}">`);
  assert.equal(editor.usesImage(second.previewUrl), true);
  editor.forget(ref);
  assert.equal(image.drafts().size, 0);
  stop();
});

class FakeElement {
  readonly tagName: string;
  readonly classes: string[];
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  textContent: string | null = null;
  clicks = 0;
  onClick: (() => void) | null = null;

  constructor(tagName: string, classes: string[] = [], attributes: Record<string, string> = {}) {
    this.tagName = tagName;
    this.classes = classes;
    for (const [name, value] of Object.entries(attributes)) {
      this.attributes.set(name, value);
    }
  }

  append(...children: FakeElement[]): FakeElement {
    this.children.push(...children);
    return children[0]!;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  click(): void {
    this.clicks += 1;
    this.onClick?.();
  }

  querySelectorAll(selector: string): unknown[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement): void => {
      for (const child of node.children) {
        if (matches(child, selector)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): unknown | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matches(element: FakeElement, selector: string): boolean {
  if (selector.startsWith(".")) {
    return element.classes.includes(selector.slice(1));
  }
  return element.tagName === selector;
}

function placeholderFor(url: string, withActions: boolean): {
  root: FakeElement;
  retry: FakeElement | null;
} {
  const root = new FakeElement("div");
  const placeholder = root.append(
    new FakeElement("div", ["block-editor__image-placeholder"]),
  );
  const code = placeholder.append(
    new FakeElement("code", ["block-editor__image-placeholder-url"]),
  );
  code.textContent = url;
  if (!withActions) {
    return { root, retry: null };
  }
  const actions = placeholder.append(
    new FakeElement("div", ["block-editor__image-placeholder-actions"]),
  );
  const retry = actions.append(new FakeElement("button"));
  actions.append(new FakeElement("button"), new FakeElement("button"));
  return { root, retry };
}

test("外部图片刷新只改 DOM src 并保留原查询串和片段，同令牌不重复改", () => {
  const root = new FakeElement("div");
  const matching = root.append(
    new FakeElement("img", [], {
      src: "http://media.localhost/笔记/assets/a.png?raw=1#片段",
    }),
  );
  const other = root.append(
    new FakeElement("img", [], { src: "http://media.localhost/笔记/assets/b.png" }),
  );

  assert.equal(
    refreshDisplayedMedia(root as unknown as ParentNode, "笔记/assets/a.png", 7),
    false,
  );
  assert.equal(
    matching.getAttribute("src"),
    "http://media.localhost/笔记/assets/a.png?raw=1&_bonbon_media=7#片段",
  );
  assert.equal(other.getAttribute("src"), "http://media.localhost/笔记/assets/b.png");

  const before = matching.getAttribute("src");
  refreshDisplayedMedia(root as unknown as ParentNode, "笔记/assets/a.png", 7);
  assert.equal(matching.getAttribute("src"), before);

  refreshDisplayedMedia(root as unknown as ParentNode, "笔记/assets/a.png", 8);
  assert.equal(
    matching.getAttribute("src"),
    "http://media.localhost/笔记/assets/a.png?raw=1&_bonbon_media=8#片段",
  );
});

test("编辑模式失败占位符点重试并刷新新图片，阅读模式无重试按钮时返回需临时切编辑", () => {
  const displayUrl = "http://media.localhost/笔记/assets/a.png";
  const edit = placeholderFor(displayUrl, true)!;
  edit.retry!.onClick = () => {
    edit.root.append(new FakeElement("img", [], { src: displayUrl }));
  };

  assert.equal(
    refreshDisplayedMedia(edit.root as unknown as ParentNode, "笔记/assets/a.png", 9),
    false,
  );
  assert.equal(edit.retry!.clicks, 1);
  const images = edit.root.querySelectorAll("img") as FakeElement[];
  assert.equal(images.length, 1);
  assert.equal(
    images[0]!.getAttribute("src"),
    "http://media.localhost/笔记/assets/a.png?_bonbon_media=9",
  );

  const read = placeholderFor(displayUrl, false);
  assert.equal(
    refreshDisplayedMedia(read.root as unknown as ParentNode, "笔记/assets/a.png", 10),
    true,
  );
  assert.equal(read.root.querySelectorAll("img").length, 0);

  // 模拟临时切到编辑渲染后出现操作区，再点重试。
  const placeholder = read.root.children[0]!;
  const actions = placeholder.append(
    new FakeElement("div", ["block-editor__image-placeholder-actions"]),
  );
  const retry = actions.append(new FakeElement("button"));
  actions.append(new FakeElement("button"), new FakeElement("button"));
  assert.equal(
    refreshDisplayedMedia(read.root as unknown as ParentNode, "笔记/assets/a.png", 10),
    false,
  );
  assert.equal(retry.clicks, 1);
});

test("外部图片刷新忽略不匹配的占位符与图片，不触碰其他路径", () => {
  const { root, retry } = placeholderFor(
    "http://media.localhost/笔记/assets/other.png",
    true,
  );
  const image = root.append(
    new FakeElement("img", [], { src: "http://media.localhost/笔记/assets/other.png" }),
  );
  assert.equal(
    refreshDisplayedMedia(root as unknown as ParentNode, "笔记/assets/a.png", 11),
    false,
  );
  assert.equal(retry!.clicks, 0);
  assert.equal(
    image.getAttribute("src"),
    "http://media.localhost/笔记/assets/other.png",
  );
});

test("重试后新图片异步挂载时，下一帧同令牌刷新会补上刷新令牌且不重复改写", () => {
  const displayUrl = "http://media.localhost/笔记/assets/a.png";
  const edit = placeholderFor(displayUrl, true)!;
  assert.equal(
    refreshDisplayedMedia(edit.root as unknown as ParentNode, "笔记/assets/a.png", 12),
    false,
  );
  assert.equal(edit.retry!.clicks, 1);
  assert.equal(edit.root.querySelectorAll("img").length, 0);

  // 模拟 React 异步提交：占位符移除、新图片随后挂载；下一帧用同一令牌补刷新。
  edit.root.children.splice(0, edit.root.children.length);
  const image = edit.root.append(new FakeElement("img", [], { src: displayUrl }));
  refreshDisplayedMedia(edit.root as unknown as ParentNode, "笔记/assets/a.png", 12);
  assert.equal(
    image.getAttribute("src"),
    "http://media.localhost/笔记/assets/a.png?_bonbon_media=12",
  );
  const after = image.getAttribute("src");
  refreshDisplayedMedia(edit.root as unknown as ParentNode, "笔记/assets/a.png", 12);
  assert.equal(image.getAttribute("src"), after);
});
