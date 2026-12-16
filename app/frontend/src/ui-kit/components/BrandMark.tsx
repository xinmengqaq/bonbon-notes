import brandMascot from "../assets/brand-mascot.png";
import "./brand-mark.css";

export interface BrandMarkProps {
  /** 边长（px），默认 30。 */
  size?: number;
  /** 读屏名称；不传按纯装饰处理。 */
  title?: string;
  className?: string;
}

/** 产品图标：透明底 Q 版主体，背景色跟主题 token 走。 */
export function BrandMark({ size = 30, title, className }: BrandMarkProps) {
  const classes = ["brand-mark", className].filter(Boolean).join(" ");
  const label =
    title === undefined
      ? { "aria-hidden": true as const }
      : { role: "img" as const, "aria-label": title, title };

  return (
    <span className={classes} style={{ width: size, height: size }} {...label}>
      <img className="brand-mark__image" src={brandMascot} alt="" draggable={false} />
    </span>
  );
}
