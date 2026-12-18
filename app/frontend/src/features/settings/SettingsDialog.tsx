import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import {
  BrandMark,
  Button,
  Select,
  ConfirmDialog,
  Dialog,
  Icon,
  IconButton,
  InlineNotice,
  animateNotice,
  animateOptionCard,
  animatePanelSwitch,
  animateSettingsEnter,
} from "../../ui-kit/index.ts";
import { fontGroups, type FontStore } from "./fonts.ts";
import { SETTINGS_TRIGGER_ID } from "./SettingsButton.tsx";
import type { SettingsState, SettingsStore, SettingsTab } from "./store.ts";
import type {
  AppearanceState,
  AppearanceStore,
  CodeBlockMode,
  Theme,
} from "./appearance.ts";
import { APP_VERSION, downloadPercent, formatPlatform } from "./update.ts";
import "./settings.css";

export interface SettingsDialogProps {
  store: SettingsStore;
  fonts: FontStore;
  appearance: AppearanceStore;
  /** 当前工作区完整路径；来自 boot store 的 ready 视图。 */
  rootPath: string;
  /** 待恢复库根入口；由组合根从 boot 模块注入，设置自身不持有待恢复状态。 */
  pendingRecovery?: ReactNode;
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

const CODE_BLOCK_OPTIONS: readonly { id: CodeBlockMode; label: string }[] = [
  { id: "compact", label: "收紧" },
  { id: "full", label: "全开" },
];

/** 设置弹窗：左侧分类，右侧内容；关闭后焦点由 Radix 还给齿轮按钮。 */
export function SettingsDialog({
  store,
  fonts,
  appearance,
  rootPath,
  pendingRecovery,
}: SettingsDialogProps) {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const appearanceState = useSyncExternalStore(
    appearance.subscribe,
    appearance.get,
    appearance.get,
  );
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
    appearanceState.error,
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
                fonts={fonts}
                state={appearanceState}
                onSelectTheme={(next) => {
                  void appearance.selectTheme(next);
                }}
                onSelectCodeBlock={(next) => {
                  void appearance.selectCodeBlock(next);
                }}
              />
            ) : null}
            {state.tab === "workspace" ? (
              <WorkspacePane
                state={state}
                rootPath={rootPath}
                recovery={pendingRecovery}
                onChange={() => void store.changeWorkspace()}
                onUnbind={() => store.requestUnbind()}
              />
            ) : null}
            {state.tab === "about" ? (
              <AboutPane
                state={state}
                onCheck={() => void store.checkUpdate()}
                onDownload={() => void store.downloadUpdate()}
                onOpenInstaller={() => void store.openInstaller()}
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
  fonts,
  state,
  onSelectTheme,
  onSelectCodeBlock,
}: {
  fonts: FontStore;
  state: AppearanceState;
  onSelectTheme: (theme: Theme) => void;
  onSelectCodeBlock: (mode: CodeBlockMode) => void;
}) {
  return (
    <div className="settings-pane">
      <fieldset className="settings-group">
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
                      animateOptionCard(card);
                    }
                    onSelectTheme(option.id);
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
      </fieldset>
      <FontOptions store={fonts} />
      <div className="settings-row">
        <span className="settings__label" id="settings-code-block-label">
          代码块
        </span>
        <div
          className="code-options"
          role="radiogroup"
          aria-labelledby="settings-code-block-label"
        >
          {CODE_BLOCK_OPTIONS.map((option) => {
            const on = state.codeBlock === option.id;
            return (
              <label
                key={option.id}
                className={on ? "code-option code-option--on" : "code-option"}
              >
                <input
                  className="code-option__input"
                  type="radio"
                  name="settings-code-block"
                  value={option.id}
                  checked={on}
                  onChange={(event) => {
                    const card = event.currentTarget.closest<HTMLElement>(".code-option");
                    if (card !== null) {
                      animateOptionCard(card);
                    }
                    onSelectCodeBlock(option.id);
                  }}
                />
                <span className="code-option__mark" aria-hidden="true" />
                <span className="code-option__name">{option.label}</span>
              </label>
            );
          })}
        </div>
      </div>
      {state.error === null ? null : (
        <div data-motion-feedback>
          <InlineNotice tone="danger">{state.error}</InlineNotice>
        </div>
      )}
    </div>
  );
}

function WorkspacePane({
  state,
  rootPath,
  recovery,
  onChange,
  onUnbind,
}: {
  state: SettingsState;
  rootPath: string;
  recovery?: ReactNode;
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
        <div data-motion-feedback>
          <InlineNotice tone="danger">{state.workspaceError}</InlineNotice>
        </div>
      )}
      {recovery === undefined || recovery === null ? null : (
        <div className="settings__recovery">{recovery}</div>
      )}
    </div>
  );
}

