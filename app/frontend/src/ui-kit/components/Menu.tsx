import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Icon, type IconName } from "../icons.ts";
import {
  animateMenuIn,
  animateMenuOut,
  cancelMotion,
  surfaceMotionAction,
  useMotionPresence,
} from "../motion.ts";
import { IconButton } from "./IconButton.tsx";
import "./menu.css";

export interface MenuItem {
  /** 稳定身份，仅用于 React key；同一菜单允许重复文案（例如分组）。 */
  id?: string;
  label: string;
  /** 左侧图标名（ui-kit 白名单）；只作视觉辅助，不进入可访问名称。 */
  icon?: IconName;
  onSelect: () => void;
  /** 普通项：当前选中的项右侧加一个圆点；开关项：点亮状态。 */
  active?: boolean;
  /** 开关项：用 CheckboxItem，点亮不收起菜单，可以连续点多个。 */
  checkable?: boolean;
  disabled?: boolean;
  /** 悬停提示；标签网格里放被截断的全文。 */
  title?: string;
  /** 开关项额外标出「当前正在筛选」的那一项，不只表示已固定。 */
  current?: boolean;
  /** 右侧弱化的快捷键提示（如 Ctrl+Enter）；不传不显示。 */
  shortcut?: string;
  /** 这一项之前画一条分隔线；第一项忽略。 */
  groupStart?: boolean;
}

/** 指针打开菜单时用的视口坐标（CSS 像素）。 */
export interface MenuPoint {
  x: number;
  y: number;
}

export interface MenuProps {
  /** 触发按钮没有文字，读屏和悬停靠这一句；指针模式用作菜单可访问名称。 */
  label: string;
  items: readonly MenuItem[];
  /** 只用来定位触发按钮。 */
  className?: string;
  /** 按钮模式的触发按钮内容；默认更多图标（…）。 */
  triggerContent?: ReactNode;
  /** 按钮模式的触发按钮是否禁用；指针模式不使用。 */
  disabled?: boolean;
  /** 加在菜单面板上的变体类，用来改宽度、换行或滚动。 */
  contentClassName?: string;
  /** 面板与触发按钮的对齐方式；默认左对齐。 */
  align?: "start" | "center" | "end";
  /** 面板开在触发按钮的哪一侧；默认下方。 */
  side?: "top" | "right" | "bottom" | "left";
  /** 菜单顶部标题；不传不显示。 */
  title?: string;
  /** 受控指针模式：传入 open 后不画触发按钮，由调用方在 point 处打开菜单。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 指针模式下的视口坐标；关闭退场期间沿用上一次坐标。 */
  point?: MenuPoint | null;
  /** 指针模式关闭后的焦点归还；按钮模式仍回到触发按钮。 */
  onClosed?: () => void;
}

/**
 * 内容超出面板时给底部加一道渐隐，滑到底就撤掉。
 * 直接写在 data 属性上，避免每次滚动都让 React 重渲染菜单。
 */
function syncScrollFade(panel: HTMLElement): void {
  const scrollable = panel.scrollHeight > panel.clientHeight + 1;
  panel.dataset.scrollable = scrollable ? "true" : "false";
  panel.dataset.atBottom =
    scrollable && panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 1
      ? "true"
      : "false";
}

/** 菜单项图标列；同一菜单里有任一项带图标时，其余项保留空槽位以保持标签对齐。 */
function MenuIcon({ name, reserve }: { name: IconName | undefined; reserve: boolean }) {
  if (name === undefined && !reserve) {
    return null;
  }
  return (
    <span className="menu__icon" aria-hidden="true">
      {name === undefined ? null : <Icon name={name} size={14} strokeWidth={1.8} />}
    </span>
  );
}

/**
 * 下拉项：默认挂在图标按钮上；传入受控 open 时改为指针模式，
 * 在 point 处显示一个隐藏定位点，由 Radix 负责翻转、贴边与键盘导航。
 */
