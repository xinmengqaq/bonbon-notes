import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bodyReferencesImage,
  imageUrls,
  mediaUrl,
  mediaUrlMatches,
  remapDisplayedMediaPaths,
  toDiskBodyAt,
  toDisplayBodyAt,
} from "./url.ts";

test("协议地址按平台拼，Windows 用 http://media.localhost/", () => {
  assert.equal(
    mediaUrl("media/2026/a.webp", "win32"),
    "http://media.localhost/media/2026/a.webp",
  );
  assert.equal(
    mediaUrl("covers/四月-abc.png", "win32"),
    "http://media.localhost/covers/%E5%9B%9B%E6%9C%88-abc.png",
  );
});

test("mac 与 Linux 用 media://localhost/", () => {
  assert.equal(mediaUrl("media/2026/a.webp", "darwin"), "media://localhost/media/2026/a.webp");
  assert.equal(mediaUrl("covers/a.gif", "linux"), "media://localhost/covers/a.gif");
});

test("逐段编码：空格和 # 进段内，分隔符不编码", () => {
  assert.equal(
    mediaUrl("media/2026/四 月#1.png", "win32"),
    "http://media.localhost/media/2026/%E5%9B%9B%20%E6%9C%88%231.png",
  );
});

test("绝对地址、空串原样返回", () => {
  for (const url of [
    "https://example.com/a.png",
    "http://media.localhost/media/a.png",
    "media://localhost/media/a.png",
    "data:image/png;base64,QUJD",
    "blob:http://localhost/123",
    "//cdn.example.com/a.png",
    "/media/a.png",
  ]) {
    assert.equal(mediaUrl(url, "win32"), url);
  }
  assert.equal(mediaUrl("", "win32"), "");
});

test("./ 前缀和反斜杠归一", () => {
  assert.equal(mediaUrl("./media/a.png", "win32"), "http://media.localhost/media/a.png");
  assert.equal(mediaUrl(".\\media\\a.png", "win32"), "http://media.localhost/media/a.png");
});

test("平台从运行时取；没有运行时按 Windows", () => {
  const host = globalThis as { mygo?: { platform?: string } };
  const previous = host.mygo;
  host.mygo = { platform: "darwin" };
  try {
    assert.equal(mediaUrl("media/a.png"), "media://localhost/media/a.png");
  } finally {
    host.mygo = previous;
  }
  assert.equal(mediaUrl("media/a.png"), "http://media.localhost/media/a.png");
});

test("显示转换：Markdown 图片和 HTML 图片的 src 都换协议地址", () => {
  const body = [
    "![窗台](media/2026/a.webp)",
    '<p style="text-align:center"><img src="covers/b.png" alt="窗台"></p>',
    "![标题](media/2026/c.png \"夏天\")",
    "![绝对](https://example.com/d.png)",
  ].join("\n\n");
  assert.equal(
    toDisplayBodyAt(body, "", "win32"),
    [
      "![窗台](http://media.localhost/media/2026/a.webp)",
      '<p style="text-align:center"><img src="http://media.localhost/covers/b.png" alt="窗台"></p>',
      '![标题](http://media.localhost/media/2026/c.png "夏天")',
      "![绝对](https://example.com/d.png)",
    ].join("\n\n"),
  );
});

test("显示转换：单引号与不带引号的 src 也认", () => {
  assert.equal(
    toDisplayBodyAt("<img alt=x src='media/a.png'>", "", "win32"),
    "<img alt=x src='http://media.localhost/media/a.png'>",
  );
  assert.equal(
    toDisplayBodyAt("<img src=media/a.png width=100>", "", "win32"),
    "<img src=http://media.localhost/media/a.png width=100>",
  );
});

