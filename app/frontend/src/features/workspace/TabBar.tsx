import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { SavePhase } from "../../shared/types.ts";
import { Tabs, animateDotIn, animateDotOut, useMotionPresence } from "../../ui-kit/index.ts";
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

/**
 * 工作区页签栏：只保留页签业务状态与交互编排（缺标题兜底、保存状态点、订阅更新），
 * 展示与通用页签行为交给 ui-kit 的 Tabs。
 */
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
  const signature = () => items.map((item) => statusOf?.(item.id) ?? "saved").join("|");
  // 保存状态从 saving 变 saved 时，副本通知先到、autosave 后清；页签自己订阅才不会停住。
  useSyncExternalStore(subscribeStatus, signature, signature);

  const entries = items.map((item) => {
    const title = item.title.trim() === "" ? "没有标题" : item.title.trim();
    const on = item.id === activeId;
    return {
      id: item.id,
      label: title,
      title,
      coverSrc: item.cover === undefined || item.cover === "" ? undefined : coverUrl(item.cover),
      trailing: on ? null : <TabState phase={statusOf?.(item.id) ?? "saved"} />,
      closeLabel: `关闭 ${title}`,
    };
  });

  return (
    <div className="tabbar">
      <Tabs
        items={entries}
        activeId={activeId}
        ariaLabel="打开的笔记"
        panelId="editor-panel"
        tabIdPrefix="note"
        onActivate={onActivate}
        onClose={onClose}
        onAdd={onCreate}
        addLabel="写一页"
      />
      <div className="tabbar__tools">{trailing}</div>
    </div>
  );
}

/** 非当前页签上的小状态点；已保存的不显示，显隐用统一退场时长过渡。 */
function TabState({ phase }: { phase: SavePhase }) {
  const visible = phase !== "saved";
  const { mounted, exiting } = useMotionPresence(visible, "dot");
  const element = useRef<HTMLSpanElement | null>(null);
  const wasShown = useRef(false);
  const wasExiting = useRef(false);
  const lastPhase = useRef<SavePhase>(phase === "saved" ? "dirty" : phase);
  if (phase !== "saved") {
    lastPhase.current = phase;
  }
  useLayoutEffect(() => {
    const node = element.current;
    if (!mounted) {
      wasShown.current = false;
      wasExiting.current = false;
      return;
    }
    if (node === null) {
      return;
    }
    if (exiting) {
      wasExiting.current = true;
      animateDotOut(node);
      return;
    }
    if (!wasShown.current) {
      wasShown.current = true;
      wasExiting.current = false;
      animateDotIn(node);
      return;
    }
    if (wasExiting.current) {
      wasExiting.current = false;
      animateDotIn(node);
    }
  }, [mounted, exiting]);
  if (!mounted) {
    return null;
  }
  const shownPhase = phase === "saved" ? lastPhase.current : phase;
  const label = PHASE_LABEL[shownPhase];
  return (
    <span
      ref={element}
      className={`tabbar__state tabbar__state--${shownPhase}`}
      data-exiting={exiting ? "true" : undefined}
      role="img"
      aria-label={label}
      title={label}
    >
      <i />
    </span>
  );
}
