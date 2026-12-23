/*
 * 错误码 → 提示文字。码只有后端能赋；未知码必须有兜底，文案里不出现码和系统词。
 * 取消不算错误，到不了这里。
 */

const TEXT: Record<number, string | ((d: string) => string)> = {
  1001: "这篇笔记已经不在文件夹里了",
  1002: "给这一页起个名字",
  1003: (d) => `标题不能超过 ${d} 个字符`,
  1004: (d) => (d === "" ? "标签里有不能用的字符，改一下再试" : `标签不能超过 ${d} 个字符`),
  1005: "这个名字已经存在，换一个试试",
  1006: "文件夹里有无法核验的对象，整个文件夹没有删除",
  1007: "笔记里的图片引用没法安全处理，这次操作没有执行",
  2003: "读不到笔记文件夹，看看它还在不在原处",
  2004: "这篇笔记被别的程序改过，这次没有保存",
  2005: "磁盘空间不足，请清理后重试",
  2006: "这篇笔记的数据有问题，看看文件内容",
  2008: "这次操作没完成，也没法恢复到原来的状态，请检查磁盘后重启",
  3001: "这个格式的图片用不了，换一张 JPG、PNG、WebP 或 GIF",
  3003: "这张图片打不开，换一张试试",
  4003: "这个文件夹不能写入，换一个试试",
  4004: "这个设置用不了，换一个试试",
  4005: "无法读取项目列表，请检查 projects.json 后重试",
  4006: "项目信息已变化或无效，请刷新列表后重试",
  4007: "这个文件夹已在项目列表中",
  4008: "项目列表未能保存，请检查文件权限后重试",
  5002: "没法移进系统回收站，文件还在原处",
  5003: "没能用浏览器打开这个链接",
  5004: "安装包没能下载完，检查网络后再试",
  5005: "没能打开下载的安装包",
};

const FALLBACK = "出了点问题，请稍后再试";

export function messageOf(code: number | undefined, detail?: string): string {
  const text = code === undefined ? undefined : TEXT[code];
  if (text === undefined) {
    return FALLBACK;
  }
  return typeof text === "function" ? text(detail ?? "") : text;
}

function splitDetailPaths(detail: string): string[] {
  return detail
    .split(/\r?\n/)
    .map((path) => path.trim())
    .filter((path) => path !== "");
}

function restoreBlockedText(detail: string): string {
  const paths = splitDetailPaths(detail);
  if (paths.length === 0) {
    return "这次删除没完成，也没法恢复到原来的状态，请检查磁盘后再继续";
  }
  return `这次删除没能全部恢复：${paths.join("、")} 没能放回原处，还在系统回收站里。请检查磁盘后再继续`;
}

/*
 * 目录写操作的说辞与保存不同：2004/2007 说的是这次删除没发生，2008 必须带出 detail 里
 * 没能放回原处的相对路径。其余码沿用 messageOf，保存操作的现有文案不受影响。
 */
const DIRECTORY_TEXT: Record<number, string | ((d: string) => string)> = {
  1001: "选中的笔记已经不在原来的位置了",
  2004: "有的笔记被别的程序改过，这次没有删除，可以再试一次",
  2007: "这次删除没有完成，所有文件都放回了原处，可以再试一次",
  2008: restoreBlockedText,
};

/** 目录写操作的错误码文案：优先用目录语义，其余回落到 messageOf。 */
export function directoryMessageOf(code: number | undefined, detail?: string): string {
  const text = code === undefined ? undefined : DIRECTORY_TEXT[code];
  if (text === undefined) {
    return messageOf(code, detail);
  }
  return typeof text === "function" ? text(detail ?? "") : text;
}

const FOLDER_DELETE_TEXT: Record<number, string> = {
  1001: "选中的对象已经不在原来的位置了，请刷新后再试一次",
  2004: "文件夹内容发生了变化，请核对后再试一次",
};

/**
 * 文件夹检查与删除的错误码文案：目录缺失不再只说笔记，检查中内容变化提示重新核对；
 * 1006 等其余码沿用目录操作文案。
 */
export function folderDeleteMessageOf(code: number | undefined, detail?: string): string {
  const text = code === undefined ? undefined : FOLDER_DELETE_TEXT[code];
  if (text !== undefined) {
    return text;
  }
  return directoryMessageOf(code, detail);
}

