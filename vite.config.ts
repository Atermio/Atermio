import { defineConfig, Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import fs from "node:fs";
// @ts-expect-error type error without @types/node package
import path from "node:path";
const host = process.env.TAURI_DEV_HOST;

function rrwebOfflineBundlePlugin(): Plugin {
  const virtualId = "virtual:rrweb-umd";
  const resolvedId = "\0" + virtualId;
  return {
    name: "aiterminal-rrweb-offline-bundle",
    resolveId(id) {
      if (id === virtualId) return resolvedId;
      return null;
    },
    load(id) {
      if (id === resolvedId) {
        const umdPath = path.resolve(process.cwd(), "node_modules/rrweb/dist/rrweb.umd.min.cjs");
        const content = fs.readFileSync(umdPath, "utf-8");
        return `export default ${JSON.stringify(content)};`;
      }
      return null;
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), tailwindcss(), rrwebOfflineBundlePlugin()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    chunkSizeWarningLimit: 800,
    rolldownOptions: {
      output: {
        manualChunks(id: string) {
          const normalized = id.replace(/\\/g, "/");
          if (normalized.includes("node_modules/@xterm")) {
            return "vendor-xterm";
          }
          if (normalized.includes("node_modules/@spice-project")) {
            return "vendor-spice";
          }
          if (
            normalized.includes("node_modules/rrweb") ||
            normalized.includes("node_modules/@rrweb") ||
            normalized.includes("node_modules/rrdom")
          ) {
            return "vendor-rrweb";
          }
          if (normalized.includes("node_modules/lucide-react")) {
            return "vendor-icons";
          }
          if (normalized.includes("node_modules/react")) {
            return "vendor-react";
          }
          if (
            normalized.includes("node_modules/@tauri-apps") ||
            normalized.includes("node_modules/@crabnebula") ||
            normalized.includes("node_modules/zmodem.js") ||
            normalized.includes("node_modules/jsqr")
          ) {
            return "vendor-platform";
          }
          if (
            normalized.endsWith("/src/utils/i18n.ts") ||
            normalized.includes("/src/utils/i18n/")
          ) {
            return "app-i18n";
          }
          if (
            normalized.endsWith("/src/utils/structuredOutput.ts") ||
            normalized.includes("/src/utils/structured/") ||
            normalized.endsWith("/src/components/StructuredOutputCard.tsx") ||
            normalized.endsWith("/src/utils/codeHighlighter.ts") ||
            normalized.endsWith("/src/utils/terminalColorizer.ts")
          ) {
            return "app-renderers";
          }
        },
      },
    },
  },
}));
