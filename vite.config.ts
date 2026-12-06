import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wggRoot = path.resolve(__dirname, "vendor", "web-git-graph");

export default defineConfig({
  root: __dirname,
  plugins: [viteSingleFile()],
  resolve: {
    alias: [
      {
        find: /^@web-git-graph\/web\/register$/,
        replacement: path.join(wggRoot, "web", "src", "register.ts")
      },
      {
        find: /^@web-git-graph\/web$/,
        replacement: path.join(wggRoot, "web", "src", "index.ts")
      },
      {
        find: /^@web-git-graph\/protocol$/,
        replacement: path.join(wggRoot, "protocol", "src", "index.ts")
      }
    ]
  },
  build: {
    cssMinify: true,
    minify: true,
    rollupOptions: {
      input: path.join(__dirname, "app.html")
    },
    outDir: path.join(__dirname, "dist"),
    emptyOutDir: false
  }
});
