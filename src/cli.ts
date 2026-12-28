#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";

import {
  buildBrowserOpenSpec,
  parseCliArgs,
  type BrowserOpenSpec,
  type CliArgs
} from "./cli-helpers";
import { startHttpWorkbenchServer } from "./server-http";

export { buildBrowserOpenSpec, parseCliArgs, type BrowserOpenSpec, type CliArgs };

function tryOpenBrowser(url: string): void {
  if (!url.startsWith("http://") && !url.startsWith("https://")) return;
  const spec = buildBrowserOpenSpec(process.platform, url);
  const detached = Boolean(spec.detached);
  let reported = false;
  let stderrText = "";
  const reportFailure = (detail?: string) => {
    if (reported) return;
    reported = true;
    const singleLine = detail ? detail.replace(/\s+/g, " ").trim() : "";
    const suffix = singleLine ? ` (${singleLine})` : "";
    process.stderr.write(
      `[git-tree-vision] Could not open browser automatically. Open the URL above manually.${suffix}\n`
    );
  };
  try {
    const child = spawn(spec.cmd, spec.args, {
      detached,
      stdio: detached ? "ignore" : ["ignore", "ignore", "pipe"],
      env: spec.env ? { ...process.env, ...spec.env } : process.env,
      windowsHide: Boolean(spec.windowsHide)
    });
    if (child.stderr) {
      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrText += String(chunk);
      });
    }
    child.on("error", (err) => {
      reportFailure(err instanceof Error ? err.message : String(err));
    });
    child.on("exit", (code) => {
      if (typeof code === "number" && code !== 0) {
        reportFailure(stderrText || `exit code ${code}`);
      }
    });
    if (detached) child.unref();
  } catch (err) {
    reportFailure(err instanceof Error ? err.message : String(err));
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(
      [
        "Usage: git-tree-vision [repo-path] [options]",
        "",
        "Options:",
        "  --path=<dir>       Initial local directory or Git repository",
        "  --port=<number>    Local port on 127.0.0.1 (default: 0, auto-assigned)",
        "  --data_dir=<dir>   Plugin data directory override",
        "  --no-open          Print URL without launching a browser",
        "  -h, --help         Show this help message"
      ].join("\n") + "\n"
    );
    return;
  }

  const initialPath = parsed.path ? path.resolve(parsed.path) : process.cwd();
  const handle = await startHttpWorkbenchServer({
    port: parsed.port,
    dataDir: parsed.dataDir,
    initialPath
  });

  process.stdout.write(`Git Tree Vision standalone server listening on ${handle.url}\n`);
  process.stdout.write(`Workspace: ${initialPath}\n`);
  process.stdout.write(`Data dir: ${handle.dataDir}\n`);
  process.stdout.write("Press Ctrl+C to stop.\n");

  if (parsed.openBrowser) {
    tryOpenBrowser(handle.url);
  }

  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((err) => {
  process.stderr.write(
    `[git-tree-vision] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`
  );
  process.exit(1);
});
