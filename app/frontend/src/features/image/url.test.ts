import assert from "node:assert/strict";
import { test } from "node:test";
import { bodyReferencesImage, imageUrls, mediaUrl, toDiskBody, toDisplayBody } from "./url.ts";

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
    toDisplayBody(body, "win32"),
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
    toDisplayBody("<img alt=x src='media/a.png'>", "win32"),
    "<img alt=x src='http://media.localhost/media/a.png'>",
  );
  assert.equal(
    toDisplayBody("<img src=media/a.png width=100>", "win32"),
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
  const shown = toDisplayBody(body, "win32");
  assert.match(shown, /```md\n!\[图\]\(media\/a\.png\)/);
  assert.match(shown, /行内 `!\[图\]\(media\/c\.png\)` 与 `<img src="media\/d\.png">` 都不动。/);
  assert.match(shown, /<!-- !\[图\]\(media\/e\.png\) -->/);
  assert.match(shown, /真图：!\[图\]\(http:\/\/media\.localhost\/media\/f\.png\)/);
});

test("标题、尖括号目标和成对圆括号都保留原样", () => {
  assert.equal(
    toDisplayBody('![图](<media/a b.png> "说明")', "win32"),
    '![图](<http://media.localhost/media/a%20b.png> "说明")',
  );
  assert.equal(
    toDisplayBody("![图](media/a(1).png)", "win32"),
    "![图](http://media.localhost/media/a(1).png)",
  );
});

test("新布局：.bonbon-notes 下的封面与插图也转换并往返", () => {
  const body = [
    "![窗台](.bonbon-notes/media/2026/a.webp)",
    "<img src='.bonbon-notes/covers/b.png'>",
    "![旧图](media/2026/old.webp)",
  ].join("\n");
  const shown = toDisplayBody(body, "win32");
  assert.equal(
    shown,
    [
      "![窗台](http://media.localhost/.bonbon-notes/media/2026/a.webp)",
      "<img src='http://media.localhost/.bonbon-notes/covers/b.png'>",
      "![旧图](http://media.localhost/media/2026/old.webp)",
    ].join("\n"),
  );
  assert.equal(toDiskBody(shown, () => undefined), body);
  assert.equal(
    toDisplayBody("![带点](./.bonbon-notes/media/a.png)", "linux"),
    "![带点](media://localhost/.bonbon-notes/media/a.png)",
  );
  assert.equal(
    toDisplayBody("![其它](.bonbon-notes/other/a.png)", "win32"),
    "![其它](.bonbon-notes/other/a.png)",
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
    toDiskBody(body, () => undefined),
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
  const shown = toDisplayBody(body, "darwin");
  assert.equal(toDiskBody(shown, () => undefined), body);
});

test("blob 用映射换回相对路径；查不到就整体给 null", () => {
  assert.equal(
    toDiskBody("![新图](blob:http://localhost/123)", () => "media/2026/a.png"),
    "![新图](media/2026/a.png)",
  );
  assert.equal(toDiskBody("![新图](blob:http://localhost/123)", () => undefined), null);

  const mixed = "![a](media/a.png)\n\n![b](blob:http://localhost/456)";
  assert.equal(toDiskBody(mixed, () => undefined), null);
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
