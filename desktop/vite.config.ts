import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import { resolve } from "node:path"

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
      },
    },
  },
  server: {
    port: Number(process.env.TABKEEP_UI_PORT ?? 38474),
    strictPort: true,
    // 仅代理资讯接口，保留原 Host 以校验票据兑换请求的来源。
    proxy: {
      "^/news/": {
        target: process.env.TABKEEP_NEWS_BACKEND_URL ?? process.env.VITE_TABKEEP_API_BASE_URL ?? "http://127.0.0.1:38471",
        changeOrigin: false,
      },
    },
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
})
