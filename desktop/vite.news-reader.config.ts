import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const desktopDir = fileURLToPath(new URL(".", import.meta.url))
const readerDir = resolve(desktopDir, "news-reader")

export default defineConfig({
  root: readerDir,
  base: "/reader/",
  plugins: [react()],
  build: {
    outDir: resolve(desktopDir, "../backend/web_static"),
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(readerDir, "index.html"),
    },
  },
})
