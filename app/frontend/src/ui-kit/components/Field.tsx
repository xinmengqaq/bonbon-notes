import type { InputHTMLAttributes } from "react";
import "./field.css";

export interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  /** 字段名；label 包住 input，点标签也能聚焦。 */
  label: string;
}

/** 带标签的单行输入，表单里一行一个。 */
export function Field({ label, className, ...rest }: FieldProps) {
  const classes = ["field__input", className].filter(Boolean).join(" ");
  return (
    <label className="field">
      <span className="field__label">{label}</span>
      <input className={classes} {...rest} />
    </label>
  );
}
