import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { CornerNotice, animateNotice } from "../../ui-kit/index.ts";
import type { SettingsStore } from "./store.ts";
import { UPDATE_NOTICE_DURATION_MS } from "./update.ts";

/** 启动发现新版本时的右上角短提示；悬停或键盘聚焦时暂停自动收起。 */
export function UpdateNotice({ store }: { store: SettingsStore }) {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const notice = state.notice;
  const [paused, setPaused] = useState(false);
  const element = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (notice !== null && element.current !== null) {
      animateNotice(element.current);
    }
  }, [notice]);

  useEffect(() => {
    if (notice === null || paused) {
      return;
    }
    const timer = window.setTimeout(() => {
      store.dismissUpdateNotice();
    }, UPDATE_NOTICE_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [notice, paused, store]);

  if (notice === null) {
    return null;
  }

  return (
    <CornerNotice
      ref={element}
      message={`发现新版本 v${notice.version}`}
      actionLabel="查看"
      onAction={() => store.openUpdateFromNotice()}
      onClose={() => store.dismissUpdateNotice()}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
          setPaused(false);
        }
      }}
    />
  );
}
