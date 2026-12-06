import * as esbuild from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wggRoot = path.resolve(__dirname, "vendor", "web-git-graph");

await esbuild.build({
  absWorkingDir: __dirname,
  entryPoints: [path.join(__dirname, "src", "server.ts")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: path.join(__dirname, "dist", "server.mjs"),
  banner: {
    js: [
      'import { createRequire as __agCreateRequire } from "node:module";',
      'const require = __agCreateRequire(import.meta.url);'
    ].join("\n")
  },
  alias: {
    "@web-git-graph/protocol": path.join(wggRoot, "protocol", "src"),
    "@web-git-graph/node": path.join(wggRoot, "node", "src"),
    "@web-git-graph/web": path.join(wggRoot, "web", "src")
  },
  logLevel: "info"
});
