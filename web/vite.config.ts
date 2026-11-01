import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync(__dirname + "/../package.json", "utf8"));
export default defineConfig({ root: __dirname, plugins: [react()], define: { __APP_VERSION__: JSON.stringify(pkg.version) }, build: { outDir: "dist", emptyOutDir: true },
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8787", "/ws": { target: "ws://127.0.0.1:8787", ws: true } } } });
