export interface CliArgs {
  path?: string;
  port?: number;
  dataDir?: string;
  openBrowser: boolean;
  help: boolean;
}

export interface BrowserOpenSpec {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
  detached?: boolean;
  windowsHide?: boolean;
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
): BrowserOpenSpec {
  if (platform === "win32") {
    return {
      cmd: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "if ($env:GTV_OPEN_URL) { Start-Process -FilePath $env:GTV_OPEN_URL -ErrorAction Stop }"
      ],
      env: { GTV_OPEN_URL: url },
      detached: false,
      windowsHide: true
    };
  }
  if (platform === "darwin") return { cmd: "open", args: [url], detached: true };
  return { cmd: "xdg-open", args: [url], detached: true };
}
