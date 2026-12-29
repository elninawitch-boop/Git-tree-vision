import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Ensure UTF-8 paths (e.g. Chinese folder/file names) and non-interactive Git on Windows.
 */
export function configureGitProcessEnv(): void {
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "core.quotepath";
  process.env.GIT_CONFIG_VALUE_0 = "false";
  process.env.GIT_TERMINAL_PROMPT = "0";
}

export function parseExplicitDataDir(argv: string[] = process.argv.slice(2)): string | undefined {
  for (const arg of argv) {
    if (arg.startsWith("--data_dir=")) {
      const val = arg.slice("--data_dir=".length).trim();
      if (val) return path.resolve(val);
    }
  }
  return undefined;
}

export function getSharedDataDirLocatorPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir()
): string {
  const override = env.GTV_DATA_DIR_LOCATOR?.trim();
  if (override) return path.resolve(override);
  if (platform === "win32") {
    return path.join(
      env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"),
      "git-tree-vision",
      "data-dir.json"
    );
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "git-tree-vision", "data-dir.json");
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), "git-tree-vision", "data-dir.json");
}

export function isEphemeralDataDir(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const tmpRoot = path.resolve(os.tmpdir());
  const normResolved = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const normTmp = process.platform === "win32" ? tmpRoot.toLowerCase() : tmpRoot;
  if (normResolved === normTmp || normResolved.startsWith(normTmp + path.sep)) {
    return true;
  }
  const segments = resolved.split(/[\\/]+/).map((s) => s.toLowerCase());
  return segments.includes(".tmp-verify") || segments.includes(".tmp-test");
}

