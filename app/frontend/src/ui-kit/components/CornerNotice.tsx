import type { ComponentPropsWithRef } from "react";
import { Icon } from "../icons.ts";
import { Button } from "./Button.tsx";
import { IconButton } from "./IconButton.tsx";
import "./corner-notice.css";

export interface CornerNoticeProps extends Omit<ComponentPropsWithRef<"div">, "children"> {
  message: string;
  actionLabel: string;
  onAction: () => void;
  onClose: () => void;
}

/** 右上角短提示：不抢焦点、不拦操作；计时、暂停与业务内容由调用方负责。 */
export function CornerNotice({
  message,
  actionLabel,
  onAction,
  onClose,
  className,
  ref,
  ...rest
}: CornerNoticeProps) {
  const classes = ["corner-notice", className].filter(Boolean).join(" ");
  return (
    <div ref={ref} className={classes} role="status" aria-live="polite" {...rest}>
      <span className="corner-notice__message">{message}</span>
      <Button variant="ghost" className="corner-notice__action" onClick={onAction}>
        {actionLabel}
      </Button>
      <IconButton className="corner-notice__close" label="关闭" tooltip={false} onClick={onClose}>
        <Icon name="close" size={13} />
      </IconButton>
    </div>
  );
}