function rollbackBlockedText(detail: string): string {
  const paths = splitDetailPaths(detail);
  if (paths.length === 0) {
    return messageOf(2008);
  }
  return `这次操作没能全部恢复：${paths.join("、")} 没能恢复原状，请检查磁盘后重启`;
}

/*
 * 批量复制的事务文案：与删除不同，2004/2007 不能说「没有删除」，
 * 2008 来自事务回滚失败；实际给了未能恢复的相对路径时一起带出。
 */
const DUPLICATE_ITEMS_TEXT: Record<number, string | ((d: string) => string)> = {
  1001: "选中的笔记已经不在原来的位置了",
  2004: "有的笔记被别的程序改过，这次没有改动，可以再试一次",
  2007: "这次操作没有完成，所有文件都放回了原处，可以再试一次",
  2008: rollbackBlockedText,
};

/** 批量复制的错误码文案：其余码回落到 messageOf。 */
export function duplicateItemsMessageOf(code: number | undefined, detail?: string): string {
  const text = code === undefined ? undefined : DUPLICATE_ITEMS_TEXT[code];
  if (text === undefined) {
    return messageOf(code, detail);
  }
  return typeof text === "function" ? text(detail ?? "") : text;
}

function detailText(prefix: string, suffix: string, detail: string | undefined): string {
  const paths = splitDetailPaths(detail ?? "");
  return paths.length === 0 ? `${prefix}${suffix}` : `${prefix}：${paths.join("、")}${suffix}`;
}

/** 预检只读入口的错误码文案：1006/1007 不提删除，2004 说明需重新预检。 */
const PRECHECK_ITEMS_TEXT: Record<number, string | ((d: string) => string)> = {
  1001: "选中的对象已经不在原来的位置了，请刷新后再试一次",
  1006: "文件夹里有无法核验的对象，不能预检",
  1007: "笔记里的图片引用无法安全处理，请先检查正文中的图片引用",
  2004: "有的对象在预检后发生了变化，请重新预检",
};

/** 移动预检与执行共用的文案：冲突与引用阻止带出相对路径，2007/2008 说明回退结果。 */
export function precheckItemsMessageOf(code: number | undefined, detail?: string): string {
  const text = code === undefined ? undefined : PRECHECK_ITEMS_TEXT[code];
  if (text !== undefined) {
    return typeof text === "function" ? text(detail ?? "") : text;
  }
  return directoryMessageOf(code, detail);
}

const MOVE_ITEMS_TEXT: Record<number, string | ((d: string) => string)> = {
  1001: "选中的对象已经不在原来的位置了，请刷新后再试一次",
  1005: (d) => detailText("目标位置有同名对象", "，这次没有移动", d),
  1006: "文件夹里有无法核验的对象，这次没有移动",
  1007: (d) => detailText("这些笔记的图片引用无法安全重定位", "，这次没有移动", d),
  2004: "有的文件被别的程序改过，这次没有移动，可以再试一次",
  2007: "这次移动没有完成，所有文件都放回了原处，可以再试一次",
  2008: rollbackBlockedText,
};

/** 移动笔记/文件夹的错误码文案。 */
export function moveItemsMessageOf(code: number | undefined, detail?: string): string {
  const text = code === undefined ? undefined : MOVE_ITEMS_TEXT[code];
  if (text !== undefined) {
    return typeof text === "function" ? text(detail ?? "") : text;
  }
  return messageOf(code, detail);
}

const COPY_ITEMS_TEXT: Record<number, string | ((d: string) => string)> = {
  1001: "选中的对象已经不在原来的位置了，请刷新后再试一次",
  1005: (d) => detailText("目标位置有同名对象", "，这次没有复制", d),
  1006: "文件夹里有无法核验的对象，这次没有复制",
  1007: (d) => detailText("这些笔记的图片引用无法安全重定位", "，这次没有复制", d),
  2004: "有的文件被别的程序改过，这次没有复制，可以再试一次",
  2007: "这次复制没有完成，没有留下半成品，可以再试一次",
  2008: rollbackBlockedText,
};

/** 复制笔记/文件夹的错误码文案。 */
export function copyItemsMessageOf(code: number | undefined, detail?: string): string {
  const text = code === undefined ? undefined : COPY_ITEMS_TEXT[code];
  if (text !== undefined) {
    return typeof text === "function" ? text(detail ?? "") : text;
  }
  return messageOf(code, detail);
}