export function recordSharedDataDir(
  dataDir: string,
  options?: { locatorPath?: string; env?: NodeJS.ProcessEnv; allowEphemeral?: boolean }
): boolean {
  const env = options?.env ?? process.env;
  if (env.GTV_SKIP_DATA_DIR_LINK === "1") return false;
  const resolved = path.resolve(dataDir);
  if (!options?.allowEphemeral && isEphemeralDataDir(resolved)) return false;
  const locatorPath = options?.locatorPath || getSharedDataDirLocatorPath(env);
  try {
    if (fs.existsSync(locatorPath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(locatorPath, "utf8"));
        if (existing && typeof existing.dataDir === "string" && path.resolve(existing.dataDir) === resolved) {
          return true;
        }
      } catch {
        // overwrite invalid locator JSON
      }
    }
    fs.mkdirSync(resolved, { recursive: true });
    fs.mkdirSync(path.dirname(locatorPath), { recursive: true });
    const tmpFile = `${locatorPath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify({ dataDir: resolved, updatedAt: Date.now() }, null, 2);
    fs.writeFileSync(tmpFile, payload, { encoding: "utf8", mode: 0o600 });
    try {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          fs.renameSync(tmpFile, locatorPath);
          lastErr = undefined;
          break;
        } catch (err) {
          lastErr = err;
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
            const end = Date.now() + 25 * (attempt + 1);
            while (Date.now() < end) {
              // short sync backoff for Windows rename contention
            }
            continue;
          }
          break;
        }
      }
      if (lastErr) {
        fs.writeFileSync(locatorPath, payload, { encoding: "utf8", mode: 0o600 });
      }
    } finally {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function parseDataDir(
  argv: string[] = process.argv.slice(2),
  options?: { locatorPath?: string; env?: NodeJS.ProcessEnv }
): string {
  const explicit = parseExplicitDataDir(argv);
  if (explicit) return explicit;
  const env = options?.env ?? process.env;
  const envDir = env.GTV_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  const locatorPath = options?.locatorPath || getSharedDataDirLocatorPath(env);
  try {
    if (fs.existsSync(locatorPath)) {
      const parsed = JSON.parse(fs.readFileSync(locatorPath, "utf8"));
      if (parsed && typeof parsed.dataDir === "string" && parsed.dataDir.trim()) {
        const candidate = path.resolve(parsed.dataDir.trim());
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    // fall back to default path
  }
  return path.join(os.homedir(), ".gemini", "config", "plugin-data", "git-graph");
}

export type LinuxTerminalCmd = "x-terminal-emulator" | "gnome-terminal" | "konsole" | "xterm";

export interface TerminalLaunchSpec {
  cmd: string;
  args: string[];
  options: {
    cwd: string;
    detached: true;
    stdio: "ignore";
  };
}

export function buildTerminalLaunch(
  platform: NodeJS.Platform,
  workDir: string,
  options: { hasWt?: boolean; linuxCmd?: LinuxTerminalCmd } = {}
): TerminalLaunchSpec {
  const spawnOptions = { cwd: workDir, detached: true as const, stdio: "ignore" as const };
  if (platform === "win32") {
    if (options.hasWt) {
      return {
        cmd: "wt.exe",
        args: ["-d", workDir, "powershell.exe", "-NoExit"],
        options: spawnOptions
      };
    }
    // Fallback launches PowerShell directly with cwd set — no cmd.exe, no Set-Location, no windowsHide.
    return {
      cmd: "powershell.exe",
      args: ["-NoExit"],
      options: spawnOptions
    };
  }
  if (platform === "darwin") {
    return {
      cmd: "open",
      args: ["-a", "Terminal", workDir],
      options: spawnOptions
    };
  }
  const linuxCmd = options.linuxCmd ?? "x-terminal-emulator";
  if (linuxCmd === "gnome-terminal") {
    return { cmd: linuxCmd, args: ["--working-directory", workDir], options: spawnOptions };
  }
  if (linuxCmd === "konsole") {
    return { cmd: linuxCmd, args: ["--workdir", workDir], options: spawnOptions };
  }
  return { cmd: linuxCmd, args: [], options: spawnOptions };
}

export async function launchSystemTerminal(
  resolvedDir: string
): Promise<{ workDir: string; message: string }> {
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolvedDir);
  } catch {
    throw new Error(`路径不存在或无法访问: ${resolvedDir}`);
  }
  const workDir = stat.isDirectory() ? resolvedDir : path.dirname(resolvedDir);

  if (process.platform === "win32") {
    let hasWt = false;
    try {
      await execFileAsync("where", ["wt.exe"], { windowsHide: true, timeout: 5_000 });
      hasWt = true;
    } catch {
      hasWt = false;
    }
    const spec = buildTerminalLaunch("win32", workDir, { hasWt });
    spawn(spec.cmd, spec.args, spec.options).unref();
    return { workDir, message: `已在 PowerShell 终端打开目录: ${workDir}` };
  }
  if (process.platform === "darwin") {
    const spec = buildTerminalLaunch("darwin", workDir);
    spawn(spec.cmd, spec.args, spec.options).unref();
    return { workDir, message: `已在系统终端中打开：${workDir}` };
  }
  const candidates: LinuxTerminalCmd[] = ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"];
  let launched = false;
  for (const candidate of candidates) {
    try {
      await execFileAsync("which", [candidate], { timeout: 3_000 });
      const spec = buildTerminalLaunch(process.platform, workDir, { linuxCmd: candidate });
      spawn(spec.cmd, spec.args, spec.options).unref();
      launched = true;
      break;
    } catch {
      // try next terminal emulator
    }
  }
  if (!launched) {
    throw new Error("未找到可用的系统终端程序");
  }
  return { workDir, message: `已在系统终端中打开：${workDir}` };
}

export async function runGit(
  cwd: string,
  args: string[],
  options: { allowFailure?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: 4 * 1024 * 1024,
      ...(options.env ? { env: options.env } : {})
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err: any) {
    if (options.allowFailure) {
      return {
        code: typeof err?.code === "number" ? err.code : 1,
        stdout: err?.stdout ?? "",
        stderr: err?.stderr ?? err?.message ?? "Git command failed"
      };
    }
    const msg = (err?.stderr || err?.stdout || err?.message || "Git command failed").trim();
    throw new Error(msg);
  }
}