test("代码示例里的图片语法不动：围栏块、行内代码、HTML 注释", () => {
  const body = [
    "```md",
    "![图](media/a.png)",
    '<img src="media/b.png">',
    "```",
    "",
    "行内 `![图](media/c.png)` 与 `<img src=\"media/d.png\">` 都不动。",
    "",
    "<!-- ![图](media/e.png) -->",
    "真图：![图](media/f.png)",
  ].join("\n");
  const shown = toDisplayBodyAt(body, "", "win32");
  assert.match(shown, /```md\n!\[图\]\(media\/a\.png\)/);
  assert.match(shown, /行内 `!\[图\]\(media\/c\.png\)` 与 `<img src="media\/d\.png">` 都不动。/);
  assert.match(shown, /<!-- !\[图\]\(media\/e\.png\) -->/);
  assert.match(shown, /真图：!\[图\]\(http:\/\/media\.localhost\/media\/f\.png\)/);
});

test("标题、尖括号目标和成对圆括号都保留原样", () => {
  assert.equal(
    toDisplayBodyAt('![图](<media/a b.png> "说明")', "", "win32"),
    '![图](<http://media.localhost/media/a%20b.png> "说明")',
  );
  assert.equal(
    toDisplayBodyAt("![图](media/a(1).png)", "", "win32"),
    "![图](http://media.localhost/media/a(1).png)",
  );
});

test("新布局：.bonbon-notes 下的封面与插图也转换并往返", () => {
  const body = [
    "![窗台](.bonbon-notes/media/2026/a.webp)",
    "<img src='.bonbon-notes/covers/b.png'>",
    "![旧图](media/2026/old.webp)",
  ].join("\n");
  const shown = toDisplayBodyAt(body, "", "win32");
  assert.equal(
    shown,
    [
      "![窗台](http://media.localhost/.bonbon-notes/media/2026/a.webp)",
      "<img src='http://media.localhost/.bonbon-notes/covers/b.png'>",
      "![旧图](http://media.localhost/media/2026/old.webp)",
    ].join("\n"),
  );
  assert.equal(toDiskBodyAt(shown, () => undefined), body);
  assert.equal(
    toDisplayBodyAt("![带点](./.bonbon-notes/media/a.png)", "", "linux"),
    "![带点](media://localhost/.bonbon-notes/media/a.png)",
  );
  assert.equal(
    toDisplayBodyAt("![其它](.bonbon-notes/other/a.png)", "", "win32"),
    "![其它](http://media.localhost/.bonbon-notes/other/a.png)",
  );
});

test("保存转换：协议地址换回相对路径，其它地址不动", () => {
  const body = [
    "![窗台](http://media.localhost/media/2026/a.webp)",
    '<p style="text-align:center"><img src="http://media.localhost/covers/b.png" alt="窗台"></p>',
    "![绝对](https://example.com/d.png)",
    "![编码](media://localhost/media/%E5%9B%9B%20%E6%9C%88.png)",
  ].join("\n\n");
  assert.equal(
    toDiskBodyAt(body, () => undefined),
    [
      "![窗台](media/2026/a.webp)",
      '<p style="text-align:center"><img src="covers/b.png" alt="窗台"></p>',
      "![绝对](https://example.com/d.png)",
      "![编码](media/四 月.png)",
    ].join("\n\n"),
  );
});

test("往返：显示再保存等于原文", () => {
  const body = [
    "# 四月",
    "",
    "![窗台](media/2026/a.webp)",
    "",
    '<p style="text-align:left"><img src="covers/b.png" alt="" style="width:80%"></p>',
    "",
    "行内 `![图](media/c.png)` 不换。",
    "",
    "```html",
    '<img src="media/d.png">',
    "```",
  ].join("\n");
  const shown = toDisplayBodyAt(body, "", "darwin");
  assert.equal(toDiskBodyAt(shown, () => undefined), body);
});

test("blob 用映射换回相对路径；查不到就整体给 null", () => {
  assert.equal(
    toDiskBodyAt("![新图](blob:http://localhost/123)", () => "media/2026/a.png"),
    "![新图](media/2026/a.png)",
  );
  assert.equal(toDiskBodyAt("![新图](blob:http://localhost/123)", () => undefined), null);

  const mixed = "![a](media/a.png)\n\n![b](blob:http://localhost/456)";
  assert.equal(toDiskBodyAt(mixed, () => undefined), null);
});

test("扫描器只交出 URL 本身", () => {
  const body = '前![图](media/a.png "题")后<img alt=x src="covers/b.png">后';
  assert.deepEqual(
    imageUrls(body).map((item) => [item.url, body.slice(item.start, item.end)]),
    [
      ["media/a.png", "media/a.png"],
      ["covers/b.png", "covers/b.png"],
    ],
  );
});

test("bodyReferencesImage 只认真实图片 URL：代码块、行内代码、普通文本与注释不算", () => {
  const url = "blob:http://localhost/preview";
  const text = [
    `普通文本 ${url}`,
    `\`\`\`md\n![图](${url})\n\`\`\``,
    `行内 \`![图](${url})\` 文本`,
    `<!-- ![图](${url}) -->`,
  ].join("\n\n");
  assert.equal(bodyReferencesImage(text, url), false);
  assert.equal(bodyReferencesImage(`![图](${url})`, url), true);
  assert.equal(bodyReferencesImage(`<img alt="图" src="${url}">`, url), true);
  assert.equal(bodyReferencesImage(`![图](${url}-other)`, url), false);
});

