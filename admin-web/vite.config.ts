/**
 * 文件说明：Vue 3 运维后台 Vite 构建配置。
 * 使用相对资源路径（base: './'）并输出至 ../html/admin，
 * 保留既有测试与辅助脚本（emptyOutDir: false），无缝兼容现有 Nginx 与 Docker 部署。
 */
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  plugins: [vue(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src")
    }
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8080",
        changeOrigin: true
      }
    }
  },
  build: {
    outDir: "../html/admin",
    emptyOutDir: false,
    assetsDir: "assets",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          "vue-vendor": ["vue"],
          "icons-vendor": ["lucide-vue-next"]
        }
      }
    }
  }
});
