import { Button } from "../../ui-kit/index.ts";
import "./boot.css";

export interface PendingRecoveryPanelProps {
  /** 后端确认的待恢复库根路径；只有 pendingKnown 为真时可信。 */
  pending: readonly string[];
  /** false 表示列表读取失败/未知，不能伪装成空列表；此时不渲染可重试项。 */
  pendingKnown: boolean;
  /** 正在重试的路径；对应项按钮禁用，其他路径仍可重试。 */
  retrying: readonly string[];
  /** 重试某一个待恢复库根；不切换当前工作区。 */
  onRetry: (path: string) => void;
  className?: string;
}

/** 待恢复库根的共享入口：启动页与项目管理框共用同一份状态与重试动作。 */
export function PendingRecoveryPanel({
  pending,
  pendingKnown,
  retrying,
  onRetry,
  className,
}: PendingRecoveryPanelProps) {
  if (!pendingKnown || pending.length === 0) {
    return null;
  }
  const classes = className === undefined ? "recovery" : `recovery ${className}`;

  return (
    <section className={classes} aria-label="待恢复的库根">
      <p className="recovery__title">待恢复的库根</p>
      <ul className="recovery__list">
        {pending.map((path) => {
          const busy = retrying.includes(path);
          return (
            <li key={path} className="recovery__item">
              <div className="recovery__row">
                <span className="recovery__path">{path}</span>
                <Button
                  variant="secondary"
                  className="recovery__retry"
                  disabled={busy}
                  onClick={() => onRetry(path)}
                >
                  {busy ? "正在重试…" : "重试"}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