test("两轨显示：内部媒体按库根，其余相对引用按笔记所在目录解析", () => {
  const body = [
    "![内部](media/a.png)",
    "![新内部](./.bonbon-notes/media/a.png)",
    "![外部](assets/冯·诺依曼体系结构.png)",
    '<img alt="外部" src="assets/输入-处理-输出.png">',
  ].join("\n");
  assert.equal(
    toDisplayBodyAt(body, "笔记/01-存储程序原理.md", "win32"),
    [
      "![内部](http://media.localhost/media/a.png)",
      "![新内部](http://media.localhost/.bonbon-notes/media/a.png)",
      "![外部](http://media.localhost/%E7%AC%94%E8%AE%B0/assets/%E5%86%AF%C2%B7%E8%AF%BA%E4%BE%9D%E6%9B%BC%E4%BD%93%E7%B3%BB%E7%BB%93%E6%9E%84.png)",
      '<img alt="外部" src="http://media.localhost/%E7%AC%94%E8%AE%B0/assets/%E8%BE%93%E5%85%A5-%E5%A4%84%E7%90%86-%E8%BE%93%E5%87%BA.png">',
    ].join("\n"),
  );
});

test("../ 归一与越出库根原样保留", () => {
  const shown = toDisplayBodyAt(
    "![上](../assets/p.png)\n![越](../../../outside.png)",
    "笔记/sub/a.md",
    "win32",
  );
  assert.equal(
    shown,
    "![上](http://media.localhost/%E7%AC%94%E8%AE%B0/assets/p.png)\n![越](../../../outside.png)",
  );
  assert.equal(
    toDisplayBodyAt("![越](../x.png)", "a.md", "win32"),
    "![越](../x.png)",
  );
  assert.equal(
    toDiskBodyAt(shown, () => undefined, "笔记/sub/a.md"),
    "![上](../assets/p.png)\n![越](../../../outside.png)",
  );
});

test("查询串/片段保留，中文、空格、百分号只编码一次且不编码分隔符", () => {
  const raw = "![图](assets/%E5%9B%9B%20%E6%9C%88(1).png?raw=1#片段)";
  const shown = toDisplayBodyAt(raw, "笔记/a.md", "win32");
  assert.equal(
    shown,
    "![图](http://media.localhost/%E7%AC%94%E8%AE%B0/assets/%E5%9B%9B%20%E6%9C%88(1).png?raw=1#片段)",
  );
  assert.equal(shown.includes("%2520"), false);
  assert.equal(shown.includes("%2F"), false);
  assert.equal(toDiskBodyAt(shown, () => undefined, "笔记/a.md"), "![图](assets/%E5%9B%9B%20%E6%9C%88(1).png?raw=1#片段)");
  assert.equal(
    toDiskBodyAt(shown, () => undefined, "笔记/a.md", () => raw.slice(5, -1)),
    raw,
  );
  assert.equal(
    toDisplayBodyAt("![图](assets/100%.png)", "笔记/a.md", "win32"),
    "![图](http://media.localhost/%E7%AC%94%E8%AE%B0/assets/100%25.png)",
  );
  const internal = toDisplayBodyAt("![图](media/a.png?v=2#x)", "笔记/a.md", "win32");
  assert.equal(internal, "![图](http://media.localhost/media/a.png?v=2#x)");
  assert.equal(toDiskBodyAt(internal, () => undefined, "笔记/a.md"), "![图](media/a.png?v=2#x)");
});

