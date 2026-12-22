import * as AlertDialog from "@radix-ui/react-alert-dialog";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  animateDialogIn,
  animateDialogOut,
  cancelMotion,
  surfaceMotionAction,
  useMotionPresence,
} from "../motion.ts";
import { Button } from "./Button.tsx";
import "./confirm-dialog.css";

export interface ConfirmDialogAction {
  label: string;
  onClick: () => void;
  /** 危险动作：按钮换成危险色。 */
  danger?: boolean;
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  /**
   * 结构化说明内容（如 ConfirmSummary）：与 description 配合时 description 作为读屏文本，
   * details 只负责可见呈现；未传 description 时 details 自己承担可访问描述。
   */
  details?: ReactNode;
  confirmLabel: string;
  /** 不传时只画确认按钮（用来提示一件事），Esc 仍走 onCancel。 */
  cancelLabel?: string;
  /** 取消与确认之外的第三个动作，排在两者之间（如「仍然关闭」）。 */
  alternateAction?: ConfirmDialogAction;
  /** 危险动作：确认按钮换成危险色。 */
  danger?: boolean;
  /** 点确认要做的事；对话框自己不会关，调用方清掉状态才收起。 */
  onConfirm: () => void;
  /** 取消、Esc 都走这里。 */
  onCancel: () => void;
  /**
   * Radix 关闭时的默认回焦拦截；返回 true 表示调用方自行处理回焦并取消默认行为，
   * 返回 false 时沿用现有行为。
   */
  returnFocus?: () => boolean;
  /** 退场动画结束、内容真正卸载后回调一次；用于在对话框完全消失后再归还焦点。 */
  onClosed?: () => void;
}

interface ConfirmView {
  title: string;
  description: string | undefined;
  details: ReactNode;
  confirmLabel: string;
  cancelLabel: string | undefined;
  alternateAction: ConfirmDialogAction | undefined;
  danger: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** 需要用户做决定的确认框。关闭与否由 open 决定，按钮只回动作。 */
export function ConfirmDialog({
  open,
  title,
  description,
  details,
  confirmLabel,
  cancelLabel,
  alternateAction,
  danger = false,
  onConfirm,
  onCancel,
  returnFocus,
  onClosed,
}: ConfirmDialogProps) {
  const overlay = useRef<HTMLDivElement | null>(null);
  // Radix Portal 在下一帧才挂载内容；用节点状态做触发信号，节点出现后入场只播一次。
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const snapshot = useRef<ConfirmView | null>(null);
  const { mounted, exiting } = useMotionPresence(open, "dialog");
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const wasMountedRef = useRef(mounted);
  useEffect(() => {
    const wasMounted = wasMountedRef.current;
    wasMountedRef.current = mounted;
    if (wasMounted && !mounted) {
      onClosedRef.current?.();
    }
  }, [mounted]);
  if (open) {
    snapshot.current = {
      title,
      description,
      details,
      confirmLabel,
      cancelLabel,
      alternateAction,
      danger,
      onConfirm,
      onCancel,
    };
  }
  const view = open
    ? {
        title,
        description,
        details,
        confirmLabel,
        cancelLabel,
        alternateAction,
        danger,
        onConfirm,
        onCancel,
      }
    : snapshot.current;

  useLayoutEffect(() => {
    const action = surfaceMotionAction(mounted, exiting, contentNode !== null);
    if (contentNode === null || action === "idle") {
      return;
    }
    const node = contentNode;
    const scrim = overlay.current;
    node.inert = exiting;
    if (action === "exit") {
      animateDialogOut(node, scrim);
    } else {
      animateDialogIn(node, scrim);
    }
    return () => {
      cancelMotion(node);
      if (scrim !== null) {
        cancelMotion(scrim);
      }
    };
  }, [contentNode, mounted, exiting]);

  if (!mounted || view === null) {
    return null;
  }

  return (
    <AlertDialog.Root open={open}>
      <AlertDialog.Portal forceMount>
        <AlertDialog.Overlay
          ref={overlay}
          forceMount
          className="confirm__scrim"
          data-exiting={exiting ? "true" : undefined}
        />
        <AlertDialog.Content
          ref={setContentNode}
          forceMount
          className={view.details === undefined ? "confirm" : "confirm confirm--details"}
          data-exiting={exiting ? "true" : undefined}
          inert={exiting || undefined}
          onCloseAutoFocus={(event) => {
            if (returnFocus !== undefined && returnFocus()) {
              event.preventDefault();
            }
          }}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            if (open) {
              view.onCancel();
            }
          }}
        >
          <AlertDialog.Title className="confirm__title">{view.title}</AlertDialog.Title>
          <div className="confirm__body">
            {view.details !== undefined ? (
              view.description === undefined ? (
                <AlertDialog.Description asChild>
                  <div className="confirm__details">{view.details}</div>
                </AlertDialog.Description>
              ) : (
                <>
                  <AlertDialog.Description className="confirm__sr">
                    {view.description}
                  </AlertDialog.Description>
                  <div className="confirm__details" aria-hidden="true">
                    {view.details}
                  </div>
                </>
              )
            ) : view.description === undefined ? null : (
              <AlertDialog.Description className="confirm__text">
                {view.description}
              </AlertDialog.Description>
            )}
          </div>
          <div className="confirm__actions">
            {view.cancelLabel === undefined ? null : (
              <AlertDialog.Cancel asChild>
                <Button variant="secondary" onClick={view.onCancel}>
                  {view.cancelLabel}
                </Button>
              </AlertDialog.Cancel>
            )}
            {view.alternateAction === undefined ? null : (
              <AlertDialog.Action asChild>
                <Button
                  variant={view.alternateAction.danger === true ? "danger" : "secondary"}
                  onClick={view.alternateAction.onClick}
                >
                  {view.alternateAction.label}
                </Button>
              </AlertDialog.Action>
            )}
            <AlertDialog.Action asChild>
              <Button variant={view.danger ? "danger" : "primary"} onClick={view.onConfirm}>
                {view.confirmLabel}
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
