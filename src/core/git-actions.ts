import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { LocalGitBackend } from "@web-git-graph/node";
import type { GitHubGitGraphProvider } from "@web-git-graph/web/providers/github";
import type { GitGraphRevision } from "@web-git-graph/protocol";
import { buildLocalCanvasData } from "./canvas-data";
import {
  buildCommitSearchGitArgs,
  parseCommitSearchOutput,
  searchLocalCommits
} from "./commit-search";
import {
  createGitHubProvider,
  fetchGitHubApi,
  normalizeGitHubSlug
} from "./github-client";
import {
  applyWorkingTreeHunk,
  assertSafeRepoRelativePath,
  buildSingleHunkPatch,
  buildWorkingTreeFileDiff,
  parseUnifiedDiffHunks
} from "./worktree-diff";
import {
  addWorktree,
  listWorktrees,
  parseWorktreeListPorcelain,
  pruneWorktrees,
  removeWorktree
} from "./worktree-ops";
import {
  browseDirectories as browseLocalDirectories,
  buildLocalRichDiff,
  buildWorkingTreeStatus,
  detectInProgressGitOp as detectInProgressOp,
  inspectLocalPathData,
  pushRecentPathOrRemote
} from "./repo-inspect";
import { RepoOperationLock } from "./repo-lock";
import {
  computeRepoVersion,
  RepoWatcher,
  type RepoVersionSnapshot
} from "./repo-watcher";
import { scrubSecrets, TokenStore } from "./token-store";
import {
  DEFAULT_REMOTES,
  GIT_ACTION_NAMES,
  LOCAL_GRAPH_OP_NAMES,
  REMOTE_GITHUB_OP_NAMES,
  type CanvasUndoEntry,
  type CommitSearchFilter,
  type CommitSearchResponse,
  type CommitSearchResultItem,
  type DiffHunk,
  type DiffHunkLine,
  type DirectoryEntry,
  type DirectoryListing,
  type EngineContext,
  type GitActionArgs,
  type GitActionName,
  type GitActionPayload,
  type GitActionResult,
  type GithubTokenSource,
  type GitWorktreeItem,
  type InitialBundleOverrides,
  type InProgressGitOp,
  type LocalBranchItem,
  type LocalGraphOpArgs,
  type LocalGraphOpName,
  type PluginState,
  type RemoteBranchItem,
  type RemoteGitHubOpArgs,
  type RemoteGitHubOpName,
  type RemoteGitHubResult,
  type RepoInspection,
  type WorkbenchBundle,
  type WorkbenchState,
  type WorkingTreeFileDiff,
  type WorkingTreeFileItem,
  type WorkingTreeStatusSnapshot
} from "./types";

export {
  DEFAULT_REMOTES,
  GIT_ACTION_NAMES,
  LOCAL_GRAPH_OP_NAMES,
  REMOTE_GITHUB_OP_NAMES,
  buildCommitSearchGitArgs,
  buildSingleHunkPatch,
  normalizeGitHubSlug,
  parseCommitSearchOutput,
  parseUnifiedDiffHunks,
  parseWorktreeListPorcelain,
  type CanvasUndoEntry,
  type CommitSearchFilter,
  type CommitSearchResponse,
  type CommitSearchResultItem,
  type DiffHunk,
  type DiffHunkLine,
  type DirectoryEntry,
  type DirectoryListing,
  type EngineContext,
  type GitActionArgs,
  type GitActionName,
  type GitActionPayload,
  type GitActionResult,
  type GithubTokenSource,
  type GitWorktreeItem,
  type InitialBundleOverrides,
  type InProgressGitOp,
  type LocalBranchItem,
  type LocalGraphOpArgs,
  type LocalGraphOpName,
  type PluginState,
  type RemoteBranchItem,
  type RemoteGitHubOpArgs,
  type RemoteGitHubOpName,
  type RemoteGitHubResult,
  type RepoInspection,
  type RepoVersionSnapshot,
  type WorkbenchBundle,
  type WorkbenchState,
  type WorkingTreeFileDiff,
  type WorkingTreeFileItem,
  type WorkingTreeStatusSnapshot
};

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

configureGitProcessEnv();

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

