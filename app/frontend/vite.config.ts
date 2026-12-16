import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    // mygo dev 加载这个地址（mygo.config.ts 的 devUrl）。
    port: 5173,
    strictPort: true,
    // 开发版应用和打包产物不是这个页面的依赖，别去监视它们。
    watch: { ignored: ["**/.mygo/**", "**/build/**"] },
  },
});
