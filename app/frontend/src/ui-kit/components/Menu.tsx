import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../icons.ts";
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
  label: string;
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
}

export interface MenuProps {
  /** 触发按钮没有文字，读屏和悬停靠这一句。 */
  label: string;
  items: MenuItem[];
  /** 只用来定位触发按钮。 */
  className?: string;
  /** 加在菜单面板上的变体类，用来改宽度、换行或滚动。 */
  contentClassName?: string;
  /** 面板与触发按钮的对齐方式；默认左对齐。 */
  align?: "start" | "center" | "end";
  /** 面板开在触发按钮的哪一侧；默认下方。 */
  side?: "top" | "right" | "bottom" | "left";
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

/** 图标按钮加下拉项；键盘导航、边缘吸附和收起都交给 Radix。 */
export function Menu({
  label,
  items,
  className,
  contentClassName,
  align = "start",
  side = "bottom",
}: MenuProps) {
  const [open, setOpen] = useState(false);
  const { mounted, exiting } = useMotionPresence(open, "menu");
  const trigger = useRef<HTMLButtonElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  /** 选中普通项后要执行的动作；等菜单关闭提交且焦点先归位后再调，不等待退场动画。 */
  const selected = useRef<(() => void) | null>(null);
  const wasOpen = useRef(false);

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
    if (open || !wasOpen.current) {
      return;
    }
    wasOpen.current = false;
    const action = selected.current;
    selected.current = null;
    // 菜单已经退出焦点陷阱（open=false）且内容 inert；先归位触发按钮，再执行动作。
    // 动作在退场同时执行，不等待退场时长；弹窗记住的焦点才是触发按钮而不是将卸掉的菜单项。
    trigger.current?.focus();
    if (action !== null) {
      action();
    }
  }, [open]);

  function handleOpenChange(next: boolean): void {
    if (next) {
      wasOpen.current = true;
    }
    setOpen(next);
  }

  return (
    <DropdownMenu.Root open={open} onOpenChange={handleOpenChange}>
      <DropdownMenu.Trigger asChild>
        <IconButton ref={trigger} label={label} className={className}>
          <Icon name="more" size={16} />
        </IconButton>
      </DropdownMenu.Trigger>
      {mounted ? (
        <DropdownMenu.Portal forceMount>
          <DropdownMenu.Content
            ref={attachContent}
            forceMount
            className={["menu", contentClassName].filter(Boolean).join(" ")}
            sideOffset={6}
            side={side}
            align={align}
            collisionPadding={8}
            data-exiting={exiting ? "true" : undefined}
            onScroll={(event) => syncScrollFade(event.currentTarget)}
            onCloseAutoFocus={(event) => {
              // 焦点归位与后续动作在关闭提交后的 effect 里立即做，不受退场时长影响；
              // 这里阻止 Radix 在退场卸载时再抢一次焦点。
              event.preventDefault();
            }}
          >
            {items.map((item) =>
              item.checkable === true ? (
                <DropdownMenu.CheckboxItem
                  key={item.label}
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
                  {item.label}
                </DropdownMenu.CheckboxItem>
              ) : (
                <DropdownMenu.Item
                  key={item.label}
                  className="menu__item"
                  disabled={item.disabled}
                  title={item.title}
                  data-active={item.active === true ? "true" : undefined}
                  aria-current={item.active === true ? "true" : undefined}
                  onSelect={() => {
                    selected.current = item.onSelect;
                  }}
                >
                  {item.label}
                </DropdownMenu.Item>
              ),
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      ) : null}
    </DropdownMenu.Root>
  );
}
