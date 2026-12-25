import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { CachedNote, Note, NoteTarget } from "../../shared/types.ts";

/** 新建一篇；标题、标签、封面与目标目录（"" 为根目录）一次发出，路径由后端生成，库代际由 api 捕获。 */
export type CreateNote = (
  input: {
    title: string;
    tags: string[];
    cover?: { data: string };
  },
  dir: string,
) => Promise<Outcome<Note>>;

/** 表单提交的标题、标签与封面一次发给 UpdateMeta；目标证据来自打开表单时捕获的快照。 */
export type SaveMeta = (target: NoteTarget, input: {
  title: string;
  tags: string[];
  cover?: { data: string };
}) => Promise<Outcome<Note>>;

/** 把捕获的目标快照换成同一会话最新的本地成功写入版本；没有记录时原样返回。 */
export type ResolveTarget = (target: NoteTarget) => NoteTarget;

/** 提交成功后返回这篇笔记；created 告诉调用方要不要打开新页签，previousTarget 供根层迁移目标。 */
export interface SubmitResult {
  note: Note;
  created: boolean;
  previousTarget: NoteTarget | null;
}

export interface FormState {
  open: boolean;
  /** 新建还是编辑；决定提交走 Create 还是 UpdateMeta，也决定弹窗标题。 */
  mode: "create" | "edit";
  /** 正在编辑的目标证据；新建与关闭时为 null。 */
  target: NoteTarget | null;
  /** 新建时的目标目录（库根相对路径，"" 为根目录）；跨目录选择未定时为 null，编辑与关闭也为 null。 */
  dir: string | null;
  title: string;
  tags: string[];
  /** 标签输入框里还没变成气泡的那段文字。 */
  tagDraft: string;
  /** 现有封面的相对路径；空串表示没有。 */
  cover: string;
  /** 这次要提交的封面：null = 不改，"" = 去掉，其它是 base64。 */
  coverData: string | null;
  /** 刚选的新图，data URL；只用于预览，不提交。 */
  coverPreview: string | null;
  pending: boolean;
  error: string | null;
  /** 后端错误该显示在哪个字段下；null 放表单底部。 */
  errorField: "title" | "tags" | "cover" | "location" | null;
}

export interface FormStore {
  get(): FormState;
  /** 用当前副本预填并捕获打开时的目标快照；提交中不接受新的打开请求。 */
  open(note: CachedNote, target: NoteTarget): void;
  /** 打开空白表单新建一篇；dir 为目标目录（"" 为根目录），null 表示跨目录选择必须先选位置。 */
  openCreate(dir?: string | null): void;
  /** 新建时切换目标目录；未选位置（null）时不能提交。 */
  setDir(dir: string): void;
  setTitle(title: string): void;
  setTagDraft(text: string): void;
  /** 把 draft 变成一个标签；空串和完全相同的标签都不加。 */
  addTag(): void;
  removeTag(index: number): void;
  /** 读成 data URL 备提交；读失败把错误放在封面名下。 */
  setCover(file: File): Promise<void>;
  /** 去掉封面：提交时发空串，后端删掉自己的封面文件。 */
  clearCover(): void;
  /** 成功后关闭并返回这篇笔记；失败保持打开、返回 null。 */
  submit(): Promise<SubmitResult | null>;
  close(): void;
  subscribe(listener: () => void): () => void;
}

const CLOSED: FormState = {
  open: false,
  mode: "edit",
  target: null,
  dir: null,
  title: "",
  tags: [],
  tagDraft: "",
  cover: "",
  coverData: null,
  coverPreview: null,
  pending: false,
  error: null,
  errorField: null,
};

/** 1002/1003 是标题的问题，1004 是标签的问题，两个图片错误都在封面下；新建时 1001 是目标目录失效。 */
function fieldOf(code: number, mode: FormState["mode"]): FormState["errorField"] {
  if (code === 3001 || code === 3003) {
    return "cover";
  }
  if (code === 1002 || code === 1003) {
    return "title";
  }
  if (code === 1004) {
    return "tags";
  }
  return mode === "create" && code === 1001 ? "location" : null;
}

