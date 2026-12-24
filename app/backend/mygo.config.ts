// mygo 的配置。mygo 命令行（go tool mygo …）用 Node 直接求值这个文件的默认导出。
//
// 不 import mygo-cli 的 defineConfig：它只是原样返回，而 npm 上那个包的版本落后于 Go 模块。
// mygo 的版本只钉在 go.mod 一处。
export default {
  name: "糖纸",
  slug: "tangzhi", // 文件名用的 ASCII 名：可执行文件、安装包
  identifier: "app.tangzhi.desktop",
  version: "0.1.6",
  // 安装包与 Windows 文件属性的语言取 locales/；目前只有简体中文。
  i18n: { dir: "locales", source: "zh-Hans" },
  // mygo dev 起 devCommand 并加载 devUrl；mygo build 跑 buildCommand 并把 frontendDist 打进包里。
  devUrl: "http://localhost:5173",
  devCommand: "cd ../frontend && npm run dev:web",
  buildCommand: "cd ../frontend && npm run build:web",
  frontendDist: "../frontend/dist",
  // 生成的类型化客户端。永不手改。
  bindings: "../frontend/src/generated/mygo.ts",
  out: "build",
};
