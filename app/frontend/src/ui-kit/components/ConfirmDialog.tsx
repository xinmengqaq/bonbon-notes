import * as AlertDialog from "@radix-ui/react-alert-dialog";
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
  if (!open) {
    return null;
  }

  return (
    <AlertDialog.Root open>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="confirm__scrim" />
        <AlertDialog.Content
          className="confirm"
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            onCancel();
          }}
        >
          <AlertDialog.Title className="confirm__title">{title}</AlertDialog.Title>
          {description === undefined ? null : (
            <AlertDialog.Description className="confirm__text">{description}</AlertDialog.Description>
          )}
          <div className="confirm__actions">
            {cancelLabel === undefined ? null : (
              <AlertDialog.Cancel asChild>
                <Button variant="secondary" onClick={onCancel}>
                  {cancelLabel}
                </Button>
              </AlertDialog.Cancel>
            )}
            {alternateAction === undefined ? null : (
              <AlertDialog.Action asChild>
                <Button
                  variant={alternateAction.danger === true ? "danger" : "secondary"}
                  onClick={alternateAction.onClick}
                >
                  {alternateAction.label}
                </Button>
              </AlertDialog.Action>
            )}
            <AlertDialog.Action asChild>
              <Button variant={danger ? "danger" : "primary"} onClick={onConfirm}>
                {confirmLabel}
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