const RENAME_FOLDER_TEXT: Record<number, string | ((d: string) => string)> = {
  1001: "选中的文件夹已经不在原来的位置了，请刷新后再试一次",
  1002: "给文件夹起个名字",
  1003: (d) => folderNameTooLongText(d),
  1004: "文件夹名称里有不能用的字符，改一下再试",
  1005: "这个名称已经存在，换一个试试",
  1006: "文件夹里有无法核验的对象，这次没有重命名",
  1007: (d) => detailText("这些笔记引用了这个文件夹里的资源", "，这次没有重命名", d),
  2004: "有的文件被别的程序改过，这次没有重命名，可以再试一次",
  2007: "这次重命名没有完成，所有文件都放回了原处，可以再试一次",
  2008: rollbackBlockedText,
};

function folderNameTooLongText(limit: string): string {
  return limit === "" ? "文件夹名称太长了，缩短一点" : `文件夹名称不能超过 ${limit} 个字符`;
}

/**
 * 新建文件夹失败时把 1002/1003/1004 的笔记标题、标签文案换成分文件夹说法；
 * 其余错误码（含 1005 重名）沿用调用方已映射好的文案。
 */
export function folderCreateMessageOf(code: number | undefined, fallback: string): string {
  if (code === 1001) {
    return "目标文件夹已经不在原来的位置了，请换一个位置";
  }
  if (code === 1002) {
    return "给文件夹起个名字";
  }
  if (code === 1003) {
    const matched = /(\d+)\s*个字符/.exec(fallback);
    return folderNameTooLongText(matched?.[1] ?? "");
  }
  if (code === 1004) {
    return "文件夹名称里有不能用的字符，改一下再试";
  }
  return fallback;
}

/** 重命名文件夹的错误码文案。 */
export function renameFolderMessageOf(code: number | undefined, detail?: string): string {
  const text = code === undefined ? undefined : RENAME_FOLDER_TEXT[code];
  if (text !== undefined) {
    return typeof text === "function" ? text(detail ?? "") : text;
  }
  return messageOf(code, detail);
}

/**
 * 重命名前用 InspectFolder 取指纹失败时的文案：检查入口沿用删除文案，这里把
 * 1001/1006/2004 换成重命名语义，其余沿用检查返回的文案。
 */
export function renameFolderInspectMessageOf(code: number | undefined, fallback: string): string {
  if (code === 1001 || code === 1006 || code === 2004) {
    return renameFolderMessageOf(code);
  }
  return fallback;
}

/** 预检返回的阻止项：同名冲突、无法重定位的引用、外部笔记引用了待移动文件夹里的资源。 */
export interface TransferPrecheckProblems {
  readonly conflicts?: readonly string[];
  readonly unresolved?: readonly string[];
  readonly referencedBy?: readonly string[];
}

/**
 * 预检结果里会阻止提交的问题改为用户能读懂的失败信息：同名冲突列出目标路径，
 * 引用问题说明是无法重定位还是外部笔记引用了要移动文件夹里的资源；没有问题时返回 null。
 */
export function transferPrecheckBlocked(
  op: "move" | "copy",
  problems: TransferPrecheckProblems,
): { code: number; message: string } | null {
  const sections: string[] = [];
  const conflicts = problems.conflicts ?? [];
  const unresolved = problems.unresolved ?? [];
  const referencedBy = problems.referencedBy ?? [];
  if (conflicts.length > 0) {
    const detail = conflicts.join("\n");
    sections.push(
      op === "move"
        ? moveItemsMessageOf(1005, detail)
        : copyItemsMessageOf(1005, detail),
    );
  }
  if (unresolved.length > 0) {
    const detail = unresolved.join("\n");
    sections.push(
      op === "move"
        ? moveItemsMessageOf(1007, detail)
        : copyItemsMessageOf(1007, detail),
    );
  }
  if (op === "move" && referencedBy.length > 0) {
    sections.push(
      detailText(
        "其他笔记引用了要移动的文件夹里的资源",
        "，这次没有移动",
        referencedBy.join("\n"),
      ),
    );
  }
  if (sections.length === 0) {
    return null;
  }
  return {
    code: conflicts.length > 0 ? 1005 : 1007,
    message: sections.join("；"),
  };
}
