import type { ComponentPropsWithRef } from "react";
import { Icon } from "../icons.ts";
import "./select.css";

/** 单选下拉框保留原生键盘导航与读屏操作。 */
export function Select({ children, className, ...props }: Omit<ComponentPropsWithRef<"select">, "multiple" | "size">) {
  return (
    <span className="ui-select">
      <select {...props} className={["ui-select__field", className].filter(Boolean).join(" ")}>
        {children}
      </select>
      <Icon name="chevron" size={14} />
    </span>
  );
}
