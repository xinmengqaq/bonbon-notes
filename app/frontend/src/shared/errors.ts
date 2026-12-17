/*
 * 错误码 → 提示文字。码只有后端能赋；未知码必须有兜底，文案里不出现码和系统词。
 * 取消不算错误，到不了这里。
 */

const TEXT: Record<number, string | ((d: string) => string)> = {
  1001: "这篇笔记已经不在文件夹里了",
  1002: "给这一页起个名字",
  1003: (d) => `标题不能超过 ${d} 个字符`,
  1004: (d) => (d === "" ? "标签里有不能用的字符，改一下再试" : `标签不能超过 ${d} 个字符`),
  2003: "读不到笔记文件夹，看看它还在不在原处",
  2004: "这篇笔记被别的程序改过，这次没有保存",
  2005: "磁盘空间不足，请清理后重试",
  2006: "这篇笔记的数据有问题，看看文件内容",
  2008: "这次操作没完成，也没法恢复到原来的状态，请检查磁盘后重启",
  3001: "这个格式的图片用不了，换一张 JPG、PNG、WebP 或 GIF",
  3003: "这张图片打不开，换一张试试",
  4003: "这个文件夹不能写入，换一个试试",
  4004: "这个设置用不了，换一个试试",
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
