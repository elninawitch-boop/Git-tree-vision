#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";

import { startHttpWorkbenchServer } from "./server-http";

export interface CliArgs {
  path?: string;
  port?: number;
  dataDir?: string;
  openBrowser: boolean;
  help: boolean;
}

export function parseCliArgs(argv: string[]): CliArgs {
  let targetPath: string | undefined;
  let port: number | undefined;
  let dataDir: string | undefined;
  let openBrowser = true;
  let help = false;

  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--no-open") {
      openBrowser = false;
    } else if (arg.startsWith("--path=")) {
      const val = arg.slice("--path=".length).trim();
      if (val) targetPath = val;
    } else if (arg.startsWith("--port=")) {
      const num = Number(arg.slice("--port=".length).trim());
      if (Number.isInteger(num) && num >= 0 && num <= 65535) port = num;
    } else if (arg.startsWith("--data_dir=")) {
      const val = arg.slice("--data_dir=".length).trim();
      if (val) dataDir = val;
    } else if (!arg.startsWith("-") && !targetPath) {
      targetPath = arg;
    }
  }

  return { path: targetPath, port, dataDir, openBrowser, help };
}

export function buildBrowserOpenSpec(
  platform: NodeJS.Platform,
  url: string
): { cmd: string; args: string[] } {
  if (platform === "win32") return { cmd: "explorer.exe", args: [url] };
  if (platform === "darwin") return { cmd: "open", args: [url] };
  return { cmd: "xdg-open", args: [url] };
}

function tryOpenBrowser(url: string): void {
  const spec = buildBrowserOpenSpec(process.platform, url);
  try {
    const child = spawn(spec.cmd, spec.args, { detached: true, stdio: "ignore" });
    child.on("error", () => {
      // Browser launcher unavailable; URL is already printed to stdout.
    });
    child.unref();
  } catch {
    // Browser launcher unavailable; URL is already printed to stdout.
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