function AboutPane({
  state,
  onCheck,
  onDownload,
  onOpenInstaller,
  onOpen,
}: {
  state: SettingsState;
  onCheck: () => void;
  onDownload: () => void;
  onOpenInstaller: () => void;
  onOpen: (url: string) => void;
}) {
  const update = state.update;
  const available = update.status === "available" ? update : null;
  const checking = update.status === "checking";
  const download = state.download;
  const downloading = download.status === "downloading" ? download : null;
  const downloaded = download.status === "done" ? download : null;
  const downloadFailed = download.status === "failed" ? download : null;
  const percent = downloading === null ? 0 : downloadPercent(downloading.received, downloading.total);
  return (
    <div className="settings-pane settings-pane--about">
      <div className="about__brand">
        <BrandMark size={46} />
        <div className="about__identity">
          <p className="about__name">糖纸</p>
          <p className="about__version">v{APP_VERSION}</p>
          {state.platform === null ? null : (
            <p className="about__platform">{formatPlatform(state.platform)}</p>
          )}
        </div>
      </div>

      <div className="about__update" data-motion-feedback>
        <Button
          variant="secondary"
          disabled={state.repoUrl === "" || checking || downloading !== null}
          onClick={onCheck}
        >
          {checking ? "正在检查…" : "检查更新"}
        </Button>
        {update.status === "latest" ? <InlineNotice tone="ok">已是最新</InlineNotice> : null}
        {available === null ? null : (
          <div className="about__found">
            <InlineNotice tone="info">发现新版本 v{available.version}</InlineNotice>
            <div className="about__actions">
              {available.installer === null || downloaded !== null ? null : (
                <Button variant="primary" disabled={downloading !== null} onClick={onDownload}>
                  {downloading === null ? "下载新版本" : "正在下载…"}
                </Button>
              )}
              {downloaded === null ? null : (
                <Button variant="primary" onClick={onOpenInstaller}>
                  打开安装包
                </Button>
              )}
              <Button variant="secondary" onClick={() => onOpen(available.url)}>
                查看发布页
              </Button>
            </div>
            {downloading === null ? null : (
              <div className="about__download">
                <div
                  className="update-progress"
                  role="progressbar"
                  aria-label="正在下载安装包"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={downloading.total > 0 ? percent : undefined}
                >
                  {downloading.total > 0 ? (
                    <span
                      className="update-progress__fill"
                      style={{ width: `${percent}%` }}
                    />
                  ) : (
                    <span className="update-progress__fill update-progress__fill--indeterminate motion-indeterminate" />
                  )}
                </div>
                <p className="about__download-text">
                  {downloading.total > 0 ? `${percent}%` : "正在下载…"}
                  {downloading.source === "direct" ? " · GitHub 直链" : ""}
                </p>
              </div>
            )}
            {downloaded === null ? null : (
              <InlineNotice tone="ok">下载完成：{downloaded.fileName}</InlineNotice>
            )}
            {downloadFailed === null ? null : (
              <InlineNotice tone="danger">{downloadFailed.message}</InlineNotice>
            )}
          </div>
        )}
        {update.status === "failed" ? (
          <InlineNotice tone="danger">{update.message}</InlineNotice>
        ) : null}
      </div>

      {state.linkError === null ? null : (
        <div data-motion-feedback>
          <InlineNotice tone="danger">{state.linkError}</InlineNotice>
        </div>
      )}
    </div>
  );
}

function FontOptions({ store }: { store: FontStore }) {
  const { fonts, ready, error } = useSyncExternalStore(store.subscribe, store.get);
  useEffect(() => { void store.load(); }, [store]);
  return (
    <>
      {fontGroups.map(({ key, label, choices }) => (
        <div key={key} className="settings-row settings-font-row">
          <label className="settings__label" htmlFor={`font-${key}`}>{label}</label>
          <Select
            id={`font-${key}`}
            value={fonts[key]}
            data-font-preview={fonts[key]}
            disabled={!ready}
            onChange={(event) => void store.select(key, event.currentTarget.value)}
          >
            {Object.entries(choices).map(([value, name]) => (
              <option key={value} value={value} data-font-preview={value}>{name}</option>
            ))}
          </Select>
        </div>
      ))}
      {error && (
        <div className="settings-row">
          <InlineNotice tone="danger">{error}</InlineNotice>
          <Button variant="ghost" onClick={() => void store.load()}>重新读取</Button>
        </div>
      )}
    </>
  );
}
