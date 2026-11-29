import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { readdir, readFile } from "node:fs/promises";

const pdfRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const pdfResourceDirectories = ["cmaps", "standard_fonts", "wasm"];

export default defineConfig(({ mode }) => ({
  base: mode === "android" ? "./" : "/",
  publicDir: mode === "android" ? false : "public",
  plugins: [react(), {
    name: "local-pdf-resources",
    async generateBundle() {
      for (const directory of pdfResourceDirectories) {
        for (const file of await readdir(join(pdfRoot, directory), { withFileTypes: true })) {
          if (file.isFile()) this.emitFile({ type: "asset", fileName: `pdfjs/${directory}/${file.name}`, source: await readFile(join(pdfRoot, directory, file.name)) });
        }
      }
    },
  }],
  server: {
    host: "127.0.0.1",
    port: 5_173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:43127",
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: {
    sourcemap: false,
  },
}));
