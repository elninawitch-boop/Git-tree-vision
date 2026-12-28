import * as esbuild from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wggRoot = path.resolve(__dirname, "vendor", "web-git-graph");

const sharedConfig = {
  absWorkingDir: __dirname,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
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
};

await esbuild.build({
  ...sharedConfig,
  entryPoints: [path.join(__dirname, "src", "server.ts")],
  outfile: path.join(__dirname, "dist", "server.mjs")
});

await esbuild.build({
  ...sharedConfig,
  entryPoints: [path.join(__dirname, "src", "cli.ts")],
  outfile: path.join(__dirname, "dist", "cli.mjs")
});
