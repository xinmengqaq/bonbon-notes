import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import {
  BrandMark,
  Button,
  ConfirmDialog,
  Dialog,
  Icon,
  IconButton,
  animateNotice,
  animatePanelSwitch,
  animateSettingsEnter,
  animateThemeCard,
} from "../../ui-kit/index.ts";
import { SETTINGS_TRIGGER_ID } from "./SettingsButton.tsx";
import type { SettingsState, SettingsStore, SettingsTab } from "./store.ts";
import type { Theme, ThemeState, ThemeStore } from "./theme.ts";
import { APP_VERSION } from "./update.ts";
import "./settings.css";

export interface SettingsDialogProps {
  store: SettingsStore;
  theme: ThemeStore;
  /** 当前工作区完整路径；来自 boot store 的 ready 视图。 */
  rootPath: string;
}

const TABS: readonly { id: SettingsTab; label: string }[] = [
  { id: "appearance", label: "外观" },
  { id: "workspace", label: "工作区" },
  { id: "about", label: "关于" },
];

const THEME_OPTIONS: readonly { id: Theme; label: string }[] = [
  { id: "default", label: "暖黑白" },
  { id: "blossom", label: "粉白" },
];

/** 设置弹窗：左侧分类，右侧内容；关闭后焦点由 Radix 还给齿轮按钮。 */
export function SettingsDialog({ store, theme, rootPath }: SettingsDialogProps) {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const themeState = useSyncExternalStore(theme.subscribe, theme.get, theme.get);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  const openedBefore = useRef(false);
  const previousTab = useRef<SettingsTab>("appearance");
  const openRef = useRef(state.open);
  openRef.current = state.open;
  const attachSettings = useCallback((node: HTMLDivElement | null) => {
    settingsRef.current = node;
    // 内容随 Radix Portal 在布局阶段挂载；节点出现时再播内容入场，tab 依次落位。
    if (node !== null && openRef.current) {
      const tabs = [...node.querySelectorAll<HTMLElement>('[role="tab"]')];
      const panel = node.querySelector<HTMLElement>(".settings__panel");
      animateSettingsEnter(tabs, panel);
    }
  }, []);

  // Radix 的焦点归还依赖打开前的焦点元素；这里在关闭后明确还给齿轮，Esc/遮罩/关闭按钮一致。
  useEffect(() => {
    if (wasOpen.current && !state.open) {
      document.getElementById(SETTINGS_TRIGGER_ID)?.focus();
    }
    wasOpen.current = state.open;
  }, [state.open]);

  // 切页：左侧新选项轻弹、右侧面板滑动淡入；首次打开由 attachSettings 播入场。
  useLayoutEffect(() => {
    if (
      state.open &&
      openedBefore.current &&
      previousTab.current !== state.tab &&
      panelRef.current !== null
    ) {
      animatePanelSwitch(
        panelRef.current,
        document.getElementById(`settings-tab-${state.tab}`),
      );
    }
    openedBefore.current = state.open;
    previousTab.current = state.tab;
  }, [state.open, state.tab]);

  // 内联错误、工作区忙碌/结果与关于页检查状态变化时，让对应区块轻轻弹入。
  useLayoutEffect(() => {
    const root = panelRef.current;
    if (!state.open || root === null) {
      return;
    }
    for (const element of root.querySelectorAll<HTMLElement>("[data-motion-feedback]")) {
      animateNotice(element);
    }
  }, [
    state.open,
    state.workspaceBusy,
    state.workspaceError,
    state.linkError,
    state.update,
    themeState.error,
  ]);

  function moveTab(index: number, step: number): void {
    const next = TABS[(index + step + TABS.length) % TABS.length]!;
    store.setTab(next.id);
    document.getElementById(`settings-tab-${next.id}`)?.focus();
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      moveTab(index, 1);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      moveTab(index, -1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveTab(0, 0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveTab(TABS.length - 1, 0);
    }
  }

  return (
    <>
      <Dialog
        open={state.open}
        title="设置"
        size="wide"
        showClose
        animated
        onOpenChange={(open) => {
          if (!open) {
            store.close();
          }
        }}
      >
        <div className="settings" ref={attachSettings}>
          <div
            className="settings__nav"
            role="tablist"
            aria-label="设置分类"
            aria-orientation="vertical"
          >
            {TABS.map((tab, index) => {
              const on = state.tab === tab.id;
              return (
                <button
                  key={tab.id}
                  id={`settings-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  aria-controls={`settings-panel-${tab.id}`}
                  tabIndex={on ? 0 : -1}
                  className={on ? "settings__tab settings__tab--on" : "settings__tab"}
                  onClick={() => store.setTab(tab.id)}
                  onKeyDown={(event) => onTabKeyDown(event, index)}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div
            className="settings__panel"
            role="tabpanel"
            id={`settings-panel-${state.tab}`}
            aria-labelledby={`settings-tab-${state.tab}`}
            ref={panelRef}
          >
            {state.tab === "appearance" ? (
              <AppearancePane
                state={themeState}
                onSelect={(next) => {
                  void theme.select(next);
                }}
              />
            ) : null}
            {state.tab === "workspace" ? (
              <WorkspacePane
                state={state}
                rootPath={rootPath}
                onChange={() => void store.changeWorkspace()}
                onUnbind={() => store.requestUnbind()}
              />
            ) : null}
            {state.tab === "about" ? (
              <AboutPane
                state={state}
                onCheck={() => void store.checkUpdate()}
                onOpen={(url) => void store.openExternal(url)}
              />
            ) : null}
          </div>
        </div>
        {state.tab === "about" && state.repoUrl !== "" ? (
          <IconButton
            className="settings__github"
            label="GitHub 仓库"
            onClick={() => void store.openExternal(state.repoUrl)}
          >
            <Icon name="github" size={16} />
          </IconButton>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={state.open && state.confirmUnbind}
        title="解除工作区绑定？"
        description="不会删除文件夹里的笔记，之后可以再选一个文件夹。"
        confirmLabel="解除绑定"
        cancelLabel="取消"
        onConfirm={() => void store.unbindWorkspace()}
        onCancel={() => store.cancelUnbind()}
      />
    </>
  );
}

function AppearancePane({
  state,
  onSelect,
}: {
  state: ThemeState;
  onSelect: (theme: Theme) => void;
}) {
  return (
    <fieldset className="settings-pane">
      <legend className="settings__label">主题</legend>
      <div className="theme-options">
        {THEME_OPTIONS.map((option) => {
          const on = state.theme === option.id;
          return (
            <label
              key={option.id}
              className={on ? "theme-card theme-card--on" : "theme-card"}
            >
              <input
                className="theme-card__input"
                type="radio"
                name="settings-theme"
                value={option.id}
                checked={on}
                onChange={(event) => {
                  const card = event.currentTarget.closest<HTMLElement>(".theme-card");
                  if (card !== null) {
                    animateThemeCard(card);
                  }
                  onSelect(option.id);
                }}
              />
              <span className="theme-preview" data-theme={option.id} aria-hidden="true">
                <span className="theme-preview__sheet">
                  <span className="theme-preview__head">
                    <span className="theme-preview__brand" />
                    <span className="theme-preview__title" />
                  </span>
                  <span className="theme-preview__line" />
                  <span className="theme-preview__line theme-preview__line--short" />
                  <span className="theme-preview__pill" />
                </span>
              </span>
              <span className="theme-card__foot">
                <span className="theme-card__name">{option.label}</span>
                <span className="theme-card__mark" aria-hidden="true" />
              </span>
            </label>
          );
        })}
      </div>
      {state.error === null ? null : (
        <p className="settings__error" role="alert" data-motion-feedback>
          {state.error}
        </p>
      )}
    </fieldset>
  );
}

function WorkspacePane({
  state,
  rootPath,
  onChange,
  onUnbind,
}: {
  state: SettingsState;
  rootPath: string;
  onChange: () => void;
  onUnbind: () => void;
}) {
  const busy = state.workspaceBusy !== null;
  return (
    <div className="settings-pane">
      <p className="settings__label">当前工作区</p>
      <p className="settings__path">{rootPath}</p>
      <div className="settings__actions" data-motion-feedback>
        <Button variant="primary" disabled={busy} onClick={onChange}>
          {state.workspaceBusy === "change" ? "正在更换…" : "更换工作区"}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onUnbind}>
          {state.workspaceBusy === "unbind" ? "正在解除…" : "解除绑定"}
        </Button>
      </div>
      {state.workspaceError === null ? null : (
        <p className="settings__error" role="alert" data-motion-feedback>
          {state.workspaceError}
        </p>
      )}
    </div>
  );
}

function AboutPane({
  state,
  onCheck,
  onOpen,
}: {
  state: SettingsState;
  onCheck: () => void;
  onOpen: (url: string) => void;
}) {
  const update = state.update;
  const available = update.status === "available" ? update : null;
  const checking = update.status === "checking";
  return (
    <div className="settings-pane settings-pane--about">
      <div className="about__brand">
        <BrandMark size={46} />
        <div className="about__identity">
          <p className="about__name">糖纸</p>
          <p className="about__version">v{APP_VERSION}</p>
        </div>
      </div>

      <div className="about__update" data-motion-feedback>
        <Button
          variant="secondary"
          disabled={state.repoUrl === "" || checking}
          onClick={onCheck}
        >
          {checking ? "正在检查…" : "检查更新"}
        </Button>
        {update.status === "latest" ? <p className="about__status">已是最新</p> : null}
        {available === null ? null : (
          <div className="about__found">
            <p className="about__status">发现新版本 v{available.version}</p>
            <Button variant="primary" onClick={() => onOpen(available.url)}>
              查看发布页
            </Button>
          </div>
        )}
        {update.status === "failed" ? (
          <p className="settings__error" role="alert">
            {update.message}
          </p>
        ) : null}
      </div>

      {state.linkError === null ? null : (
        <p className="settings__error" role="alert" data-motion-feedback>
          {state.linkError}
        </p>
      )}
    </div>
  );
}
