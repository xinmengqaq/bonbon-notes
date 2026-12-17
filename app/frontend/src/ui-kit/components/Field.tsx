import type { InputHTMLAttributes } from "react";
import "./field.css";

export interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  /** 字段名；label 包住 input，点标签也能聚焦。 */
  label: string;
  /** 字段校验失败：只加错误视觉状态，不改变输入与提交。 */
  invalid?: boolean;
}

/** 带标签的单行输入，表单里一行一个。 */
export function Field({ label, className, invalid = false, ...rest }: FieldProps) {
  const classes = ["field__input", className].filter(Boolean).join(" ");
  const invalidValue = invalid ? true : rest["aria-invalid"];
  return (
    <label className="field">
      <span className="field__label">{label}</span>
      <input className={classes} {...rest} aria-invalid={invalidValue} />
    </label>
  );
}
