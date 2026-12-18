import { Button, InlineNotice } from "../../ui-kit/index.ts";
import { messageOf } from "../../shared/errors.ts";
import "./boot.css";

export interface PendingRecoveryError {
  path: string;
  message: string;
}

export interface PendingRecoveryPanelProps {
  /** 后端确认的待恢复库根路径；只有 pendingKnown 为真时可信。 */
  pending: readonly string[];
  /** false 表示列表读取失败/未知，不能伪装成空列表。 */
  pendingKnown: boolean;
  /** 正在重试的路径；对应项按钮禁用，其他路径仍可重试。 */
  retrying: readonly string[];
  /** 按路径绑定的重试失败信息；列表刷新为空后不残留显示。 */
  errors: readonly PendingRecoveryError[];
  /** 刷新 BootState 失败时的用户提示；成功或新动作后清空。 */
  refreshError?: string | null;
  /** 重试某一个待恢复库根；不切换当前工作区。 */
  onRetry: (path: string) => void;
  className?: string;
}

/** 待恢复库根的共享入口：启动页与设置工作区页共用同一份状态与重试动作。 */
export function PendingRecoveryPanel({
  pending,
  pendingKnown,
  retrying,
  errors,
  refreshError = null,
  onRetry,
  className,
}: PendingRecoveryPanelProps) {
  const classes = className === undefined ? "recovery" : `recovery ${className}`;
  const refreshFailure =
    refreshError === null || refreshError === "" ? null : (
      <InlineNotice tone="danger" animate className="recovery__error">
        {refreshError}
      </InlineNotice>
    );

  // 列表读取失败时不伪造可重试项，沿用现有不可用提示说明无法确认待恢复状态。
  if (!pendingKnown) {
    return (
      <section className={classes} aria-label="待恢复的库根">
        <p className="recovery__title">待恢复的库根</p>
        {refreshFailure}
        <InlineNotice tone="danger">{messageOf(2008)}</InlineNotice>
      </section>
    );
  }

  if (pending.length === 0) {
    if (refreshFailure === null) {
      return null;
    }
    return (
      <section className={classes} aria-label="待恢复的库根">
        <p className="recovery__title">待恢复的库根</p>
        {refreshFailure}
      </section>
    );
  }

  return (
    <section className={classes} aria-label="待恢复的库根">
      <p className="recovery__title">待恢复的库根</p>
      {refreshFailure}
      <ul className="recovery__list">
        {pending.map((path) => {
          const busy = retrying.includes(path);
          const failures = errors.filter((item) => item.path === path);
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
              {failures.map((failure, index) => (
                <InlineNotice
                  key={`${failure.path}-${index}`}
                  tone="danger"
                  animate
                  className="recovery__error"
                >
                  {failure.message}
                </InlineNotice>
              ))}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
