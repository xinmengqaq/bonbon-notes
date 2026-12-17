import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { animateFoldHeight } from "../motion.ts";
import { foldTags } from "./tag-fold.ts";
import "./tag-input.css";

/** 超过这个数量就折叠，只画前几个气泡。 */
const FOLD_AT = 5;

export interface TagInputProps {
  label: string;
  /** 已经确认的标签；提交时原样交给后端。 */
  value: string[];
  /** 输入框里还没确认的文字。 */
  draft: string;
  onDraftChange: (text: string) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
  /** 整库已有标签候选；只作为输入建议，不参与增删与校验。 */
  suggestions?: string[];
  placeholder?: string;
  disabled?: boolean;
  /** 标签校验失败：只加错误视觉状态，不改变输入与提交。 */
  invalid?: boolean;
}

/** 标签气泡编辑器：回车确认、空输入退格删末尾、点 × 删指定；超过五个折叠。 */
export function TagInput({
  label,
  value,
  draft,
  onDraftChange,
  onAdd,
  onRemove,
  suggestions = [],
  placeholder = "输入标签后回车",
  disabled = false,
  invalid = false,
}: TagInputProps) {
  const id = useId();
  const listId = `${id}-tags`;
  const input = useRef<HTMLInputElement>(null);
  const tags = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const foldFrom = useRef<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [tail, setTail] = useState(false);
  const previousCount = useRef(value.length);
  const revealLast = useRef(false);

  const collapsible = value.length > FOLD_AT;
  const collapsed = collapsible && !expanded;
  // 折叠时不把隐藏的气泡留在 DOM 里，否则 200 个 × 还能被 Tab 到。
  const fold = collapsed ? foldTags(value, FOLD_AT, tail) : { start: 0, shown: value };
  const start = fold.start;
  const shown = fold.shown;

  /** 折叠切换前记下当前高度，等这一帧 DOM 换完再平滑过渡到新高度。 */
  function rememberHeight(): void {
    foldFrom.current = box.current?.getBoundingClientRect().height ?? null;
  }

  function expandToEnd(): void {
    rememberHeight();
    revealLast.current = true;
    setTail(true);
    setExpanded(true);
  }

  useLayoutEffect(() => {
    const from = foldFrom.current;
    foldFrom.current = null;
    const target = box.current;
    if (from === null || target === null) {
      return;
    }
    animateFoldHeight(target, from, target.getBoundingClientRect().height);
  }, [expanded, tail]);

  useEffect(() => {
    const previous = previousCount.current;
    previousCount.current = value.length;
    if (value.length <= FOLD_AT) {
      setExpanded(false);
      setTail(false);
      return;
    }
    if (value.length <= previous) {
      return;
    }
    if (expanded) {
      revealLast.current = true;
      return;
    }
    // 折叠时新增：把可见窗口挪到末尾五个，不展开，输入框不会被顶下去。
    setTail(true);
  }, [value.length, expanded]);

  useEffect(() => {
    if (!expanded || !revealLast.current) {
      return;
    }
    revealLast.current = false;
    const panel = tags.current;
    if (panel !== null) {
      panel.scrollTop = panel.scrollHeight;
    }
  }, [expanded, value.length]);

  return (
    <div className="tag-input">
      <label className="tag-input__label" htmlFor={id}>
        {label}
      </label>
      <div
        ref={box}
        className="tag-input__box"
        aria-disabled={disabled}
        aria-invalid={invalid ? true : undefined}
        onClick={(event) => {
          if (!(event.target instanceof Element) || event.target.closest("button") === null) {
            input.current?.focus();
          }
        }}
      >
        <div
          ref={tags}
          className={collapsed ? "tag-input__tags tag-input__tags--inline" : "tag-input__tags"}
        >
          {shown.map((tag, index) => {
            // 折叠窗口可能从末尾开始，删的必须是原数组里的那一个。
            const actual = start + index;
            return (
              <span className="tag-input__tag" key={`${tag}-${actual}`}>
                <span className="tag-input__text" title={tag}>
                  {tag}
                </span>
                <button
                  type="button"
                  className="tag-input__remove"
                  aria-label={`移除 ${tag}`}
                  title={`移除 ${tag}`}
                  disabled={disabled}
                  onClick={() => {
                    onRemove(actual);
                    input.current?.focus();
                  }}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
        <input
          id={id}
          ref={input}
          className="tag-input__input"
          type="text"
          value={draft}
          list={suggestions.length > 0 ? listId : undefined}
          placeholder={placeholder}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            // 中文输入法确认候选词的 Enter 不能当成新增标签。
            if (event.nativeEvent.isComposing) {
              return;
            }
            if (event.key === "Enter" || event.code === "NumpadEnter") {
              event.preventDefault();
              onAdd();
              return;
            }
            if (event.key === "Backspace" && draft === "" && value.length > 0) {
              event.preventDefault();
              if (collapsed) {
                if (tail) {
                  // 末尾窗口里最后一个是看得见的，可以直接删。
                  onRemove(value.length - 1);
                  return;
                }
                // 开头窗口看不见末尾，先展开让用户看到将删的是哪个，别静默删掉隐藏标签。
                expandToEnd();
                return;
              }
              onRemove(value.length - 1);
            }
          }}
        />
      </div>
      {suggestions.length > 0 ? (
        <datalist id={listId}>
          {suggestions.map((tag) => (
            <option key={tag} value={tag} />
          ))}
        </datalist>
      ) : null}
      {collapsible ? (
        <button
          type="button"
          className="tag-input__fold"
          aria-expanded={expanded}
          onClick={() => {
            rememberHeight();
            setExpanded(!expanded);
            // 手动展开/收起从开头看，收起后不保留末尾窗口。
            setTail(false);
            input.current?.focus();
          }}
        >
          {expanded ? "收起" : `展开全部 ${value.length} 个`}
        </button>
      ) : null}
    </div>
  );
}