const STATE_LOCK_RETRY_MS = 50;
const STATE_LOCK_MAX_WAIT_MS = 8_000; // must exceed STATE_LOCK_STALE_MS to survive a stale-lock takeover
const STATE_LOCK_STALE_MS = 5_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function mergeRecentLists(primary: string[], secondary: string[], max = 15): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...primary, ...secondary]) {
    if (typeof item !== "string" || !item) continue;
    const key = process.platform === "win32" ? item.toLowerCase() : item;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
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

/**
 * Platform-agnostic Git & GitHub Workbench Core Engine.
 * Accepts repository paths and action parameters, and returns pure JSON payloads
 * with zero dependencies on MCP SDK, VS Code Extension API, or any specific host.
 */
export class GitWorkbenchEngine {
  readonly dataDir: string;
  readonly stateFile: string;
  readonly stateLockFile: string;
  readonly secretsFile: string;
  private state: WorkbenchState;
  private readonly localBackend: LocalGitBackend;
  private readonly githubProviders = new Map<string, GitHubGitGraphProvider>();
  private readonly repoWatcher = new RepoWatcher();
  private readonly repoOpLock: RepoOperationLock;
  private readonly changeListeners = new Set<(ev: RepoVersionSnapshot) => void>();
  private readonly lastEmittedVersionByRepo = new Map<string, string>();
  private readonly tokenStore: TokenStore;
  private readonly ctx: EngineContext;
  private lastWatchedRepoCandidate?: string;
  private pendingWatch?: { repo: string; promise: Promise<void> };
  private lastSavedStateJson?: string;

  constructor(options?: string | { dataDir?: string }) {
    configureGitProcessEnv();
    const resolvedDir =
      typeof options === "string"
        ? path.resolve(options)
        : options?.dataDir
          ? path.resolve(options.dataDir)
          : parseDataDir();
    this.dataDir = resolvedDir;
    this.repoOpLock = new RepoOperationLock(this.dataDir);
    this.stateFile = path.join(this.dataDir, "state.json");
    this.stateLockFile = path.join(this.dataDir, "state.json.lock");
    this.secretsFile = path.join(this.dataDir, "secrets.json");
    this.state = this.loadState();
    this.tokenStore = new TokenStore(
      this.secretsFile,
      () => this.state,
      (file, value) => this.writePrivateJson(file, value)
    );
    this.ctx = {
      dataDir: this.dataDir,
      stateFile: this.stateFile,
      secretsFile: this.secretsFile,
      getState: () => this.state,
      saveState: (force?: boolean) => this.saveState(force),
      writePrivateJson: (file, value) => this.writePrivateJson(file, value),
      hasConfiguredToken: () => this.tokenStore.hasConfiguredToken(),
      inspectLocalPath: (inputPath?: string) => this.inspectLocalPath(inputPath),
      detectInProgressGitOp: (repoRoot: string) => this.detectInProgressGitOp(repoRoot),
      ensureWatchingRepo: (repoRoot: string, baselineVersion?: string) =>
        this.ensureWatchingRepo(repoRoot, baselineVersion),
      runGit
    };
    // One-time cleanup: a legacy plaintext token found in state.json is kept in memory for this
    // session only, and scrubbed from disk right away (state.json is rewritten without it).
    if (this.state.githubToken && !fs.existsSync(this.secretsFile)) {
      this.saveState(true);
    }
    this.localBackend = new LocalGitBackend({
      maxPageSize: 200,
      maxDiffBytes: 400_000,
      resolveRepository: async (id: string) => {
        return this.state.repoIdMap[id];
      }
    });
  }

  private loadState(): WorkbenchState {
    try {
      if (fs.existsSync(this.stateFile)) {
        const raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
        return {
          activeMode: raw.activeMode === "remote" ? "remote" : "local",
          activePath: typeof raw.activePath === "string" ? raw.activePath : undefined,
          recentPaths: Array.isArray(raw.recentPaths)
            ? raw.recentPaths.filter((x: unknown) => typeof x === "string")
            : [],
          activeRemote:
            typeof raw.activeRemote === "string" && raw.activeRemote ? raw.activeRemote : DEFAULT_REMOTES[0],
          recentRemotes:
            Array.isArray(raw.recentRemotes) && raw.recentRemotes.length > 0
              ? raw.recentRemotes.filter((x: unknown) => typeof x === "string")
              : [...DEFAULT_REMOTES],
          // Legacy only: a token left in state.json is loaded as a session token and scrubbed below.
          // Opt-in persisted tokens live in secrets.json and are read lazily by resolveToken().
          githubToken:
            typeof raw.githubToken === "string" && raw.githubToken.trim() ? raw.githubToken.trim() : undefined,
          repoIdMap: raw.repoIdMap && typeof raw.repoIdMap === "object" ? raw.repoIdMap : {},
          canvasUndoMap: raw.canvasUndoMap && typeof raw.canvasUndoMap === "object" ? raw.canvasUndoMap : {}
        };
      }
    } catch {
      // ignore corrupt state
    }
    return {
      activeMode: "local",
      activePath: process.cwd(),
      recentPaths: [],
      activeRemote: DEFAULT_REMOTES[0],
      recentRemotes: [...DEFAULT_REMOTES],
      repoIdMap: {},
      canvasUndoMap: {}
    };
  }

  /**
   * Write a JSON file that may contain user paths / secrets.
   * - atomic: write to a unique temp file in the same directory, then rename (retrying transient Windows locks)
   * - private: 0o600 on POSIX; on Windows the file lives under the user profile ACL
   */
  private writePrivateJson(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
      let lastRenameErr: unknown;
      for (let attempt = 0; attempt <= 5; attempt++) {
        try {
          fs.renameSync(tmp, file);
          lastRenameErr = undefined;
          break;
        } catch (err: any) {
          lastRenameErr = err;
          if (attempt < 5 && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")) {
            sleepSync(20);
            continue;
          }
          throw err;
        }
      }
      if (lastRenameErr) throw lastRenameErr;
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // best effort cleanup
      }
      throw err;
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // best effort
      }
    }
  }

  private readStateLockSnapshot(now: number): { content: string; stale: boolean } | undefined {
    let content: string;
    try {
      content = fs.readFileSync(this.stateLockFile, "utf8");
    } catch (err: any) {
      if (err?.code === "ENOENT") return undefined; // lock released meanwhile -> retry openSync now
      try {
        return { content: "", stale: now - fs.statSync(this.stateLockFile).mtimeMs > STATE_LOCK_STALE_MS };
      } catch {
        return undefined;
      }
    }
    try {
      const parsed = JSON.parse(content);
      if (typeof parsed?.createdAt === "number") {
        return { content, stale: now - parsed.createdAt > STATE_LOCK_STALE_MS };
      }
    } catch {
      // fall through to mtime check for empty/corrupt lock files
    }
    try {
      return { content, stale: now - fs.statSync(this.stateLockFile).mtimeMs > STATE_LOCK_STALE_MS };
    } catch {
      return undefined;
    }
  }

  private withStateLock<T>(fn: () => T): T {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const startedAt = Date.now();
    const myToken = `${process.pid}:${crypto.randomUUID()}`;
    let lockContent = "";
    for (;;) {
      let fd: number | undefined;
      try {
        fd = fs.openSync(this.stateLockFile, "wx", 0o600);
        lockContent = JSON.stringify({ token: myToken, pid: process.pid, createdAt: Date.now() });
        try {
          fs.writeFileSync(fd, lockContent, "utf8");
          fs.closeSync(fd);
          fd = undefined;
        } catch (writeErr) {
          if (fd !== undefined) {
            try {
              fs.closeSync(fd);
            } catch {
              // ignore
            }
            fd = undefined;
          }
          // Only clean up the lock file we just created ourselves.
          try {
            fs.rmSync(this.stateLockFile, { force: true });
          } catch {
            // ignore
          }
          throw writeErr;
        }
      } catch (err: any) {
        if (err?.code !== "EEXIST") throw err;
        const snapshot = this.readStateLockSnapshot(Date.now());
        if (!snapshot) {
          if (Date.now() - startedAt >= STATE_LOCK_MAX_WAIT_MS) {
            throw new Error("Timed out waiting for state.json lock");
          }
          sleepSync(10); // lock just vanished -> retry openSync quickly without hot-spinning
          continue;
        }
        if (snapshot.stale && snapshot.content !== "") {
          // Re-read and compare content before unlinking so a freshly replaced lock is never removed.
          try {
            const current = fs.readFileSync(this.stateLockFile, "utf8");
            if (current === snapshot.content) {
              fs.rmSync(this.stateLockFile, { force: true });
              continue;
            }
          } catch (unlinkErr: any) {
            if (unlinkErr?.code === "ENOENT") continue; // already released -> retry openSync
          }
          // Lock was replaced by another owner; fall through to backoff sleep.
        }
        if (Date.now() - startedAt >= STATE_LOCK_MAX_WAIT_MS) {
          throw new Error("Timed out waiting for state.json lock");
        }
        sleepSync(STATE_LOCK_RETRY_MS + Math.floor(Math.random() * 30));
        continue; // never fall through to fn() without holding the lock
      }
      // Reached ONLY when openSync("wx") + write + close all succeeded above.
      try {
        return fn();
      } finally {
        // Only release the lock if it is still ours (not replaced/stolen by another process).
        try {
          if (fs.readFileSync(this.stateLockFile, "utf8") === lockContent) {
            fs.rmSync(this.stateLockFile, { force: true });
          }
        } catch {
          // ignore release failures
        }
      }
    }
  }

  private readPersistedStateFromDisk(): Omit<WorkbenchState, "githubToken"> | undefined {
    try {
      if (!fs.existsSync(this.stateFile)) return undefined;
      const raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      return {
        activeMode: raw.activeMode === "remote" ? "remote" : "local",
        activePath: typeof raw.activePath === "string" ? raw.activePath : undefined,
        recentPaths: Array.isArray(raw.recentPaths)
          ? raw.recentPaths.filter((x: unknown) => typeof x === "string")
          : [],
        activeRemote:
          typeof raw.activeRemote === "string" && raw.activeRemote ? raw.activeRemote : DEFAULT_REMOTES[0],
        recentRemotes:
          Array.isArray(raw.recentRemotes) && raw.recentRemotes.length > 0
            ? raw.recentRemotes.filter((x: unknown) => typeof x === "string")
            : [...DEFAULT_REMOTES],
        repoIdMap: raw.repoIdMap && typeof raw.repoIdMap === "object" ? raw.repoIdMap : {},
        canvasUndoMap: raw.canvasUndoMap && typeof raw.canvasUndoMap === "object" ? raw.canvasUndoMap : {}
      };
    } catch {
      return undefined;
    }
  }

  private readStoredToken(): string | undefined {
    try {
      if (!fs.existsSync(this.secretsFile)) return undefined;
      const raw = JSON.parse(fs.readFileSync(this.secretsFile, "utf8"));
      const token = typeof raw.githubToken === "string" ? raw.githubToken.trim() : "";
      return token || undefined;
    } catch {
      return undefined;
    }
  }

  private writeSecrets(token: string | undefined): void {
    try {
      if (token) {
        this.writePrivateJson(this.secretsFile, { githubToken: token });
      } else {
        fs.rmSync(this.secretsFile, { force: true });
      }
    } catch {
      // ignore write failures
    }
  }

  private saveState(force = false): void {
    try {
      // Never persist the token into state.json; it lives only in secrets.json.
      const { githubToken: _secret, ...localPersisted } = this.state;
      const localSerialized = JSON.stringify(localPersisted, null, 2);
      if (!force && localSerialized === this.lastSavedStateJson) return;
      this.withStateLock(() => {
        const disk = this.readPersistedStateFromDisk();
        const merged: Omit<WorkbenchState, "githubToken"> = {
          activeMode: localPersisted.activeMode,
          activePath: localPersisted.activePath,
          recentPaths: disk ? mergeRecentLists(localPersisted.recentPaths, disk.recentPaths, 15) : localPersisted.recentPaths,
          activeRemote: localPersisted.activeRemote,
          recentRemotes: disk
            ? mergeRecentLists(localPersisted.recentRemotes, disk.recentRemotes, 15)
            : localPersisted.recentRemotes,
          repoIdMap: disk ? { ...disk.repoIdMap, ...localPersisted.repoIdMap } : localPersisted.repoIdMap,
          canvasUndoMap: disk ? { ...disk.canvasUndoMap, ...localPersisted.canvasUndoMap } : localPersisted.canvasUndoMap
        };
        this.writePrivateJson(this.stateFile, merged);
        this.state.recentPaths = merged.recentPaths;
        this.state.recentRemotes = merged.recentRemotes;
        this.state.repoIdMap = merged.repoIdMap;
        this.state.canvasUndoMap = merged.canvasUndoMap;
        this.lastSavedStateJson = JSON.stringify(merged, null, 2);
      });
    } catch (err) {
      // Never fail the caller's git action on state persistence, but surface it on stderr
      // (stdout is reserved for the MCP JSON-RPC channel).
      console.error(
        "[git-graph] failed to persist state.json:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  onRepoChange(listener: (ev: RepoVersionSnapshot) => void): () => void {
    this.changeListeners.add(listener);
    if (this.lastWatchedRepoCandidate) {
      void this.ensureWatchingRepo(this.lastWatchedRepoCandidate);
    }
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  dispose(): void {
    this.pendingWatch = undefined;
    this.repoWatcher.dispose();
    this.changeListeners.clear();
  }

  private ensureWatchingRepo(repoRoot: string, baselineVersion?: string): Promise<void> {
    const resolved = path.resolve(repoRoot);
    this.lastWatchedRepoCandidate = resolved;
    if (this.changeListeners.size === 0) {
      if (baselineVersion) {
        this.lastEmittedVersionByRepo.set(resolved, baselineVersion);
      }
      return Promise.resolve();
    }
    if (this.repoWatcher.getAttachedRepo() === resolved) {
      return Promise.resolve();
    }
    if (this.pendingWatch?.repo === resolved) {
      return this.pendingWatch.promise;
    }
    if (baselineVersion) {
      this.lastEmittedVersionByRepo.set(resolved, baselineVersion);
    }

    const checkAndEmit = async (seedOnlyIfUnset = false): Promise<void> => {
      if (this.repoWatcher.getAttachedRepo() !== resolved || this.changeListeners.size === 0) {
        return;
      }
      const snap = await computeRepoVersion(resolved);
      if (!snap) return;
      const prev = this.lastEmittedVersionByRepo.get(resolved);
      if (seedOnlyIfUnset && prev === undefined) {
        this.lastEmittedVersionByRepo.set(resolved, snap.version);
        return;
      }
      if (prev === snap.version) return;
      this.lastEmittedVersionByRepo.set(resolved, snap.version);
      for (const listener of this.changeListeners) {
        try {
          listener(snap);
        } catch {
          // ignore listener error
        }
      }
    };

    const watchPromise = this.repoWatcher
      .watch(resolved, () => {
        void checkAndEmit(false);
      })
      .then(() => {
        if (this.repoWatcher.getAttachedRepo() === resolved) {
          void checkAndEmit(true);
        }
      })
      .finally(() => {
        if (this.pendingWatch?.promise === watchPromise) {
          this.pendingWatch = undefined;
        }
      });

    this.pendingWatch = { repo: resolved, promise: watchPromise };
    return watchPromise;
  }

  async pollRepoState(
    targetPath?: string
  ): Promise<{ isGitRepo: false; version: "" } | ({ isGitRepo: true } & RepoVersionSnapshot)> {
    const raw = (targetPath && targetPath.trim()) || this.state.activePath || process.cwd();
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved)) {
      return { isGitRepo: false, version: "" };
    }
    const stat = fs.statSync(resolved);
    const cwd = stat.isDirectory() ? resolved : path.dirname(resolved);
    const topRes = await runGit(cwd, ["rev-parse", "--show-toplevel"], { allowFailure: true });
    if (topRes.code !== 0 || !topRes.stdout.trim()) {
      return { isGitRepo: false, version: "" };
    }
    const repoRoot = path.resolve(topRes.stdout.trim());
    const snap = await computeRepoVersion(repoRoot);
    if (!snap) {
      return { isGitRepo: false, version: "" };
    }
    this.lastEmittedVersionByRepo.set(repoRoot, snap.version);
    await this.ensureWatchingRepo(repoRoot, snap.version);
    return { isGitRepo: true, ...snap };
  }

  getStateSnapshot(): WorkbenchState {
    const snapshot = JSON.parse(JSON.stringify(this.state)) as WorkbenchState;
    delete snapshot.githubToken;
    return snapshot;
  }

  private resolveToken(explicit?: string): Promise<{ token?: string; source: GithubTokenSource }> {
    return this.tokenStore.resolveToken(explicit);
  }

  private hasConfiguredToken(): boolean {
    return this.tokenStore.hasConfiguredToken();
  }

  private getGitHubProvider(repoInput: string, resetCache = false): GitHubGitGraphProvider {
    const slug = normalizeGitHubSlug(repoInput);
    // Cache by slug only — never keep the token in a Map key.
    const key = slug;
    if (resetCache) this.githubProviders.delete(key);
    let provider = this.githubProviders.get(key);
    if (!provider) {
      provider = createGitHubProvider(slug, () => this.resolveToken().then((resolved) => resolved.token));
      this.githubProviders.set(key, provider);
    }
    this.state.activeRemote = slug;
    this.state.recentRemotes = pushRecentPathOrRemote(this.state.recentRemotes, slug);
    this.saveState();
    return provider;
  }

  private fetchGitHubApi<T>(endpoint: string, token?: string): Promise<T> {
    return fetchGitHubApi<T>(endpoint, (explicit) => this.resolveToken(explicit), token);
  }

  private recordCanvasUndo(repoId: string, entry: Omit<CanvasUndoEntry, "id" | "createdAt">): void {
    const stack = this.state.canvasUndoMap[repoId] ?? [];
    const fullEntry: CanvasUndoEntry = {
      ...entry,
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      createdAt: Date.now()
    };
    this.state.canvasUndoMap[repoId] = [fullEntry, ...stack].slice(0, 12);
    this.saveState();
  }

  async inspectLocalPath(inputPath?: string): Promise<RepoInspection> {
    return inspectLocalPathData(this.ctx, inputPath);
  }

  async browseDirectories(targetPath?: string): Promise<DirectoryListing> {
    return browseLocalDirectories(targetPath);
  }

  private refreshSharedStateFromDisk(): void {
    const disk = this.readPersistedStateFromDisk();
    if (!disk) return;
    this.state.recentPaths = mergeRecentLists(disk.recentPaths, this.state.recentPaths, 15);
    this.state.recentRemotes = mergeRecentLists(disk.recentRemotes, this.state.recentRemotes, 15);
    this.state.repoIdMap = { ...this.state.repoIdMap, ...disk.repoIdMap };
    this.state.canvasUndoMap = { ...this.state.canvasUndoMap, ...disk.canvasUndoMap };
  }

  async getInitialBundle(overrides?: InitialBundleOverrides): Promise<WorkbenchBundle> {
    this.refreshSharedStateFromDisk();
    if (overrides?.mode) this.state.activeMode = overrides.mode;
    if (overrides?.remoteRepo) {
      this.state.activeMode = "remote";
      this.state.activeRemote = normalizeGitHubSlug(overrides.remoteRepo);
      this.state.recentRemotes = pushRecentPathOrRemote(this.state.recentRemotes, this.state.activeRemote);
    }
    if (overrides?.path) {
      this.state.activeMode = "local";
    }
    this.saveState();

    const localInspection = await this.inspectLocalPath(overrides?.path || this.state.activePath);
    return {
      activeMode: this.state.activeMode,
      local: localInspection,
      recentPaths: this.state.recentPaths,
      activeRemote: this.state.activeRemote,
      recentRemotes: this.state.recentRemotes,
      hasGithubToken: this.hasConfiguredToken(),
      initialRemoteSubView: overrides?.remoteSubView || "graph",
      initialRef: overrides?.ref,
      initialBase: overrides?.base,
      initialHead: overrides?.head,
      generatedAt: Date.now()
    };
  }

  formatOpenSummary(bundle: WorkbenchBundle): string {
    if (bundle.activeMode === "remote") {
      return `Opened Git Graph in Remote GitHub mode for ${bundle.activeRemote}.`;
    }
    if (bundle.local.isGitRepo) {
      return `Opened Git Graph for local repository "${bundle.local.repoName}" (${bundle.local.resolvedPath}) on branch ${bundle.local.currentBranch}.`;
    }
    return `Opened Git Graph at folder "${bundle.local.resolvedPath}" (not a Git repository yet; user can switch folders or initialize Git in the panel).`;
  }

  async selectLocalRepo(targetPath: string): Promise<{
    local: RepoInspection;
    recentPaths: string[];
    recentRemotes: string[];
  }> {
    this.state.activeMode = "local";
    const inspection = await this.inspectLocalPath(targetPath);
    return {
      local: inspection,
      recentPaths: this.state.recentPaths,
      recentRemotes: this.state.recentRemotes
    };
  }

  async detectInProgressGitOp(repoRoot: string): Promise<InProgressGitOp> {
    return detectInProgressOp(repoRoot, runGit);
  }

  private buildLocalRichDiff(repoPath: string, base?: string, head?: string): Promise<any> {
    return buildLocalRichDiff(repoPath, runGit, base, head);
  }

  private buildLocalCanvasData(repoRoot: string, limit = 26): Promise<any> {
    return buildLocalCanvasData(this.ctx, repoRoot, limit);
  }

  private buildWorkingTreeStatus(repoRoot: string): Promise<WorkingTreeStatusSnapshot> {
    return buildWorkingTreeStatus(this.ctx, repoRoot);
  }

  async localGraphOp(args: LocalGraphOpArgs): Promise<{ data: unknown }> {
    if (!this.state.repoIdMap[args.repositoryId] && args.repoPath?.trim()) {
      const inspected = await this.inspectLocalPath(args.repoPath.trim());
      if (inspected.repoId) {
        this.state.repoIdMap[args.repositoryId] = inspected.resolvedPath;
        this.saveState();
      }
    }
    let result: unknown;
    switch (args.op) {
      case "capabilities":
        result = await this.localBackend.getCapabilities();
        break;
      case "history":
        result = await this.localBackend.getHistory(args.repositoryId, args.query ?? {});
        break;
      case "details":
        result = await this.localBackend.getCommitDetails(args.repositoryId, args.revision as GitGraphRevision);
        break;
      case "compare":
        result = await this.localBackend.compare(
          args.repositoryId,
          args.base as GitGraphRevision,
          args.head as GitGraphRevision
        );
        break;
      case "diff":
        result = await this.localBackend.getFileDiff(
          args.repositoryId,
          args.base as GitGraphRevision,
          args.head as GitGraphRevision,
          args.path || "",
          args.context
        );
        break;
      case "rich_diff": {
        const repoPath = this.state.repoIdMap[args.repositoryId];
        if (!repoPath) throw new Error("未注册的本地仓库 ID");
        result = await this.buildLocalRichDiff(
          repoPath,
          typeof args.base === "string" ? args.base : args.base?.oid,
          typeof args.head === "string" ? args.head : args.head?.oid
        );
        break;
      }
      case "canvas_data": {
        const repoPath = this.state.repoIdMap[args.repositoryId] || args.repoPath?.trim();
        if (!repoPath) throw new Error("未注册的本地仓库 ID");
        result = await this.buildLocalCanvasData(repoPath, args.limit ?? 26);
        break;
      }
      case "status_files": {
        const repoPath = this.state.repoIdMap[args.repositoryId] || args.repoPath?.trim();
        if (!repoPath) throw new Error("未注册的本地仓库 ID");
        result = await this.buildWorkingTreeStatus(repoPath);
        break;
      }
      case "worktree_diff": {
        const repoPath = this.state.repoIdMap[args.repositoryId] || args.repoPath?.trim();
        if (!repoPath) throw new Error("未注册的本地仓库 ID");
        result = await buildWorkingTreeFileDiff(
          repoPath,
          args.path || "",
          args.diffMode || "unstaged",
          runGit
        );
        break;
      }
      case "worktrees": {
        const repoPath = this.state.repoIdMap[args.repositoryId] || args.repoPath?.trim();
        if (!repoPath) throw new Error("未注册的本地仓库 ID");
        result = await listWorktrees(repoPath, runGit);
        break;
      }
      case "search_commits": {
        const repoPath = this.state.repoIdMap[args.repositoryId] || args.repoPath?.trim();
        if (!repoPath) throw new Error("未注册的本地仓库 ID");
        result = await searchLocalCommits(repoPath, args.filter || {}, runGit);
        break;
      }
    }
    return { data: result };
  }

  async runGitAction(args: GitActionArgs): Promise<GitActionResult> {
    const resolvedDir = path.resolve(args.path);
    let outputMsg = "";

    if (args.action === "open_terminal") {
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
        outputMsg = `已在 PowerShell 终端打开目录: ${workDir}`;
      } else if (process.platform === "darwin") {
        const spec = buildTerminalLaunch("darwin", workDir);
        spawn(spec.cmd, spec.args, spec.options).unref();
        outputMsg = `已在系统终端中打开：${workDir}`;
      } else {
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
        outputMsg = `已在系统终端中打开：${workDir}`;
      }
      const updated = await this.inspectLocalPath(workDir);
      return {
        text: outputMsg,
        payload: {
          ok: true,
          message: outputMsg,
          local: updated,
          recentPaths: this.state.recentPaths
        }
      };
    }

    return this.repoOpLock.withLock(resolvedDir, () =>
      this.repoWatcher.withMuted(
        () =>
          this.executeMutatingGitAction(
            args as GitActionArgs & { action: Exclude<GitActionName, "open_terminal"> },
            resolvedDir
          ),
        false
      )
    );
  }

  private async executeMutatingGitAction(
    args: GitActionArgs & { action: Exclude<GitActionName, "open_terminal"> },
    resolvedDir: string
  ): Promise<GitActionResult> {
    let outputMsg = "";

    if (args.action === "init") {
      const res = await runGit(resolvedDir, ["init"]);
      outputMsg = res.stdout.trim() || "已初始化 Git 仓库";
      const updated = await this.inspectLocalPath(resolvedDir);
      return {
        text: outputMsg,
        payload: {
          ok: true,
          message: outputMsg,
          local: updated,
          recentPaths: this.state.recentPaths
        }
      };
    }

    const inspectionBefore = await this.inspectLocalPath(resolvedDir);
    if (!inspectionBefore.isGitRepo || !inspectionBefore.repoId) {
      throw new Error(`目标目录不是 Git 仓库: ${resolvedDir}`);
    }
    const repoRoot = inspectionBefore.resolvedPath;
    const repoId = inspectionBefore.repoId;
    const prevHeadSha = inspectionBefore.headSha || "";
    const prevBranch = inspectionBefore.currentBranch || "main";
    const prevDetached = Boolean(inspectionBefore.detachedHead);

    const cleanRefArg = (val?: string) => (val || "").replace(/^[◇≋↗⑂]\s*/u, "").trim();
    const formatCheckoutSummary = (branchLabel: string, stdoutText: string) => {
      const dirtyCount = stdoutText
        .split(/\r?\n/)
        .filter((line) => /^[MADRCU]\t/.test(line)).length;
      return dirtyCount > 0
        ? `已切换到 ${branchLabel}（保留 ${dirtyCount} 个未提交改动）`
        : `已切换到 ${branchLabel}`;
    };
    const ensureCleanWorktree = (opLabel: string) => {
      if ((inspectionBefore.workingTree?.total || 0) > 0) {
        throw new Error(`执行「${opLabel}」前工作区不能有未提交改动，请先点击「暂存」或提交改动。`);
      }
    };
    const resolveFullSha = async (refName: string): Promise<string> => {
      const res = await runGit(repoRoot, ["rev-parse", "--verify", refName]);
      return res.stdout.trim();
    };
    const CONFLICT_OUTPUT_RE =
      /CONFLICT\s*\(|Automatic merge failed|fix conflicts and then commit|Resolve all conflicts manually|could not apply|Merge conflict in/i;
    const assertOnBranch = async (expectedBranch: string, opLabel: string): Promise<void> => {
      const sym = await runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
        allowFailure: true
      });
      const actual = sym.code === 0 ? sym.stdout.trim() : "";
      if (actual !== expectedBranch) {
        throw new Error(
          `执行「${opLabel}」前检测到当前分支已变为「${actual || "游离 HEAD"}」（预期「${expectedBranch}」），已中止以防跨分支误操作。`
        );
      }
    };
    const restoreBranchIfSwitched = async (switched: boolean): Promise<void> => {
      if (!switched || prevDetached || !prevBranch) return;
      try {
        const ip = await this.detectInProgressGitOp(repoRoot);
        if (ip.kind) return;
        const st = await runGit(repoRoot, ["--no-optional-locks", "status", "--porcelain=v1"], {
          allowFailure: true
        });
        if (st.code === 0 && !st.stdout.trim()) {
          await runGit(repoRoot, ["checkout", prevBranch], { allowFailure: true });
        }
      } catch {
        // best-effort recovery only
      }
    };
    const buildConflictResult = async (
      opLabel: string,
      expectedKind: "merge" | "rebase" | "cherry-pick",
      cmdOutput: string
    ): Promise<GitActionResult | null> => {
      const inProgress = await this.detectInProgressGitOp(repoRoot);
      const matchesExpected = inProgress.kind === expectedKind;
      const hasRealConflict =
        inProgress.conflictedFiles.length > 0 || CONFLICT_OUTPUT_RE.test(cmdOutput);
      if (matchesExpected && hasRealConflict) {
        const updated = await this.inspectLocalPath(repoRoot);
        const msg = `${opLabel}遇到代码冲突（${inProgress.conflictedFiles.length} 个文件），请解决后继续，或点「中止恢复」 / 让 AI 协助处理。`;
        return {
          text: msg,
          payload: {
            ok: false,
            conflict: true,
            inProgress,
            message: msg,
            local: updated,
            recentPaths: this.state.recentPaths
          }
        };
      }
      return null;
    };

    switch (args.action) {
      case "checkout": {
        const target = cleanRefArg(args.target);
        if (!target) throw new Error("未指定要切换的分支或提交");
        if (args.createTracking && target.includes("/")) {
          const localName = target.split("/").slice(1).join("/");
          const existsLocal = inspectionBefore.localBranches?.some((b) => b.name === localName);
          const res = existsLocal
            ? await runGit(repoRoot, ["checkout", localName])
            : await runGit(repoRoot, ["checkout", "--track", target]);
          outputMsg = formatCheckoutSummary(`分支 ${localName}`, res.stdout);
        } else {
          const res = await runGit(repoRoot, ["checkout", target]);
          outputMsg = formatCheckoutSummary(target, res.stdout);
        }
        if (prevHeadSha) {
          const afterHeadSha = await resolveFullSha("HEAD");
          this.recordCanvasUndo(repoId, {
            label: `切换回 ${prevDetached ? prevHeadSha.slice(0, 7) : prevBranch}`,
            action: "checkout",
            prevBranch,
            prevDetached,
            prevHeadSha,
            resultSha: afterHeadSha
          });
        }
        break;
      }
      case "create_branch": {
        const branchName = cleanRefArg(args.target);
        if (!branchName) throw new Error("请输入新分支名称");
        await runGit(repoRoot, ["check-ref-format", "--branch", branchName]);
        const cmdArgs = ["checkout", "-b", branchName];
        const sp = cleanRefArg(args.startPoint);
        if (sp) {
          cmdArgs.push(sp);
        }
        await runGit(repoRoot, cmdArgs);
        if (prevHeadSha) {
          const afterHeadSha = await resolveFullSha("HEAD");
          this.recordCanvasUndo(repoId, {
            label: `切回 ${prevDetached ? prevHeadSha.slice(0, 7) : prevBranch}`,
            action: "create_branch",
            prevBranch,
            prevDetached,
            prevHeadSha,
            resultSha: afterHeadSha
          });
        }
        outputMsg = `已创建并切换到分支 ${branchName}`;
        break;
      }
      case "delete_branch": {
        const branchName = cleanRefArg(args.target);
        if (!branchName) throw new Error("未指定要删除的分支");
        if (branchName === inspectionBefore.currentBranch) {
          throw new Error("不能删除当前正检出的分支，请先切换到其他分支");
        }
        const res = await runGit(repoRoot, ["branch", args.force ? "-D" : "-d", branchName]);
        outputMsg = (res.stdout || res.stderr).trim() || `已删除分支 ${branchName}`;
        break;
      }
      case "move_branch": {
        const branchName = cleanRefArg(args.target);
        const destRef = cleanRefArg(args.startPoint);
        if (!branchName || !destRef) throw new Error("缺少要移动的分支名称或目标提交");
        const oldBranchSha = await resolveFullSha(`refs/heads/${branchName}`);
        const destSha = await resolveFullSha(destRef);
        if (oldBranchSha === destSha) {
          outputMsg = `分支 ${branchName} 已位于 ${destSha.slice(0, 7)}`;
          break;
        }
        if (!prevDetached && branchName === prevBranch) {
          ensureCleanWorktree(`移动当前分支 ${branchName}`);
          await runGit(repoRoot, ["reset", "--hard", destSha]);
        } else {
          await runGit(repoRoot, ["branch", "-f", branchName, destSha]);
        }
        this.recordCanvasUndo(repoId, {
          label: `恢复分支 ${branchName} 到 ${oldBranchSha.slice(0, 7)}`,
          action: "move_branch",
          prevBranch,
          prevDetached,
          prevHeadSha,
          movedBranch: branchName,
          prevBranchSha: oldBranchSha,
          resultSha: destSha
        });
        outputMsg = `已将分支 ${branchName} 移动到 ${destSha.slice(0, 7)}`;
        break;
      }
      case "merge": {
        const source = cleanRefArg(args.target);
        if (!source) throw new Error("未指定要合并的源分支或提交");
        const destBranch = cleanRefArg(args.intoBranch) || prevBranch;
        if (prevDetached && !cleanRefArg(args.intoBranch)) {
          throw new Error("当前处于游离 HEAD 状态，请先切换到目标本地分支再执行合并");
        }
        const alreadyMerged = await runGit(
          repoRoot,
          ["merge-base", "--is-ancestor", source, `refs/heads/${destBranch}`],
          { allowFailure: true }
        );
        if (alreadyMerged.code === 0) {
          throw new Error(`分支「${destBranch}」已包含「${source}」的全部提交，无需重复合并。`);
        }
        ensureCleanWorktree("合并 Merge");
        const switchedBranch = destBranch !== prevBranch || prevDetached;
        if (switchedBranch) {
          await runGit(repoRoot, ["checkout", destBranch]);
        }
        await assertOnBranch(destBranch, `合并 ${source} → ${destBranch}`);
        const destBeforeSha = await resolveFullSha(`refs/heads/${destBranch}`);
        const mergeArgs = ["merge", args.noFf === false ? "--ff" : "--no-ff", "--no-edit", source];
        const res = await runGit(repoRoot, mergeArgs, { allowFailure: true });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResult(
            `合并 ${source} → ${destBranch}`,
            "merge",
            `${res.stdout}\n${res.stderr}`
          );
          if (conflictRes) return conflictRes;
          await restoreBranchIfSwitched(switchedBranch);
          throw new Error((res.stderr || res.stdout || "Merge 失败").trim());
        }
        const resultSha = await resolveFullSha(`refs/heads/${destBranch}`);
        this.recordCanvasUndo(repoId, {
          label: `撤销合并 (${source} → ${destBranch})`,
          action: "merge",
          prevBranch,
          prevDetached,
          prevHeadSha,
          movedBranch: destBranch,
          prevBranchSha: destBeforeSha,
          resultSha
        });
        outputMsg = switchedBranch
          ? `已切换到 ${destBranch} 并将 ${source} 合并到 ${destBranch}`
          : `已将 ${source} 合并到 ${destBranch}`;
        break;
      }
      case "rebase": {
        const ontoRef = cleanRefArg(args.startPoint);
        if (!ontoRef) throw new Error("未指定 Rebase 目标基准分支或提交");
        const targetBranch = cleanRefArg(args.target) || prevBranch;
        if (prevDetached && !cleanRefArg(args.target)) {
          throw new Error("当前处于游离 HEAD 状态，请先指定要变基的分支");
        }
        const alreadyBased = await runGit(
          repoRoot,
          ["merge-base", "--is-ancestor", ontoRef, `refs/heads/${targetBranch}`],
          { allowFailure: true }
        );
        if (alreadyBased.code === 0) {
          throw new Error(`分支「${targetBranch}」已经在「${ontoRef}」的基础上，无需执行变基（Rebase）。`);
        }
        ensureCleanWorktree("变基 Rebase");
        const switchedBranch = targetBranch !== prevBranch || prevDetached;
        if (switchedBranch) {
          await runGit(repoRoot, ["checkout", targetBranch]);
        }
        await assertOnBranch(targetBranch, `变基 ${targetBranch} → ${ontoRef}`);
        const targetBeforeSha = await resolveFullSha(`refs/heads/${targetBranch}`);
        const res = await runGit(repoRoot, ["-c", "core.editor=true", "rebase", ontoRef], {
          allowFailure: true,
          timeoutMs: 45_000,
          env: { ...process.env, GIT_EDITOR: ":" }
        });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResult(
            `变基 ${targetBranch} → ${ontoRef}`,
            "rebase",
            `${res.stdout}\n${res.stderr}`
          );
          if (conflictRes) return conflictRes;
          await restoreBranchIfSwitched(switchedBranch);
          throw new Error((res.stderr || res.stdout || "Rebase 失败").trim());
        }
        const resultSha = await resolveFullSha(`refs/heads/${targetBranch}`);
        this.recordCanvasUndo(repoId, {
          label: `撤销 Rebase (${targetBranch})`,
          action: "rebase",
          prevBranch,
          prevDetached,
          prevHeadSha,
          movedBranch: targetBranch,
          prevBranchSha: targetBeforeSha,
          resultSha
        });
        outputMsg = switchedBranch
          ? `已切换到 ${targetBranch} 并变基（Rebase）到 ${ontoRef} 之后`
          : `已将 ${targetBranch} 变基（Rebase）到 ${ontoRef} 之后`;
        break;
      }
      case "cherry_pick": {
        const commitSha = cleanRefArg(args.target);
        if (!commitSha) throw new Error("未指定要摘取的提交");
        const destBranch = cleanRefArg(args.intoBranch) || prevBranch;
        if (prevDetached && !cleanRefArg(args.intoBranch)) {
          throw new Error("当前处于游离 HEAD 状态，请先切换到目标分支再摘取提交");
        }
        const alreadyContained = await runGit(
          repoRoot,
          ["merge-base", "--is-ancestor", commitSha, `refs/heads/${destBranch}`],
          { allowFailure: true }
        );
        if (alreadyContained.code === 0) {
          throw new Error(`分支「${destBranch}」已包含提交 ${commitSha.slice(0, 7)}，无需重复摘取（Cherry-pick）。`);
        }
        ensureCleanWorktree("摘取提交 Cherry-pick");
        const switchedBranch = destBranch !== prevBranch || prevDetached;
        if (switchedBranch) {
          await runGit(repoRoot, ["checkout", destBranch]);
        }
        await assertOnBranch(destBranch, `Cherry-pick ${commitSha.slice(0, 7)} → ${destBranch}`);
        const destBeforeSha = await resolveFullSha(`refs/heads/${destBranch}`);
        const res = await runGit(repoRoot, ["cherry-pick", commitSha], { allowFailure: true });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResult(
            `Cherry-pick ${commitSha.slice(0, 7)}`,
            "cherry-pick",
            `${res.stdout}\n${res.stderr}`
          );
          if (conflictRes) return conflictRes;
          await restoreBranchIfSwitched(switchedBranch);
          throw new Error((res.stderr || res.stdout || "Cherry-pick 失败").trim());
        }
        const resultSha = await resolveFullSha(`refs/heads/${destBranch}`);
        this.recordCanvasUndo(repoId, {
          label: `撤销 Cherry-pick (${commitSha.slice(0, 7)})`,
          action: "cherry_pick",
          prevBranch,
          prevDetached,
          prevHeadSha,
          movedBranch: destBranch,
          prevBranchSha: destBeforeSha,
          resultSha
        });
        outputMsg = switchedBranch
          ? `已切换到 ${destBranch} 并将提交 ${commitSha.slice(0, 7)} 摘取到 ${destBranch}`
          : `已将提交 ${commitSha.slice(0, 7)} 摘取到 ${destBranch}`;
        break;
      }
      case "abort_in_progress": {
        const inProgress = await this.detectInProgressGitOp(repoRoot);
        if (!inProgress.kind) {
          outputMsg = "当前没有进行中的合并或变基操作";
          break;
        }
        if (inProgress.kind === "rebase") await runGit(repoRoot, ["rebase", "--abort"]);
        else if (inProgress.kind === "merge") await runGit(repoRoot, ["merge", "--abort"]);
        else await runGit(repoRoot, ["cherry-pick", "--abort"]);
        outputMsg = "已中止当前冲突操作并恢复到操作前状态";
        break;
      }
      case "continue_in_progress": {
        const inProgress = await this.detectInProgressGitOp(repoRoot);
        if (!inProgress.kind) {
          outputMsg = "当前没有待继续的合并或变基操作";
          break;
        }
        if (inProgress.conflictedFiles.length > 0) {
          throw new Error(
            `仍有 ${inProgress.conflictedFiles.length} 个冲突文件未标记解决：${inProgress.conflictedFiles.slice(0, 4).join(", ")}`
          );
        }
        const origHeadRes = await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "ORIG_HEAD"], {
          allowFailure: true
        });
        const undoBaseSha =
          inProgress.kind === "rebase"
            ? origHeadRes.code === 0
              ? origHeadRes.stdout.trim()
              : ""
            : prevHeadSha || (origHeadRes.code === 0 ? origHeadRes.stdout.trim() : "");
        const subCmd =
          inProgress.kind === "rebase"
            ? ["rebase", "--continue"]
            : inProgress.kind === "merge"
              ? ["commit", "--no-edit"]
              : ["cherry-pick", "--continue"];
        const res = await runGit(repoRoot, ["-c", "core.editor=true", ...subCmd], {
          allowFailure: true,
          env: { ...process.env, GIT_EDITOR: ":" }
        });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResult(
            "继续操作",
            inProgress.kind,
            `${res.stdout}\n${res.stderr}`
          );
          if (conflictRes) return conflictRes;
          throw new Error((res.stderr || res.stdout || "继续操作失败").trim());
        }
        const afterInProgress = await this.detectInProgressGitOp(repoRoot);
        if (!afterInProgress.kind && undoBaseSha) {
          const symAfter = await runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
            allowFailure: true
          });
          const finishedBranch = symAfter.code === 0 ? symAfter.stdout.trim() : "";
          const afterSha = await resolveFullSha("HEAD");
          if (finishedBranch && afterSha && afterSha !== undoBaseSha) {
            const kindLabel =
              inProgress.kind === "rebase"
                ? " Rebase "
                : inProgress.kind === "merge"
                  ? "合并"
                  : " Cherry-pick ";
            this.recordCanvasUndo(repoId, {
              label: `撤销${kindLabel} (${finishedBranch})`,
              action: inProgress.kind,
              prevBranch: finishedBranch,
              prevDetached: false,
              prevHeadSha: undoBaseSha,
              movedBranch: finishedBranch,
              prevBranchSha: undoBaseSha,
              resultSha: afterSha
            });
          }
        }
        outputMsg = "已完成合并/变基操作";
        break;
      }
      case "undo_canvas_action": {
        const stack = this.state.canvasUndoMap[repoId] ?? [];
        const entry = stack[0];
        if (!entry) throw new Error("暂无可撤销的画布操作记录");
        const inProgress = await this.detectInProgressGitOp(repoRoot);
        if (inProgress.kind) {
          throw new Error("当前正处于冲突状态，请先点击「中止恢复 (--abort)」");
        }
        // Legacy undo entries from older versions lack resultSha; refuse automatic rollback
        // instead of risking silent data loss via reset --hard / branch -f.
        if (!entry.resultSha) {
          throw new Error(
            `该撤销记录（${entry.label}）来自旧版本，缺少操作后分支尖端记录（resultSha），已拒绝自动回退；如确需回退请先备份或使用终端手动处理。`
          );
        }
        if (entry.movedBranch && entry.prevBranchSha) {
          const tipRes = await runGit(
            repoRoot,
            ["rev-parse", "--verify", `refs/heads/${entry.movedBranch}`],
            { allowFailure: true }
          );
          if (tipRes.code !== 0 || !tipRes.stdout.trim()) {
            throw new Error(
              `分支「${entry.movedBranch}」已不存在或已被重命名，无法自动回退；如确需恢复请先备份或使用终端检查 reflog。`
            );
          }
          const currentTipSha = tipRes.stdout.trim();
          if (currentTipSha !== entry.resultSha) {
            throw new Error(
              `分支「${entry.movedBranch}」在操作后又有新提交（当前 ${currentTipSha.slice(0, 7)}，记录 ${entry.resultSha.slice(0, 7)}），已拒绝自动回退；如确需回退请先备份或使用终端。`
            );
          }
        }
        if (!entry.prevDetached && entry.prevBranch && (prevDetached || entry.prevBranch !== prevBranch)) {
          const prevRefRes = await runGit(
            repoRoot,
            ["rev-parse", "--verify", `refs/heads/${entry.prevBranch}`],
            { allowFailure: true }
          );
          if (prevRefRes.code !== 0 || !prevRefRes.stdout.trim()) {
            throw new Error(`分支「${entry.prevBranch}」已不存在或已被重命名，无法切回。`);
          }
        }
        const willResetCurrentBranch = Boolean(
          entry.movedBranch && entry.prevBranchSha && !prevDetached && entry.movedBranch === prevBranch
        );
        const needsHeadChange =
          willResetCurrentBranch ||
          entry.prevHeadSha !== prevHeadSha ||
          entry.prevBranch !== prevBranch ||
          entry.prevDetached !== prevDetached;
        if (needsHeadChange) {
          ensureCleanWorktree("撤销上一步");
        }
        if (entry.movedBranch && entry.prevBranchSha) {
          if (!prevDetached && entry.movedBranch === prevBranch) {
            await runGit(repoRoot, ["reset", "--hard", entry.prevBranchSha]);
          } else {
            await runGit(repoRoot, ["branch", "-f", entry.movedBranch, entry.prevBranchSha]);
          }
        }
        if (entry.prevDetached) {
          await runGit(repoRoot, ["checkout", entry.prevHeadSha]);
        } else {
          const curAfter = await runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
            allowFailure: true
          });
          if (curAfter.stdout.trim() !== entry.prevBranch) {
            await runGit(repoRoot, ["checkout", entry.prevBranch]);
          }
        }
        this.state.canvasUndoMap[repoId] = stack.slice(1);
        this.saveState();
        outputMsg = `已执行：${entry.label}`;
        break;
      }
      case "fetch": {
        const res = await runGit(repoRoot, ["fetch", "--all", "--prune"], { timeoutMs: 45_000 });
        outputMsg = (res.stdout || res.stderr).trim() || "已完成 git fetch --all --prune";
        break;
      }
      case "pull": {
        const res = await runGit(repoRoot, ["pull", "--ff-only"], { timeoutMs: 45_000 });
        outputMsg = (res.stdout || res.stderr).trim() || "已完成 git pull --ff-only";
        break;
      }
      case "stash_push": {
        const msg = (args.message || "").trim() || `Git Graph WIP (${new Date().toLocaleTimeString()})`;
        const res = await runGit(repoRoot, ["stash", "push", "-u", "-m", msg]);
        outputMsg = (res.stdout || res.stderr).trim() || "已暂存工作区改动 (Stash)";
        break;
      }
      case "stash_pop": {
        const res = await runGit(repoRoot, ["stash", "pop"]);
        outputMsg = (res.stdout || res.stderr).trim() || "已恢复最近一次 Stash";
        break;
      }
      case "commit": {
        const summary = (args.message || "").trim();
        if (!summary) throw new Error("请输入提交说明（Summary）");
        const description = (args.description || "").trim();
        if (args.stagedOnly === true) {
          const diffCheck = await runGit(repoRoot, ["diff", "--cached", "--quiet"], { allowFailure: true });
          if (diffCheck.code === 0) {
            throw new Error("暂存区为空，请先暂存文件或代码块（Hunk）后再提交");
          }
          const commitArgs = ["commit", "-m", summary];
          if (description) commitArgs.push("-m", description);
          const commitRes = await runGit(repoRoot, commitArgs, { allowFailure: true });
          if (commitRes.code !== 0) {
            const errText = (commitRes.stderr || commitRes.stdout || "Git Commit 失败").trim();
            if (/Author identity unknown|Please tell me who you are/i.test(errText)) {
              throw new Error(
                "Git 尚未配置用户名或邮箱，请点击「终端」执行 git config --global user.name 和 user.email 后再提交。"
              );
            }
            throw new Error(errText);
          }
        } else if (Array.isArray(args.files) && args.stageAll !== true) {
          const selectedFiles = args.files.filter((f) => typeof f === "string" && f.length > 0);
          if (selectedFiles.length === 0) {
            throw new Error("请至少勾选一个要提交的文件");
          }
          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gtv-idx-"));
          const tmpIndex = path.join(tmpDir, "index");
          const idxEnv: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
          try {
            await runGit(repoRoot, ["read-tree", prevHeadSha ? "HEAD" : "--empty"], { env: idxEnv });
            await runGit(repoRoot, ["--literal-pathspecs", "add", "-A", "--", ...selectedFiles], { env: idxEnv });
            const diffCheck = await runGit(repoRoot, ["diff", "--cached", "--quiet"], {
              allowFailure: true,
              env: idxEnv
            });
            if (diffCheck.code === 0) {
              throw new Error("没有可提交的改动（工作区或所选文件无变更）");
            }
            const commitArgs = ["commit", "-m", summary];
            if (description) commitArgs.push("-m", description);
            const commitRes = await runGit(repoRoot, commitArgs, { allowFailure: true, env: idxEnv });
            if (commitRes.code !== 0) {
              const errText = (commitRes.stderr || commitRes.stdout || "Git Commit 失败").trim();
              if (/Author identity unknown|Please tell me who you are/i.test(errText)) {
                throw new Error(
                  "Git 尚未配置用户名或邮箱，请点击「终端」执行 git config --global user.name 和 user.email 后再提交。"
                );
              }
              throw new Error(errText);
            }
            await runGit(repoRoot, ["--literal-pathspecs", "reset", "--quiet", "HEAD", "--", ...selectedFiles], {
              allowFailure: true
            });
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        } else {
          await runGit(repoRoot, ["add", "-A"]);
          const diffCheck = await runGit(repoRoot, ["diff", "--cached", "--quiet"], { allowFailure: true });
          if (diffCheck.code === 0) {
            throw new Error("没有可提交的改动（工作区或所选文件无变更）");
          }
          const commitArgs = ["commit", "-m", summary];
          if (description) commitArgs.push("-m", description);
          const commitRes = await runGit(repoRoot, commitArgs, { allowFailure: true });
          if (commitRes.code !== 0) {
            const errText = (commitRes.stderr || commitRes.stdout || "Git Commit 失败").trim();
            if (/Author identity unknown|Please tell me who you are/i.test(errText)) {
              throw new Error(
                "Git 尚未配置用户名或邮箱，请点击「终端」执行 git config --global user.name 和 user.email 后再提交。"
              );
            }
            throw new Error(errText);
          }
        }
        const shaRes = await runGit(repoRoot, ["rev-parse", "--short", "HEAD"], { allowFailure: true });
        const commitSha = shaRes.code === 0 ? shaRes.stdout.trim() : undefined;
        outputMsg = commitSha ? `已创建提交 ${commitSha}：${summary}` : `已创建提交：${summary}`;
        const updated = await this.inspectLocalPath(repoRoot);
        return {
          text: outputMsg,
          payload: {
            ok: true,
            message: outputMsg,
            ...(commitSha ? { commitSha } : {}),
            local: updated,
            recentPaths: this.state.recentPaths
          }
        };
      }
      case "push": {
        if (prevDetached) {
          throw new Error("当前处于游离 HEAD 状态，请先切换到本地分支再推送。");
        }
        const branchName = cleanRefArg(args.target) || prevBranch;
        const branchItem = inspectionBefore.localBranches?.find((b) => b.name === branchName);
        const remotes = inspectionBefore.remotes ?? [];
        let remoteName: string;
        let needsUpstream: boolean;
        if (branchItem?.upstream) {
          remoteName = args.remote?.trim() || branchItem.upstream.split("/")[0];
          needsUpstream = Boolean(args.setUpstream);
        } else {
          if (remotes.length === 0) {
            throw new Error("当前仓库尚未关联远程仓库，请先点击「终端」执行 git remote add origin <仓库URL>。");
          }
          remoteName =
            args.remote?.trim() ||
            (remotes.some((r) => r.name === "origin") ? "origin" : remotes[0].name);
          needsUpstream = true;
        }
        const remoteUrl = remotes.find((r) => r.name === remoteName)?.url || "";
        const pushArgs = needsUpstream
          ? ["push", "-u", remoteName, branchName]
          : ["push", remoteName, branchName];

        let usedToken: string | undefined;
        let usedBasicAuth: string | undefined;
        let res = await runGit(repoRoot, pushArgs, { allowFailure: true, timeoutMs: 60_000 });
        if (res.code !== 0) {
          const combined = `${res.stdout}\n${res.stderr}`;
          const isAuthErr =
            /authentication failed|could not read Username|terminal prompts disabled|403|Permission denied|Invalid username/i.test(
              combined
            );
          const isGitHubHttps = /^https:\/\/github\.com\//i.test(remoteUrl);
          const token = (await this.resolveToken()).token;
          if (isAuthErr && isGitHubHttps && token) {
            usedToken = token;
            usedBasicAuth = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
            // Pass the ephemeral auth header via env-injected git config instead of argv,
            // so the base64 credential never shows up in `ps` / /proc/<pid>/cmdline.
            const pushEnv: NodeJS.ProcessEnv = {
              ...process.env,
              GIT_CONFIG_COUNT: "2",
              GIT_CONFIG_KEY_0: "core.quotepath",
              GIT_CONFIG_VALUE_0: "false",
              GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
              GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${usedBasicAuth}`
            };
            res = await runGit(repoRoot, pushArgs, { allowFailure: true, timeoutMs: 60_000, env: pushEnv });
          }
        }
        if (res.code !== 0) {
          const cleanErr = scrubSecrets((res.stderr || res.stdout || "").trim(), usedToken, usedBasicAuth);
          if (/non-fast-forward|fetch first|\[rejected\]/i.test(cleanErr)) {
            throw new Error("远端分支已有本地尚未同步的新提交（non-fast-forward），请先点击「Pull」合并后再推送。");
          }
          if (/could not read Username|terminal prompts disabled|Authentication failed|Permission denied|403/i.test(cleanErr)) {
            throw new Error(
              "Git 推送认证失败。可在「远程 GitHub → Token」配置具备 repo 权限的 GitHub Token，或点击「终端 → 系统终端」手动执行 git push 完成登录。"
            );
          }
          if (/Could not resolve host|unable to access|Failed to connect|timed out/i.test(cleanErr)) {
            throw new Error(`无法连接远程仓库，请检查网络或代理设置后重试。\n${cleanErr}`);
          }
          throw new Error(cleanErr || "Git Push 失败");
        }
        const combinedOut = scrubSecrets(`${res.stdout}\n${res.stderr}`, usedToken, usedBasicAuth);
        outputMsg = /Everything up-to-date/i.test(combinedOut)
          ? "远程分支已是最新（Everything up-to-date）"
          : needsUpstream
            ? `已推送分支 ${branchName} 到 ${remoteName} 并建立上游跟踪`
            : `已推送分支 ${branchName} 到 ${remoteName}`;
        break;
      }
      case "stage_file": {
        const safePath = assertSafeRepoRelativePath(repoRoot, args.filePath || args.target || "");
        await runGit(repoRoot, ["--literal-pathspecs", "add", "-A", "--", safePath]);
        outputMsg = `已暂存文件：${safePath}`;
        break;
      }
      case "unstage_file": {
        const safePath = assertSafeRepoRelativePath(repoRoot, args.filePath || args.target || "");
        if (prevHeadSha) {
          await runGit(repoRoot, ["--literal-pathspecs", "reset", "--quiet", "HEAD", "--", safePath]);
        } else {
          await runGit(repoRoot, ["--literal-pathspecs", "rm", "--cached", "--quiet", "--", safePath]);
        }
        outputMsg = `已取消暂存文件：${safePath}`;
        break;
      }
      case "stage_hunk": {
        const safePath = assertSafeRepoRelativePath(repoRoot, args.filePath || args.target || "");
        await applyWorkingTreeHunk(repoRoot, safePath, args.hunkIndex ?? -1, "stage", runGit, {
          diffHash: args.diffHash,
          expectedHeader: args.expectedHeader
        });
        outputMsg = `已暂存 ${safePath} 的代码块 #${(args.hunkIndex ?? 0) + 1}`;
        break;
      }
      case "unstage_hunk": {
        const safePath = assertSafeRepoRelativePath(repoRoot, args.filePath || args.target || "");
        await applyWorkingTreeHunk(repoRoot, safePath, args.hunkIndex ?? -1, "unstage", runGit, {
          diffHash: args.diffHash,
          expectedHeader: args.expectedHeader
        });
        outputMsg = `已取消暂存 ${safePath} 的代码块 #${(args.hunkIndex ?? 0) + 1}`;
        break;
      }
      case "worktree_add": {
        const res = await addWorktree(
          repoRoot,
          {
            worktreePath: args.worktreePath || "",
            target: cleanRefArg(args.target),
            createBranch: args.createBranch,
            startPoint: cleanRefArg(args.startPoint)
          },
          runGit
        );
        const updated = await this.inspectLocalPath(repoRoot);
        return {
          text: res.message,
          payload: {
            ok: true,
            message: res.message,
            worktreePath: res.createdPath,
            local: updated,
            recentPaths: this.state.recentPaths
          }
        };
      }
      case "worktree_remove": {
        const res = await removeWorktree(repoRoot, args.worktreePath || args.target || "", Boolean(args.force), runGit);
        outputMsg = res.message;
        break;
      }
      case "worktree_prune": {
        outputMsg = await pruneWorktrees(repoRoot, runGit);
        break;
      }
      default: {
        const exhaustive: never = args.action;
        throw new Error(`不支持的 Git 操作: ${String(exhaustive)}`);
      }
    }

    const updated = await this.inspectLocalPath(repoRoot);
    return {
      text: outputMsg,
      payload: {
        ok: true,
        message: outputMsg,
        local: updated,
        recentPaths: this.state.recentPaths
      }
    };
  }

  async remoteGitHubOp(args: RemoteGitHubOpArgs): Promise<RemoteGitHubResult> {
    if (args.op === "save_token") {
      const next = args.token?.trim() || undefined;
      const persist = args.persist === true;
      this.tokenStore.clearExternalCache();
      this.githubProviders.clear();
      if (persist && next) {
        // Explicit opt-in: remember on this machine in secrets.json (0600), never in state.json.
        this.state.githubToken = undefined;
        this.tokenStore.writeSecrets(next);
      } else {
        // Default: keep the token in memory for this session only and never write it to disk.
        this.state.githubToken = next;
        this.tokenStore.writeSecrets(undefined);
      }
      this.saveState();
      const resolved = await this.resolveToken();
      return {
        text: next
          ? persist
            ? "Token saved to secrets.json"
            : "Token kept in memory for this session"
          : "Token cleared",
        payload: {
          ok: true,
          hasGithubToken: Boolean(resolved.token),
          tokenSource: resolved.source,
          persisted: Boolean(persist && next)
        }
      };
    }

    const slug = normalizeGitHubSlug(args.repo || this.state.activeRemote || DEFAULT_REMOTES[0]);
    this.state.activeMode = "remote";
    const provider = this.getGitHubProvider(slug, Boolean(args.resetCache));
    const [owner, repo] = slug.split("/");

    let data: unknown;
    switch (args.op) {
      case "graph_capabilities":
        data = await provider.getCapabilities();
        break;
      case "graph_history":
        data = await provider.getHistory(args.query ?? {});
        break;
      case "graph_details":
        data = await provider.getCommitDetails(slug, args.revision as GitGraphRevision);
        break;
      case "graph_compare":
        data = await provider.compare(slug, args.base as GitGraphRevision, args.head as GitGraphRevision);
        break;
      case "graph_diff":
        data = await provider.getFileDiff(
          slug,
          args.base as GitGraphRevision,
          args.head as GitGraphRevision,
          args.path || ""
        );
        break;
      case "commits_feed": {
        const repoMeta = await this.fetchGitHubApi<any>(`/repos/${owner}/${repo}`);
        const activeRef = args.ref?.trim() || repoMeta.default_branch || "main";
        const page = Math.max(1, args.page || 1);
        const perPage = Math.min(50, Math.max(5, args.perPage || 25));
        const [commits, branches] = await Promise.all([
          this.fetchGitHubApi<any[]>(
            `/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(activeRef)}&per_page=${perPage}&page=${page}`
          ),
          this.fetchGitHubApi<any[]>(`/repos/${owner}/${repo}/branches?per_page=100`).catch(() => [])
        ]);
        data = {
          repo: slug,
          defaultBranch: repoMeta.default_branch,
          stars: repoMeta.stargazers_count,
          description: repoMeta.description,
          activeRef,
          page,
          hasMore: commits.length === perPage,
          branches: branches.map((b: any) => b.name),
          commits
        };
        break;
      }
      case "commit_diff": {
        const baseStr = typeof args.base === "string" ? args.base.trim() : "";
        const headStr = typeof args.head === "string" ? args.head.trim() : "";
        if (baseStr && headStr) {
          const cmp = await this.fetchGitHubApi<any>(
            `/repos/${owner}/${repo}/compare/${encodeURIComponent(baseStr)}...${encodeURIComponent(headStr)}`
          );
          data = { ...cmp, repo: slug, mode: "compare", baseRef: baseStr, headRef: headStr };
        } else {
          const sha = (args.sha || headStr || "HEAD").trim();
          const commitObj = await this.fetchGitHubApi<any>(
            `/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}`
          );
          const parentSha = commitObj.parents?.[0]?.sha || "";
          data = {
            repo: slug,
            mode: "single",
            html_url: commitObj.html_url,
            diff_url: commitObj.html_url ? `${commitObj.html_url}.diff` : "",
            patch_url: commitObj.html_url ? `${commitObj.html_url}.patch` : "",
            base_commit: {
              sha: parentSha || "root",
              html_url: parentSha ? `https://github.com/${slug}/commit/${parentSha}` : "",
              commit: {
                message: parentSha ? `Parent commit ${parentSha.slice(0, 7)}` : "Initial commit root",
                author: { name: commitObj.commit?.author?.name || "", date: commitObj.commit?.author?.date || "" }
              },
              author: commitObj.author
            },
            commits: [commitObj],
            total_commits: 1,
            files: (commitObj.files || []).slice(0, 80)
          };
        }
        break;
      }
    }

    return {
      text: "ok",
      payload: {
        repo: slug,
        recentRemotes: this.state.recentRemotes,
        data
      }
    };
  }

  /**
   * Unified JSON-RPC style dispatcher for any host shell
   * (VS Code Webview Extension Host, Electron IPC, HTTP standalone server, or tests).
   */
  async invoke(command: string, args: Record<string, any> = {}): Promise<any> {
    switch (command) {
      case "open_git_graph":
        return this.getInitialBundle(args as InitialBundleOverrides);
      case "app_get_state":
        return this.getInitialBundle({ path: args.path });
      case "app_poll_state":
        return this.pollRepoState(args.path);
      case "app_browse_dirs":
        return this.browseDirectories(args.path);
      case "app_select_local_repo":
        return this.selectLocalRepo(String(args.path ?? ""));
      case "app_local_graph_op":
        return this.localGraphOp(args as LocalGraphOpArgs);
      case "app_git_action":
        return (await this.runGitAction(args as GitActionArgs)).payload;
      case "app_remote_github":
        return (await this.remoteGitHubOp(args as RemoteGitHubOpArgs)).payload;
      default:
        throw new Error(`未知的 Git Workbench 命令: ${command}`);
    }
  }
}
