import * as AlertDialog from "@radix-ui/react-alert-dialog";
import { useLayoutEffect, useRef, useState } from "react";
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
}

interface ConfirmView {
  title: string;
  description: string | undefined;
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
  confirmLabel,
  cancelLabel,
  alternateAction,
  danger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const overlay = useRef<HTMLDivElement | null>(null);
  // Radix Portal 在下一帧才挂载内容；用节点状态做触发信号，节点出现后入场只播一次。
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const snapshot = useRef<ConfirmView | null>(null);
  const { mounted, exiting } = useMotionPresence(open, "dialog");
  if (open) {
    snapshot.current = {
      title,
      description,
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
          className="confirm"
          data-exiting={exiting ? "true" : undefined}
          inert={exiting || undefined}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            if (open) {
              view.onCancel();
            }
          }}
        >
          <AlertDialog.Title className="confirm__title">{view.title}</AlertDialog.Title>
          {view.description === undefined ? null : (
            <AlertDialog.Description className="confirm__text">
              {view.description}
            </AlertDialog.Description>
          )}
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
