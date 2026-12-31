import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
export default defineConfig({
  plugins: [react(), tailwind()],
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://127.0.0.1:3001", changeOrigin: false } },
  },
  build: { target: "es2022", sourcemap: false, assetsInlineLimit: 0 },
  optimizeDeps: { exclude: ["libsodium-wrappers-sumo"] },
});
