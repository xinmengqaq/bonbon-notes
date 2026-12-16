import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { SavePhase } from "../../shared/types.ts";
import { Icon, IconButton } from "../../ui-kit/index.ts";
import "./tabbar.css";

const PHASE_LABEL: Record<SavePhase, string> = {
  saved: "已保存",
  dirty: "未保存",
  saving: "保存中",
  failed: "保存失败",
};

export interface TabItem {
  id: string;
  title: string;
  /** 封面相对路径；没有封面时省略，页签留一块占位。 */
  cover?: string;
}

export interface TabBarProps {
  items: TabItem[];
  activeId: string;
  /** 封面相对路径换页面能加载的地址；由 app 传。 */
  coverUrl: (cover: string) => string;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  /** 每篇的保存状态；没打开的页签也能看出还在存或存失败。 */
  statusOf?: (id: string) => SavePhase;
  /** statusOf 变化时通知页签重画；不传时状态点不会自己更新。 */
  subscribeStatus?: (listener: () => void) => () => void;
  /** 右侧工具：保存状态点、字数。由 app 组合，页签不认识 autosave。 */
  trailing?: ReactNode;
  /** 页签末尾的写一页；不传时不渲染，目录还没载入时 app 不传。 */
  onCreate?: () => void;
}

const NO_SUBSCRIBE = () => () => {};

/** 浏览器式页签栏。页签按 id 认，关闭按钮在页签内单独可点。 */
export function TabBar({
  items,
  activeId,
  coverUrl,
  onActivate,
  onClose,
  statusOf,
  subscribeStatus = NO_SUBSCRIBE,
  trailing,
  onCreate,
}: TabBarProps) {
  const tabsRef = useRef<HTMLDivElement>(null);
  const signature = () => items.map((item) => statusOf?.(item.id) ?? "saved").join("|");
  // 保存状态从 saving 变 saved 时，副本通知先到、autosave 后清；页签自己订阅才不会停住。
  useSyncExternalStore(subscribeStatus, signature, signature);

  useEffect(() => {
    tabsRef.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({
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
    tabsRef.current?.querySelectorAll<HTMLButtonElement>(".tabbar__hit")[index]?.focus();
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
    <div className="tabbar">
      <div className="tabbar__tabs" role="tablist" aria-label="打开的笔记" ref={tabsRef}>
        {items.map((item, index) => {
          const on = item.id === activeId;
          const title = item.title.trim() === "" ? "没有标题" : item.title.trim();
          return (
            <div
              className={on ? "tabbar__tab tabbar__tab--on" : "tabbar__tab"}
              key={item.id}
              data-active={on}
            >
              <button
                type="button"
                role="tab"
                aria-selected={on}
                aria-controls="editor-panel"
                tabIndex={on ? 0 : -1}
                id={`note-tab-${index}`}
                className="tabbar__hit"
                title={title}
                onClick={() => onActivate(item.id)}
                onAuxClick={(event) => {
                  if (event.button === 1) {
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
                <TabCover cover={item.cover} coverUrl={coverUrl} />
                <span className="tabbar__name">{title}</span>
              </button>
              {on ? null : <TabState phase={statusOf?.(item.id) ?? "saved"} />}
              <IconButton
                className="tabbar__close"
                label={`关闭 ${title}`}
                tabIndex={on ? 0 : -1}
                onClick={() => onClose(item.id)}
              >
                <Icon name="close" size={9} strokeWidth={2.3} />
              </IconButton>
            </div>
          );
        })}
        {onCreate === undefined ? null : (
          <IconButton className="tabbar__new" label="写一页" onClick={onCreate}>
            <Icon name="plus" size={14} strokeWidth={2.1} />
          </IconButton>
        )}
      </div>

      <div className="tabbar__tools">{trailing}</div>
    </div>
  );
}

/** 页签上的小封面；加载失败就退回渐变占位，换新封面后地址变了会重新尝试。 */
function TabCover({
  cover,
  coverUrl,
}: {
  cover: string | undefined;
  coverUrl: (cover: string) => string;
}) {
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const src = cover === undefined || cover === "" ? null : coverUrl(cover);

  return (
    <span className="tabbar__cover" aria-hidden="true">
      {src === null ? null : (
        <img
          className="tabbar__cover-img"
          src={src}
          alt=""
          loading="lazy"
          draggable={false}
          data-broken={failedCover === src ? "true" : undefined}
          onError={() => setFailedCover(src)}
          onLoad={() => setFailedCover(null)}
        />
      )}
    </span>
  );
}

/** 非当前页签上的小状态点；已保存的不显示，免得每个页签都挂一个绿点。 */
function TabState({ phase }: { phase: SavePhase }) {
  if (phase === "saved") {
    return null;
  }
  const label = PHASE_LABEL[phase];
  return (
    <span className={`tabbar__state tabbar__state--${phase}`} role="img" aria-label={label} title={label}>
      <i />
    </span>
  );
}