test("代码示例与注释里的外部相对引用不改写；blob 未完成仍阻塞", () => {
  const body = [
    "```md",
    "![图](assets/a.png)",
    "```",
    "行内 `![图](assets/b.png)`",
    "<!-- ![图](assets/c.png) -->",
    "真图：![图](assets/d.png)",
  ].join("\n");
  const shown = toDisplayBodyAt(body, "笔记/a.md", "win32");
  assert.match(shown, /```md\n!\[图\]\(assets\/a\.png\)/);
  assert.match(shown, /行内 `!\[图\]\(assets\/b\.png\)`/);
  assert.match(shown, /<!-- !\[图\]\(assets\/c\.png\) -->/);
  assert.match(shown, /真图：!\[图\]\(http:\/\/media\.localhost\/%E7%AC%94%E8%AE%B0\/assets\/d\.png\)/);
  assert.equal(
    toDiskBodyAt("![图](blob:http://localhost/1)", () => undefined, "笔记/a.md"),
    null,
  );
});


test("回退相对路径只解码一次并保持编码安全：%2520 不变空格、%252E%252E 不变目录穿越", () => {
  const literalPercent = toDisplayBodyAt("![图](assets/%2520.png)", "笔记/a.md", "win32");
  assert.equal(
    literalPercent,
    "![图](http://media.localhost/%E7%AC%94%E8%AE%B0/assets/%2520.png)",
  );
  assert.equal(
    toDiskBodyAt(literalPercent, () => undefined, "笔记/a.md"),
    "![图](assets/%2520.png)",
  );

  const encodedDots = "![图](assets/%252E%252E/x.png)";
  const shownDots = toDisplayBodyAt(encodedDots, "笔记/sub/a.md", "win32");
  assert.equal(
    shownDots,
    "![图](http://media.localhost/%E7%AC%94%E8%AE%B0/sub/assets/%252E%252E/x.png)",
  );
  assert.equal(toDiskBodyAt(shownDots, () => undefined, "笔记/sub/a.md"), encodedDots);
  // 回退按引用笔记目录算不动点；字面 %252E%252E 不会被当成 ..
  assert.equal(
    toDiskBodyAt(shownDots, () => undefined, "笔记/b.md"),
    "![图](sub/assets/%252E%252E/x.png)",
  );

  const raw = "![图](assets/%E5%9B%9B%20%E6%9C%88.png?raw=1#f)";
  const shown = toDisplayBodyAt(raw, "笔记/a.md", "win32");
  assert.equal(toDiskBodyAt(shown, () => undefined, "笔记/b.md"), "![图](assets/%E5%9B%9B%20%E6%9C%88.png?raw=1#f)");
});

test("已显示地址按库内路径匹配，忽略查询串与编码差异", () => {
  const shown = "http://media.localhost/%E7%AC%94%E8%AE%B0/assets/a%20b.png?raw=1#frag";
  assert.equal(mediaUrlMatches(shown, "笔记/assets/a b.png"), true);
  assert.equal(mediaUrlMatches(shown, "笔记/assets/other.png"), false);
  assert.equal(mediaUrlMatches("https://example.com/a.png", "a.png"), false);
  assert.equal(mediaUrlMatches("media://localhost/media/a.png", "media/a.png"), true);
  // 事件路径保留请求原始大小写/别名，与显示地址逐字符路径匹配。
  assert.equal(
    mediaUrlMatches("http://media.localhost/ASSETS/%E5%9B%BE.png", "ASSETS/图.png"),
    true,
  );
  assert.equal(
    mediaUrlMatches(
      "http://media.localhost/alias-assets/%E5%9B%BE.png",
      "alias-assets/图.png",
    ),
    true,
  );
  assert.equal(mediaUrlMatches("http://media.localhost/assets/a.png", "ASSETS/a.png"), false);
});


test("文件夹移动/重命名只换夹内图片协议地址，保留外部链接、代码与查询串", () => {
  const body = [
    "![图](http://media.localhost/%E5%B7%A5%E4%BD%9C/%E9%A1%B9%E7%9B%AE/%E5%8E%9F%E5%9E%8B.png?raw=1#frag)",
    "![外部](https://example.com/%E5%B7%A5%E4%BD%9C/%E9%A1%B9%E7%9B%AE/a.png)",
    "![邻居](http://media.localhost/%E5%B7%A5%E4%BD%9C/%E9%A1%B9%E7%9B%AE%E5%A4%87%E4%BB%BD/a.png)",
    "![内媒](http://media.localhost/media/a.png)",
    "![预览](blob:http://localhost/1)",
    "`![代码](http://media.localhost/%E5%B7%A5%E4%BD%9C/%E9%A1%B9%E7%9B%AE/code.png)`",
  ].join("\n");
  const moved = remapDisplayedMediaPaths(body, [{ from: "工作\\项目", to: "归档/项目" }]);
  assert.equal(
    moved,
    [
      "![图](http://media.localhost/%E5%BD%92%E6%A1%A3/%E9%A1%B9%E7%9B%AE/%E5%8E%9F%E5%9E%8B.png?raw=1#frag)",
      "![外部](https://example.com/%E5%B7%A5%E4%BD%9C/%E9%A1%B9%E7%9B%AE/a.png)",
      "![邻居](http://media.localhost/%E5%B7%A5%E4%BD%9C/%E9%A1%B9%E7%9B%AE%E5%A4%87%E4%BB%BD/a.png)",
      "![内媒](http://media.localhost/media/a.png)",
      "![预览](blob:http://localhost/1)",
      "`![代码](http://media.localhost/%E5%B7%A5%E4%BD%9C/%E9%A1%B9%E7%9B%AE/code.png)`",
    ].join("\n"),
  );
  assert.equal(remapDisplayedMediaPaths(body, []), body);
  assert.equal(
    remapDisplayedMediaPaths("![图](media://localhost/%E5%B7%A5%E4%BD%9C/a.png)", [
      { from: "工作", to: "新工作" },
    ]),
    "![图](media://localhost/%E6%96%B0%E5%B7%A5%E4%BD%9C/a.png)",
  );
});