/** FileReader 读成 data URL；测试注入假的，不碰浏览器 API。 */
function readImageAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("read failed"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

/** 后端两种写法都收；表单发纯 base64，省掉前缀。 */
function base64Of(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  return comma < 0 ? dataUrl : dataUrl.slice(comma + 1);
}

/** 新建与编辑共用的表单状态。视图只画，标签与封面的增删、提交都在这里。 */
export function createFormStore(
  create: CreateNote,
  saveMeta: SaveMeta,
  readImage: (file: File) => Promise<string> = readImageAsDataUrl,
  resolveTarget: ResolveTarget = (target) => target,
): FormStore {
  let state: FormState = CLOSED;
  /** 读图是异步的：弹窗关了或重新打开后，迟到的结果不能落进另一篇的表单。 */
  let coverToken = 0;
  /** 正在读的那张封面；保存要等它读完，别把用户刚选的图漏掉。 */
  let reading: Promise<void> | null = null;
  /** 最近一次读图失败；保存在恢复前不发出，让封面下的错误能被看见。 */
  let coverReadFailed = false;
  const listeners = new Set<() => void>();

  function set(next: FormState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    get() {
      return state;
    },

    open(note, target) {
      if (state.pending) {
        return;
      }
      coverToken += 1;
      reading = null;
      coverReadFailed = false;
      set({
        open: true,
        mode: "edit",
        target: { ...target },
        dir: null,
        title: note.title,
        tags: [...note.tags],
        tagDraft: "",
        cover: note.cover ?? "",
        coverData: null,
        coverPreview: null,
        pending: false,
        error: null,
        errorField: null,
      });
    },

    openCreate(dir = "") {
      if (state.pending) {
        return;
      }
      coverToken += 1;
      reading = null;
      coverReadFailed = false;
      set({
        open: true,
        mode: "create",
        target: null,
        dir,
        title: "",
        tags: [],
        tagDraft: "",
        cover: "",
        coverData: null,
        coverPreview: null,
        pending: false,
        error: null,
        errorField: null,
      });
    },

    setDir(dir) {
      if (state.mode !== "create" || state.pending || state.dir === dir) {
        return;
      }
      set({ ...state, dir, error: null, errorField: null });
    },

    setTitle(title) {
      if (state.pending || state.title === title) {
        return;
      }
      set({ ...state, title, error: null, errorField: null });
    },

    setTagDraft(tagDraft) {
      if (state.pending || state.tagDraft === tagDraft) {
        return;
      }
      set({ ...state, tagDraft, error: null, errorField: null });
    },

    addTag() {
      if (state.pending) {
        return;
      }
      const tag = state.tagDraft.trim();
      if (tag === "" || state.tags.includes(tag)) {
        return;
      }
      set({ ...state, tags: [...state.tags, tag], tagDraft: "", error: null, errorField: null });
    },

    removeTag(index) {
      if (state.pending || index < 0 || index >= state.tags.length) {
        return;
      }
      set({
        ...state,
        tags: state.tags.filter((_, at) => at !== index),
        error: null,
        errorField: null,
      });
    },

    async setCover(file) {
      if (!state.open || state.pending) {
        return;
      }
      const token = (coverToken += 1);
      coverReadFailed = false;
      set({ ...state, error: null, errorField: null });

      const task = (async () => {
        let preview: string;
        try {
          preview = await readImage(file);
        } catch {
          if (token !== coverToken || !state.open) {
            return;
          }
          coverReadFailed = true;
          set({ ...state, error: messageOf(3003), errorField: "cover" });
          return;
        }
        if (token !== coverToken || !state.open) {
          return;
        }
        set({
          ...state,
          coverData: base64Of(preview),
          coverPreview: preview,
          error: null,
          errorField: null,
        });
      })();
      reading = task;
      await task;
      if (reading === task) {
        reading = null;
      }
    },

    clearCover() {
      if (!state.open || state.pending) {
        return;
      }
      coverToken += 1;
      reading = null;
      coverReadFailed = false;
      set({
        ...state,
        cover: "",
        coverData: "",
        coverPreview: null,
        error: null,
        errorField: null,
      });
    },

    async submit() {
      if (!state.open || state.pending) {
        return null;
      }
      const mode = state.mode;
      const dir = state.dir;
      // 跨目录多选必须先选位置：没有明确位置时不发请求，也不默认写成根目录。
      if (mode === "create" && dir === null) {
        return null;
      }
      // 没按回车就点保存的草稿也带上：用户已经写下的标签不能因为少按一次回车丢掉。
      const draft = state.tagDraft.trim();
      const tags =
        draft !== "" && !state.tags.includes(draft) ? [...state.tags, draft] : [...state.tags];
      set({ ...state, pending: true });

      // 刚选完图就点保存：等它读完再发；读失败就留在弹窗里，别静默漏掉封面。
      if (reading !== null) {
        await reading;
      }
      if (!state.open) {
        return null;
      }
      if (coverReadFailed) {
        set({ ...state, pending: false });
        return null;
      }
      set({ ...state, error: null, errorField: null });
      const coverData = state.coverData;

      const withCover = <T extends { title: string; tags: string[] }>(input: T) =>
        coverData === null ? input : { ...input, cover: { data: coverData } };

      const target = state.target;
      if (mode === "edit" && target === null) {
        set({ ...state, pending: false, error: messageOf(undefined), errorField: null });
        return null;
      }

      // 刚读完图再解析：这期间本地自动保存/元数据更新成功后的版本也要带上。
      const previousTarget = mode === "edit" && target !== null ? resolveTarget(target) : null;
      let outcome: Outcome<Note>;
      try {
        if (mode === "create") {
          outcome = await create(withCover({ title: state.title, tags }), dir ?? "");
        } else {
          outcome = await saveMeta(previousTarget!, withCover({ title: state.title, tags }));
        }
      } catch {
        outcome = { ok: false, code: 0, message: messageOf(undefined) };
      }

      if (!state.open) {
        return null;
      }
      if (outcome.ok) {
        set(CLOSED);
        return {
          note: outcome.data,
          created: mode === "create",
          previousTarget: mode === "edit" ? previousTarget : null,
        };
      }
      set({
        ...state,
        pending: false,
        error: outcome.message,
        errorField: fieldOf(outcome.code, mode),
      });
      return null;
    },

    close() {
      if (!state.open || state.pending) {
        return;
      }
      coverToken += 1;
      reading = null;
      coverReadFailed = false;
      set(CLOSED);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
