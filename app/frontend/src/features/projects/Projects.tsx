import { useState, useSyncExternalStore, type ReactNode } from "react";
import type { Project } from "../../shared/types.ts";
import { Button, ConfirmDialog, Dialog, Field, Icon, InlineNotice, Menu } from "../../ui-kit/index.ts";
import { projectName, type ProjectStore } from "./store.ts";
import "./projects.css";

interface Props {
  store: ProjectStore;
  root: string | null;
  gen: number;
  open: (project?: Project) => void;
  close: () => void;
  recovery?: ReactNode;
}

export function Projects({ store, root, gen, open, close, recovery }: Props) {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const current = projectName(state.items, root);
  const [name, setName] = useState("");
  const busy = store.busy();
  const { prompt } = state;
  const cancel = () => store.prompt(null);
  const list = (
    <div className="projects" aria-busy={busy}>
      {root && !current && !state.loading && (
        <InlineNotice tone="warn" className="projects__unregistered">
          <span>当前库尚未登记到项目列表</span>
          <Button variant="ghost" disabled={busy} onClick={() => void store.load(gen)}>
            登记当前项目
          </Button>
        </InlineNotice>
      )}
      <div className="projects__list">
        {state.items.map((item) => (
          <div key={item.id} className="projects__row" data-current={item === current}>
            <Button variant="ghost" className="projects__open" title={item.path}
              disabled={busy || item === current} onClick={() => open(item)}>
              <Icon name={item === current ? "folderOpen" : "folder"} size={16} />
              <span className="projects__text">
                <span>{item.name}</span>
                <span className="projects__path">{item.path}</span>
              </span>
              {item === current ? "当前" : item.pinned ? "已固定" : null}
            </Button>
            <Menu label={`管理 ${item.name}`} disabled={busy} align="end" items={[
              { label: item.pinned ? "取消固定" : "固定到顶部", onSelect: () => void store.edit("pin", item) },
              { label: "重命名", onSelect: () => { setName(item.name); store.prompt({ kind: "rename", project: item }); } },
              { label: "在文件夹中显示", onSelect: () => void store.edit("show", item) },
              { label: "重新选择位置", disabled: item === current, onSelect: () => void store.edit("relocate", item) },
              { label: "从列表移除", groupStart: true, disabled: item === current,
                onSelect: () => store.prompt({ kind: "remove", project: item }) },
            ]} />
          </div>
        ))}
      </div>
      <div className="projects__actions">
        {root && <Button variant="ghost" disabled={busy} onClick={() => store.prompt({ kind: "close" })}>关闭当前项目</Button>}
        <Button variant="primary" disabled={busy} onClick={() => open()}>添加项目</Button>
      </div>
      {recovery}
    </div>
  );

  return (
    <>
      {root === null ? list : (
        <>
          <Menu className="projects-trigger" label={`切换项目：${current?.name ?? root}`}
            contentClassName="projects-menu" align="start" disabled={busy}
            triggerContent={<>
              <Icon name="folderOpen" size={16} />
              <span title={root}>{current?.name ?? root}</span>
              <Icon name="chevron" size={14} />
            </>}
            items={[
              ...state.items.map((item) => ({
                id: item.id, label: item.name, title: item.path, active: item === current,
                disabled: item === current, onSelect: () => open(item),
              })),
              { label: "添加项目", icon: "plus", groupStart: true, onSelect: () => open() },
              { label: "管理项目", icon: "folder", onSelect: () => store.manage(true) },
            ]} />
          <Dialog open={state.manager} title="管理项目" showClose onOpenChange={store.manage}>
            {list}
          </Dialog>
        </>
      )}
      <Dialog open={prompt?.kind === "rename"} title="重命名项目" showClose onOpenChange={cancel}>
        <form className="projects" onSubmit={(event) => {
          event.preventDefault();
          if (prompt?.kind === "rename" && name.trim()) void store.edit("rename", prompt.project, name);
        }}>
          <Field label="显示名称" value={name} onChange={(event) => setName(event.target.value)} />
          <div className="projects__actions">
            <Button variant="ghost" type="button" onClick={cancel}>取消</Button>
            <Button variant="primary" type="submit" disabled={!name.trim()}>保存</Button>
          </div>
        </form>
      </Dialog>
      <ConfirmDialog open={prompt?.kind === "remove"} title="从列表移除项目？"
        description={prompt?.kind === "remove" ? `${prompt.project.name} 的文件夹和笔记不会被删除。` : undefined}
        confirmLabel="移除" cancelLabel="取消" onCancel={cancel}
        onConfirm={() => { if (prompt?.kind === "remove") void store.edit("remove", prompt.project); }} />
      <ConfirmDialog open={prompt?.kind === "close"} title="关闭当前项目？"
        description="项目将保留在列表中。" confirmLabel="关闭项目" cancelLabel="取消"
        onCancel={cancel} onConfirm={close} />
    </>
  );
}
