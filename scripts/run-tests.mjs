import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const wggRoot = path.resolve(rootDir, "vendor", "web-git-graph");
const tmpDir = path.join(rootDir, ".tmp-test");
const reposDir = path.join(tmpDir, "repos");

let exitCode = 1;

try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(reposDir, { recursive: true });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "core", "git-actions.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "git-actions.mjs"),
    banner: {
      js: [
        'import { createRequire as __agCreateRequire } from "node:module";',
        "const require = __agCreateRequire(import.meta.url);"
      ].join("\n")
    },
    alias: {
      "@web-git-graph/protocol": path.join(wggRoot, "protocol", "src"),
      "@web-git-graph/node": path.join(wggRoot, "node", "src"),
      "@web-git-graph/web": path.join(wggRoot, "web", "src")
    },
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "ui", "render-helpers.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "render-helpers.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "ui", "canvas-layout.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "canvas-layout.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "ui", "branch-picker.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "branch-picker.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "mcp-schemas.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "mcp-schemas.mjs"),
    banner: {
      js: [
        'import { createRequire as __agCreateRequire } from "node:module";',
        "const require = __agCreateRequire(import.meta.url);"
      ].join("\n")
    },
    alias: {
      "@web-git-graph/protocol": path.join(wggRoot, "protocol", "src"),
      "@web-git-graph/node": path.join(wggRoot, "node", "src"),
      "@web-git-graph/web": path.join(wggRoot, "web", "src")
    },
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "server-http.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "server-http.mjs"),
    banner: {
      js: [
        'import { createRequire as __agCreateRequire } from "node:module";',
        "const require = __agCreateRequire(import.meta.url);"
      ].join("\n")
    },
    alias: {
      "@web-git-graph/protocol": path.join(wggRoot, "protocol", "src"),
      "@web-git-graph/node": path.join(wggRoot, "node", "src"),
      "@web-git-graph/web": path.join(wggRoot, "web", "src")
    },
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "ui", "transport-helpers.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "transport-helpers.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "cli-helpers.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "cli-helpers.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "core", "repo-watcher.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "repo-watcher.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "ui", "repo-sync.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "repo-sync.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "ui", "tactile.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "tactile.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "core", "ai-diff-parser.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "ai-diff-parser.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(rootDir, "src", "ui", "ai-draft-panel.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "ai-draft-panel.mjs"),
    logLevel: "warning"
  });

  await esbuild.build({
    absWorkingDir: rootDir,
    entryPoints: [path.join(wggRoot, "web", "src", "layout.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(tmpDir, "wgg-layout.mjs"),
    alias: {
      "@web-git-graph/protocol": path.join(wggRoot, "protocol", "src")
    },
    logLevel: "warning"
  });

  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "test/git-actions.test.mjs",
      "test/security-ui.test.mjs",
      "test/server-schemas.test.mjs",
      "test/http-server.test.mjs",
      "test/repo-watcher.test.mjs",
      "test/v12-features.test.mjs",
      "test/concurrency-merge.test.mjs",
      "test/canvas-window.test.mjs",
      "test/canvas-viewport.test.mjs",
      "test/history-pagination.test.mjs",
      "test/large-repo-benchmark.test.mjs",
      "test/ai-diff-draft.test.mjs"
    ],
    {
      cwd: rootDir,
      stdio: "inherit",
      env: {
        ...process.env,
        GTV_TEST_TMP: reposDir
      }
    }
  );

  exitCode = typeof result.status === "number" ? result.status : 1;
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

process.exit(exitCode);
