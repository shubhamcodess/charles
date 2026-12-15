import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { APP_NAME } from "./src/brand";

// Built into dist/, which `kg serve` serves on the API port. `pnpm --filter @kg/web dev` proxies the
// API to a running `kg serve` on :8790.
export default defineConfig({
  plugins: [react(), { name: "app-name", transformIndexHtml: (html) => html.replaceAll("%APP_NAME%", APP_NAME) }],
  base: "/",
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false, chunkSizeWarningLimit: 900 },
  server: {
    port: 5173,
    fs: { allow: ["../.."] },
    proxy: { "/api": "http://localhost:8790", "/healthz": "http://localhost:8790", "/mcp": "http://localhost:8790" },
  },
});