export function Menu({
  label,
  items,
  className,
  triggerContent,
  disabled,
  contentClassName,
  align = "start",
  side = "bottom",
  title,
  open: openProp,
  onOpenChange,
  point,
  onClosed,
}: MenuProps) {
  const pointerMode = openProp !== undefined;
  const [innerOpen, setInnerOpen] = useState(false);
  const open = pointerMode ? openProp : innerOpen;
  const { mounted, exiting } = useMotionPresence(open, "menu");
  const trigger = useRef<HTMLButtonElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  /** 选中普通项后要执行的动作；等菜单关闭提交且焦点先归位后再调，不等待退场动画。 */
  const selected = useRef<(() => void) | null>(null);
  const wasOpen = useRef(false);
  /** 关闭退场期间 point 可能已清空；保留最后一次坐标让面板留在原地淡出。 */
  const lastPoint = useRef<MenuPoint | null>(null);
  if (pointerMode && point !== undefined && point !== null) {
    lastPoint.current = point;
  }
  const anchorPoint = pointerMode ? (point ?? lastPoint.current) : null;
  const iconSlot = items.some((item) => item.icon !== undefined);

  const attachContent = useCallback((panel: HTMLDivElement | null) => {
    content.current = panel;
    // Radix Portal 在下一帧才挂载内容；节点状态作为入场触发信号，重渲染不重播。
    setContentNode(panel);
    if (panel === null) {
      return;
    }
    syncScrollFade(panel);
    // 挂载这一帧的尺寸已经稳定，下一帧再量一次，字体与换行都算进去。
    window.requestAnimationFrame(() => {
      if (content.current === panel) {
        syncScrollFade(panel);
      }
    });
  }, []);

  useLayoutEffect(() => {
    const action = surfaceMotionAction(mounted, exiting, contentNode !== null);
    if (contentNode === null || action === "idle") {
      return;
    }
    const node = contentNode;
    node.inert = exiting;
    if (action === "exit") {
      animateMenuOut(node);
    } else {
      animateMenuIn(node, side);
    }
    return () => {
      cancelMotion(node);
    };
  }, [contentNode, mounted, exiting, side]);

  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) {
      return;
    }
    wasOpen.current = false;
    const action = selected.current;
    selected.current = null;
    // 菜单已经退出焦点陷阱（open=false）且内容 inert；先归位焦点，再执行动作。
    // 动作在退场同时执行，不等待退场时长；弹窗记住的焦点才是触发按钮/目录行而不是将卸掉的菜单项。
    if (pointerMode) {
      onClosed?.();
    } else {
      trigger.current?.focus();
    }
    if (action !== null) {
      action();
    }
  }, [open, pointerMode, onClosed]);

  function handleOpenChange(next: boolean): void {
    if (next) {
      wasOpen.current = true;
    }
    if (pointerMode) {
      onOpenChange?.(next);
    } else {
      setInnerOpen(next);
    }
  }

  return (
    <DropdownMenu.Root open={open} onOpenChange={handleOpenChange}>
      {pointerMode ? (
        <DropdownMenu.Trigger asChild>
          <span
            className="menu__anchor"
            aria-hidden="true"
            style={{ left: anchorPoint?.x ?? 0, top: anchorPoint?.y ?? 0 }}
          />
        </DropdownMenu.Trigger>
      ) : (
        <DropdownMenu.Trigger asChild>
          <IconButton ref={trigger} label={label} className={className} disabled={disabled}>
            {triggerContent ?? <Icon name="more" size={16} />}
          </IconButton>
        </DropdownMenu.Trigger>
      )}
      {mounted ? (
        <DropdownMenu.Portal forceMount>
          <DropdownMenu.Content
            ref={attachContent}
            forceMount
            className={["menu", contentClassName].filter(Boolean).join(" ")}
            sideOffset={pointerMode ? 0 : 6}
            side={side}
            align={align}
            collisionPadding={8}
            data-exiting={exiting ? "true" : undefined}
            aria-label={pointerMode ? label : undefined}
            {...(pointerMode ? { "aria-labelledby": undefined } : {})}
            onScroll={(event) => syncScrollFade(event.currentTarget)}
            onCloseAutoFocus={(event) => {
              // 焦点归位与后续动作在关闭提交后的 effect 里立即做，不受退场时长影响；
              // 这里阻止 Radix 在退场卸载时再抢一次焦点。
              event.preventDefault();
            }}
          >
            {title === undefined || title === "" ? null : (
              <DropdownMenu.Label className="menu__title">{title}</DropdownMenu.Label>
            )}
            {items.map((item, index) => (
              <Fragment key={`${item.id ?? item.label}:${index}`}>
                {item.groupStart === true && index > 0 ? (
                  <DropdownMenu.Separator className="menu__separator" />
                ) : null}
                {item.checkable === true ? (
                  <DropdownMenu.CheckboxItem
                    className="menu__item"
                    checked={item.active === true}
                    disabled={item.disabled}
                    title={item.title}
                    data-active={item.active === true ? "true" : undefined}
                    data-current={item.current === true ? "true" : undefined}
                    aria-current={item.current === true ? "true" : undefined}
                    onSelect={(event) => {
                      // 开关项不收起菜单：连续点几个固定标签时不用反复重开。
                      event.preventDefault();
                      item.onSelect();
                    }}
                  >
                    <MenuIcon name={item.icon} reserve={iconSlot} />
                    <span className="menu__label">{item.label}</span>
                    {item.shortcut === undefined || item.shortcut === "" ? null : (
                      <span className="menu__shortcut">{item.shortcut}</span>
                    )}
                  </DropdownMenu.CheckboxItem>
                ) : (
                  <DropdownMenu.Item
                    className="menu__item"
                    disabled={item.disabled}
                    title={item.title}
                    data-active={item.active === true ? "true" : undefined}
                    aria-current={item.active === true ? "true" : undefined}
                    onSelect={() => {
                      selected.current = item.onSelect;
                    }}
                  >
                    <MenuIcon name={item.icon} reserve={iconSlot} />
                    <span className="menu__label">{item.label}</span>
                    {item.shortcut === undefined || item.shortcut === "" ? null : (
                      <span className="menu__shortcut">{item.shortcut}</span>
                    )}
                  </DropdownMenu.Item>
                )}
              </Fragment>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      ) : null}
    </DropdownMenu.Root>
  );
}
