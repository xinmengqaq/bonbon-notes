import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Icon } from "../icons.ts";
import { animateTabsEnter } from "../motion.ts";
import { IconButton } from "./IconButton.tsx";
import "./tabs.css";

/** 一个页签的展示数据；业务状态与内容由调用方准备好后放进槽位。 */
export interface TabEntry {
  id: string;
  label: string;
  /** 悬停全文；不传时用 label。 */
  title?: string;
  /** 已换好的封面地址；不传时只留占位底。 */
  coverSrc?: string;
  /** 页签内、关闭按钮前的小槽位（例如保存状态点）。 */
  trailing?: ReactNode;
  /** 关闭按钮的读屏/提示文案；默认「关闭 <label>」。 */
  closeLabel?: string;
}

export interface TabsProps {
  items: readonly TabEntry[];
  activeId: string | null;
  /** tablist 的无障碍名称。 */
  ariaLabel: string;
  /** 对应 tabpanel 的 id；传了就写进 aria-controls。 */
  panelId?: string;
  /** 页签 id 前缀，生成 `<prefix>-tab-<index>`。 */
  tabIdPrefix?: string;
  onActivate: (id: string) => void;
  /** 传入时每个页签都渲染独立的关闭按钮；中键点击页签同样关闭。 */
  onClose?: (id: string) => void;
  /** 页签末尾的新增入口；不传不渲染。 */
  onAdd?: () => void;
  addLabel?: string;
}

/**
 * 通用页签栏：原生 role=tablist，每个页签是一个按钮，关闭按钮在页签内独立存在，
 * Tabs 不出现按钮套按钮。方向键 / Home / End 切换页签；滚动定位、新页签入场与动效都走集中管理。
 * 页签内容与保存状态等业务信息由调用方通过 TabEntry 传入。
 */
export function Tabs({
  items,
  activeId,
  ariaLabel,
  panelId,
  tabIdPrefix = "tab",
  onActivate,
  onClose,
  onAdd,
  addLabel = "新建",
}: TabsProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const seenTabs = useRef(new Set<string>());

  // 新打开的页签播一次轻量入场；删除/切当前页/筛选都不播。
  useLayoutEffect(() => {
    const currentIds = items.map((item) => item.id);
    const seen = seenTabs.current;
    const fresh = new Set(currentIds.filter((id) => !seen.has(id)));
    for (const id of [...seen]) {
      if (!currentIds.includes(id)) {
        seen.delete(id);
      }
    }
    for (const id of currentIds) {
      seen.add(id);
    }
    if (fresh.size === 0 || listRef.current === null) {
      return;
    }
    const nodes = [...listRef.current.querySelectorAll<HTMLElement>(".tabs__tab")].filter(
      (element) => element.dataset.tabId !== undefined && fresh.has(element.dataset.tabId),
    );
    animateTabsEnter(nodes);
  }, [items]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [activeId]);

  function activateAt(index: number): void {
    const target = items[index];
    if (target === undefined) {
      return;
    }
    // 方向键切换时焦点跟着走，不留在已经 tabIndex=-1 的旧页签上。
    listRef.current?.querySelectorAll<HTMLButtonElement>(".tabs__hit")[index]?.focus();
    onActivate(target.id);
  }

  function move(step: number): void {
    const index = items.findIndex((item) => item.id === activeId);
    if (index === -1) {
      return;
    }
    activateAt((index + step + items.length) % items.length);
  }

  return (
    <div className="tabs" role="tablist" aria-label={ariaLabel} ref={listRef}>
      {items.map((item, index) => {
        const on = item.id === activeId;
        const closeLabel = item.closeLabel ?? `关闭 ${item.label}`;
        return (
          <div
            className={on ? "tabs__tab tabs__tab--on" : "tabs__tab"}
            key={item.id}
            data-active={on}
            data-tab-id={item.id}
          >
            <button
              type="button"
              role="tab"
              aria-selected={on}
              aria-controls={panelId}
              tabIndex={on ? 0 : -1}
              id={`${tabIdPrefix}-tab-${index}`}
              className="tabs__hit"
              title={item.title ?? item.label}
              onClick={() => onActivate(item.id)}
              onAuxClick={(event) => {
                if (event.button === 1 && onClose !== undefined) {
                  onClose(item.id);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight") {
                  event.preventDefault();
                  move(1);
                } else if (event.key === "ArrowLeft") {
                  event.preventDefault();
                  move(-1);
                } else if (event.key === "Home") {
                  event.preventDefault();
                  activateAt(0);
                } else if (event.key === "End") {
                  event.preventDefault();
                  activateAt(items.length - 1);
                }
              }}
            >
              <TabCover src={item.coverSrc} />
              <span className="tabs__name">{item.label}</span>
            </button>
            {item.trailing}
            {onClose === undefined ? null : (
              <IconButton
                className="tabs__close"
                label={closeLabel}
                tabIndex={on ? 0 : -1}
                onClick={() => onClose(item.id)}
              >
                <Icon name="close" size={9} strokeWidth={2.3} />
              </IconButton>
            )}
          </div>
        );
      })}
      {onAdd === undefined ? null : (
        <IconButton className="tabs__add" label={addLabel} onClick={onAdd}>
          <Icon name="plus" size={14} strokeWidth={2.1} />
        </IconButton>
      )}
    </div>
  );
}

/** 页签上的小封面；加载失败就退回渐变占位，换新封面后地址变了会重新尝试。 */
function TabCover({ src }: { src: string | undefined }) {
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const valid = src !== undefined && src !== "";

  return (
    <span className="tabs__cover" aria-hidden="true">
      {valid ? (
        <img
          className="tabs__cover-img"
          src={src}
          alt=""
          loading="lazy"
          draggable={false}
          data-broken={failedCover === src ? "true" : undefined}
          onError={() => setFailedCover(src)}
          onLoad={() => setFailedCover(null)}
        />
      ) : null}
    </span>
  );
}
