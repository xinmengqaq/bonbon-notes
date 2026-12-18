import { useEffect, useState, useSyncExternalStore } from "react";
import { Button, ConfirmDialog, Dialog, InlineNotice } from "../../ui-kit/index.ts";
import type { AutosaveStore } from "./store.ts";
import "./autosave.css";

type ConfirmKind = "reload" | "discard";

/** 保存失败的处理框：按失败类型给出出口，关闭只表示已看见，不表示已保存或已放弃。 */
export function SaveFailureDialog({ store }: { store: AutosaveStore }) {
  const failure = useSyncExternalStore(store.subscribe, store.failure, store.failure);
  // 重试后后端还在 flush，关窗框会短暂收起；这时不能让失败框插进来闪一下。
  const closing = useSyncExternalStore(
    store.subscribe,
    store.closeInProgress,
    store.closeInProgress,
  );
  const [confirm, setConfirm] = useState<{ key: string; kind: ConfirmKind } | null>(null);
  const key = failure?.key ?? null;
  const phase = useSyncExternalStore(
    store.subscribe,
    () => (key === null ? null : store.phaseOf(key)),
    () => (key === null ? null : store.phaseOf(key)),
  );
  const open = failure !== null && !closing;
  const pending = failure?.pendingAction ?? null;
  const busy = pending !== null;
  const retrying = phase === "saving";
  const conflict = failure?.kind === "external" || failure?.kind === "missing";

  // 提示换一条或进入关窗流程时收起确认框，避免把旧确认套到另一篇笔记上。
  useEffect(() => {
    setConfirm(null);
  }, [key, closing]);

  const asking =
    open && failure !== null && confirm !== null && confirm.key === failure.key
      ? confirm.kind
      : null;

  function dismiss(): void {
    if (failure !== null) {
      store.dismiss(failure.key);
    }
  }

  function locate(): void {
    if (failure === null) {
      return;
    }
    if (store.locate(failure.key)) {
      store.dismiss(failure.key);
    }
  }

  function ask(kind: ConfirmKind): void {
    if (failure !== null) {
      setConfirm({ key: failure.key, kind });
    }
  }

  return (
    <>
      <Dialog
        open={open}
        title={failure === null ? "保存失败" : `《${failure.title}》存不进去`}
        showClose={!busy}
        onOpenChange={(next) => {
          if (!next) {
            dismiss();
          }
        }}
      >
        {failure === null ? null : (
          <div className="save-failure">
            <p className="save-failure__message">{failure.message}</p>
            {failure.actionError === null ? null : (
              <InlineNotice tone="danger" animate>
                {failure.actionError}
              </InlineNotice>
            )}
            {conflict ? (
              <div className="save-failure__footer">
                <div className="save-failure__row save-failure__row--split">
                  <Button variant="ghost" disabled={busy} onClick={locate}>
                    打开草稿
                  </Button>
                  <Button variant="secondary" disabled={busy} onClick={dismiss}>
                    关闭
                  </Button>
                </div>
                <div className="save-failure__group">
                  <Button
                    variant="danger"
                    disabled={busy}
                    onClick={() => ask("discard")}
                  >
                    放弃本地修改
                  </Button>
                  {failure.kind === "external" ? (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      aria-busy={pending === "reload" ? true : undefined}
                      onClick={() => ask("reload")}
                    >
                      {pending === "reload" ? "读取中…" : "重新读取磁盘"}
                    </Button>
                  ) : null}
                  <Button
                    variant="primary"
                    disabled={busy}
                    aria-busy={pending === "saveAs" ? true : undefined}
                    onClick={() => void store.saveAs(failure.key)}
                  >
                    {pending === "saveAs" ? "另存中…" : "另存为新笔记"}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="save-failure__row">
                <Button variant="ghost" disabled={busy} onClick={locate}>
                  打开草稿
                </Button>
                <div className="save-failure__group">
                  <Button variant="secondary" disabled={busy} onClick={dismiss}>
                    关闭
                  </Button>
                  <Button
                    variant="primary"
                    disabled={retrying}
                    aria-busy={retrying ? true : undefined}
                    onClick={() => store.retry(failure.key)}
                  >
                    {retrying ? "重试中…" : "重试"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </Dialog>
      <ConfirmDialog
        open={asking !== null}
        title={
          asking === "reload"
            ? `重新读取《${failure?.title ?? ""}》？`
            : `放弃《${failure?.title ?? ""}》的本地修改？`
        }
        description={
          asking === "reload"
            ? "本地修改会被磁盘上的版本替换，不能恢复。"
            : "本地草稿会被丢弃，不能恢复。"
        }
        confirmLabel={asking === "reload" ? "重新读取磁盘" : "放弃本地修改"}
        cancelLabel="取消"
        danger
        onConfirm={() => {
          if (failure === null || asking === null) {
            return;
          }
          const target = failure.key;
          const action = asking;
          setConfirm(null);
          if (action === "reload") {
            void store.reload(target);
          } else {
            store.discard(target);
          }
        }}
        onCancel={() => setConfirm(null)}
      />
    </>
  );
}
