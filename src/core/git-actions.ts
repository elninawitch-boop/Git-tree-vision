import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { LocalGitBackend } from "@web-git-graph/node";
import { GitHubGitGraphProvider } from "@web-git-graph/web/providers/github";
import type { GitGraphRevision } from "@web-git-graph/protocol";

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

export const DEFAULT_REMOTES = [
  "GIS-Info/web-git-graph",
  "apigene/mcp-apps",
  "modelcontextprotocol/ext-apps"
];

export const LOCAL_GRAPH_OP_NAMES = [
  "capabilities",
  "history",
  "details",
  "compare",
  "diff",
  "rich_diff",
  "canvas_data",
  "status_files"
] as const;

export type LocalGraphOpName = (typeof LOCAL_GRAPH_OP_NAMES)[number];

export const GIT_ACTION_NAMES = [
  "checkout",
  "create_branch",
  "delete_branch",
  "move_branch",
  "merge",
  "rebase",
  "cherry_pick",
  "abort_in_progress",
  "continue_in_progress",
  "undo_canvas_action",
  "fetch",
  "pull",
  "stash_push",
  "stash_pop",
  "init",
  "commit",
  "push",
  "open_terminal"
] as const;

export type GitActionName = (typeof GIT_ACTION_NAMES)[number];

export const REMOTE_GITHUB_OP_NAMES = [
  "graph_capabilities",
  "graph_history",
  "graph_details",
  "graph_compare",
  "graph_diff",
  "commits_feed",
  "commit_diff",
  "save_token"
] as const;

export type RemoteGitHubOpName = (typeof REMOTE_GITHUB_OP_NAMES)[number];

export interface CanvasUndoEntry {
  id: string;
  label: string;
  action: string;
  prevBranch: string;
  prevDetached: boolean;
  prevHeadSha: string;
  movedBranch?: string;
  prevBranchSha?: string;
  /**
   * Post-operation tip SHA of `movedBranch` (for merge, rebase, cherry_pick, move_branch)
   * or post-operation `HEAD` SHA (for checkout, create_branch).
   * Legacy entries persisted in state.json without `resultSha` are rejected on undo
   * rather than risking silent data loss via `reset --hard` or `branch -f`.
   */
  resultSha?: string;
  createdAt: number;
}

export type GithubTokenSource =
  | "explicit"
  | "session"
  | "env"
  | "secrets"
  | "gh"
  | "credential-helper"
  | "none";

export interface WorkbenchState {
  activeMode: "local" | "remote";
  activePath?: string;
  recentPaths: string[];
  activeRemote: string;
  recentRemotes: string[];
  /** In-memory session token only. Never serialized into state.json. */
  githubToken?: string;
  repoIdMap: Record<string, string>;
  canvasUndoMap: Record<string, CanvasUndoEntry[]>;
}

export type PluginState = WorkbenchState;

export interface LocalBranchItem {
  name: string;
  sha: string;
  upstream?: string;
  track?: string;
  ahead?: number;
  behind?: number;
  isCurrent: boolean;
}

export interface WorkingTreeFileItem {
  path: string;
  origPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  statusLabel: string;
}

export interface WorkingTreeStatusSnapshot {
  repoRoot: string;
  currentBranch: string;
  detachedHead: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  remotes: Array<{ name: string; url: string; githubSlug?: string }>;
  hasGithubToken: boolean;
  files: WorkingTreeFileItem[];
}

export interface RemoteBranchItem {
  name: string;
  sha: string;
}

export interface RepoInspection {
  requestedPath: string;
  resolvedPath: string;
  exists: boolean;
  isGitRepo: boolean;
  repoId?: string;
  repoName?: string;
  currentBranch?: string;
  detachedHead?: boolean;
  headSha?: string;
  localBranches?: LocalBranchItem[];
  remoteBranches?: RemoteBranchItem[];
  tags?: Array<{ name: string; sha: string }>;
  remotes?: Array<{ name: string; url: string; githubSlug?: string }>;
  workingTree?: { staged: number; modified: number; untracked: number; total: number; stashCount: number };
  childGitRepos?: Array<{ name: string; path: string }>;
  error?: string;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  kind: "drive" | "shortcut" | "dir";
}

export interface DirectoryListing {
  isDrivesView: boolean;
  currentPath: string;
  parentPath: string | null;
  currentIsGitRepo: boolean;
  entries: DirectoryEntry[];
  [key: string]: unknown;
}

export interface InProgressGitOp {
  kind: "merge" | "rebase" | "cherry-pick" | null;
  conflictedFiles: string[];
}

export interface InitialBundleOverrides {
  mode?: "local" | "remote";
  path?: string;
  remoteRepo?: string;
  remoteSubView?: "graph" | "commits" | "diff";
  ref?: string;
  base?: string;
  head?: string;
}

export interface WorkbenchBundle {
  activeMode: "local" | "remote";
  local: RepoInspection;
  recentPaths: string[];
  activeRemote: string;
  recentRemotes: string[];
  hasGithubToken: boolean;
  initialRemoteSubView: "graph" | "commits" | "diff";
  initialRef?: string;
  initialBase?: string;
  initialHead?: string;
  generatedAt: number;
  [key: string]: unknown;
}

export interface LocalGraphOpArgs {
  op: LocalGraphOpName;
  repositoryId: string;
  repoPath?: string;
  query?: any;
  revision?: any;
  base?: any;
  head?: any;
  path?: string;
  context?: number;
  limit?: number;
}

export interface GitActionArgs {
  path: string;
  action: GitActionName;
  target?: string;
  startPoint?: string;
  intoBranch?: string;
  noFf?: boolean;
  createTracking?: boolean;
  force?: boolean;
  message?: string;
  description?: string;
  files?: string[];
  stageAll?: boolean;
  remote?: string;
  setUpstream?: boolean;
}

export interface GitActionPayload {
  ok: boolean;
  conflict?: boolean;
  inProgress?: InProgressGitOp;
  message: string;
  commitSha?: string;
  local: RepoInspection;
  recentPaths: string[];
  [key: string]: unknown;
}

export interface GitActionResult {
  text: string;
  payload: GitActionPayload;
}

export interface RemoteGitHubOpArgs {
  op: RemoteGitHubOpName;
  repo?: string;
  resetCache?: boolean;
  query?: any;
  revision?: any;
  base?: any;
  head?: any;
  path?: string;
  sha?: string;
  ref?: string;
  page?: number;
  perPage?: number;
  token?: string;
  /** Only for op "save_token": explicitly opt in to persisting the token to secrets.json. */
  persist?: boolean;
}

export interface RemoteGitHubResult {
  text: string;
  payload: Record<string, unknown>;
}

function makeRepoId(repoRoot: string): string {
  const norm = process.platform === "win32" ? repoRoot.toLowerCase() : repoRoot;
  const hash = crypto.createHash("sha256").update(norm).digest("hex").slice(0, 12);
  return `repo_${hash}`;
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

function pushRecent(list: string[], item: string, max = 15): string[] {
  const normItem = process.platform === "win32" ? item.toLowerCase() : item;
  const filtered = list.filter((x) => (process.platform === "win32" ? x.toLowerCase() : x) !== normItem);
  return [item, ...filtered].slice(0, max);
}

function extractGitHubSlug(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  const httpsMatch = /^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch) return httpsMatch[1];
  const sshMatch = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch) return sshMatch[1];
  return undefined;
}

export function normalizeGitHubSlug(input: string): string {
  const cleaned = input
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^git@github\.com:/i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/");
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error(`无效的 GitHub 仓库标识: "${input}"（格式应为 owner/repo 或 GitHub URL）`);
  }
  return `${parts[0]}/${parts[1]}`;
}

function tagsRefParse(stdout: string): Array<{ name: string; sha: string }> {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 60)
    .map((line) => {
      const [name, sha] = line.split("\t");
      return { name: name || "", sha: sha || "" };
    })
    .filter((t) => t.name);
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

/** Run a short-lived helper binary (e.g. `gh`) without ever blocking on user input. */
async function runHelper(
  cmd: string,
  args: string[],
  timeoutMs = 4_000
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err: any) {
    return {
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: typeof err?.stdout === "string" ? err.stdout : "",
      stderr: typeof err?.stderr === "string" ? err.stderr : err?.message ?? ""
    };
  }
}

/**
 * Read a stored https://github.com credential from the user's Git credential helper
 * (Git Credential Manager, macOS Keychain, libsecret, `store`, ...) without prompting.
 * Resolves to undefined when nothing is stored or the helper is unavailable.
 */
function readGitCredentialHelperToken(): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value?: string) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", ["-c", "credential.interactive=never", "credential", "fill"], {
        cwd: os.homedir(),
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch {
      return finish();
    }
    let stdout = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish();
    }, 5_000);
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return finish();
      const match = /^password=(.+)$/m.exec(stdout);
      finish(match && match[1].trim() ? match[1].trim() : undefined);
    });
    child.stdin?.end("protocol=https\nhost=github.com\n\n");
  });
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
  private externalTokenCache?: { token?: string; source: GithubTokenSource; at: number };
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
    this.stateFile = path.join(this.dataDir, "state.json");
    this.stateLockFile = path.join(this.dataDir, "state.json.lock");
    this.secretsFile = path.join(this.dataDir, "secrets.json");
    this.state = this.loadState();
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

  getStateSnapshot(): WorkbenchState {
    const snapshot = JSON.parse(JSON.stringify(this.state)) as WorkbenchState;
    delete snapshot.githubToken;
    return snapshot;
  }

  /**
   * Resolve the GitHub token in priority order:
   *   explicit arg → session token (in memory) → GITHUB_TOKEN env → secrets.json (opt-in) →
   *   `gh auth token` → Git credential helper (GCM / Keychain / libsecret)
   * The token itself is never logged or returned to the UI; callers only see booleans/source.
   */
  private async resolveToken(explicit?: string): Promise<{ token?: string; source: GithubTokenSource }> {
    const direct = explicit?.trim();
    if (direct) return { token: direct, source: "explicit" };
    const session = this.state.githubToken?.trim();
    if (session) return { token: session, source: "session" };
    const env = process.env.GITHUB_TOKEN?.trim();
    if (env) return { token: env, source: "env" };
    const stored = this.readStoredToken();
    if (stored) return { token: stored, source: "secrets" };
    return this.resolveExternalToken();
  }

  private async resolveExternalToken(): Promise<{ token?: string; source: GithubTokenSource }> {
    const now = Date.now();
    if (this.externalTokenCache && now - this.externalTokenCache.at < 60_000) {
      return { token: this.externalTokenCache.token, source: this.externalTokenCache.source };
    }
    let resolved: { token?: string; source: GithubTokenSource } = { source: "none" };

    // 1) GitHub CLI — reuses an existing `gh auth login` session; nothing is stored by this plugin.
    const gh = await runHelper("gh", ["auth", "token"]);
    if (gh.code === 0 && gh.stdout.trim()) {
      resolved = { token: gh.stdout.trim(), source: "gh" };
    } else {
      // 2) Git credential helper — reuses the credential `git push` already uses.
      const helperToken = await readGitCredentialHelperToken();
      if (helperToken) resolved = { token: helperToken, source: "credential-helper" };
    }
    this.externalTokenCache = { ...resolved, at: now };
    return resolved;
  }

  /** Cheap synchronous check for status payloads (never spawns helper processes). */
  private hasConfiguredToken(): boolean {
    return Boolean(
      this.state.githubToken?.trim() ||
        process.env.GITHUB_TOKEN?.trim() ||
        this.readStoredToken() ||
        this.externalTokenCache?.token
    );
  }

  private getGitHubProvider(repoInput: string, resetCache = false): GitHubGitGraphProvider {
    const slug = normalizeGitHubSlug(repoInput);
    // Cache by slug only — never keep the token in a Map key.
    const key = slug;
    if (resetCache) this.githubProviders.delete(key);
    let provider = this.githubProviders.get(key);
    if (!provider) {
      provider = new GitHubGitGraphProvider({
        repository: slug,
        token: () => this.resolveToken().then((resolved) => resolved.token),
        pageSize: 80
      });
      this.githubProviders.set(key, provider);
    }
    this.state.activeRemote = slug;
    this.state.recentRemotes = pushRecent(this.state.recentRemotes, slug);
    this.saveState();
    return provider;
  }

  private async fetchGitHubApi<T>(endpoint: string, token?: string): Promise<T> {
    const effective = (await this.resolveToken(token)).token;
    let res: Response;
    try {
      res = await fetch(`https://api.github.com${endpoint}`, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "Git-Tree-Vision-Workbench/1.0",
          ...(effective ? { Authorization: `Bearer ${effective}` } : {})
        },
        signal: AbortSignal.timeout(15_000)
      });
    } catch (err: any) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError") {
        throw new Error("GitHub API 请求超时（15 秒），请检查网络连接后重试。");
      }
      throw err;
    }
    if (!res.ok) {
      if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
        throw new Error(
          "GitHub API 匿名请求已达速率上限（60次/小时）。请在顶部工具栏点击「Token」配置 GitHub Personal Access Token（提升至 5000次/小时）。"
        );
      }
      const text = await res.text().catch(() => "");
      throw new Error(`GitHub API 请求失败 (${res.status}): ${text.slice(0, 240) || res.statusText}`);
    }
    return (await res.json()) as T;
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
    const targetRaw = (inputPath && inputPath.trim()) || this.state.activePath || process.cwd();
    const resolved = path.resolve(targetRaw);

    let stat: fs.Stats;
    try {
      stat = await fsp.stat(resolved);
    } catch {
      return {
        requestedPath: targetRaw,
        resolvedPath: resolved,
        exists: false,
        isGitRepo: false,
        error: `路径不存在或无法访问: ${resolved}`
      };
    }

    const dirPath = stat.isDirectory() ? resolved : path.dirname(resolved);
    const topRes = await runGit(dirPath, ["rev-parse", "--show-toplevel"], { allowFailure: true });

    if (topRes.code !== 0 || !topRes.stdout.trim()) {
      const bareRes = await runGit(dirPath, ["rev-parse", "--is-bare-repository"], { allowFailure: true });
      if (bareRes.code !== 0 || bareRes.stdout.trim() !== "true") {
        const childGitRepos: Array<{ name: string; path: string }> = [];
        try {
          const entries = await fsp.readdir(dirPath, { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
            const childFull = path.join(dirPath, entry.name);
            if (fs.existsSync(path.join(childFull, ".git"))) {
              childGitRepos.push({ name: entry.name, path: childFull });
            }
          }
        } catch {
          // ignore scan errors
        }
        this.state.activePath = dirPath;
        this.saveState();
        return {
          requestedPath: targetRaw,
          resolvedPath: dirPath,
          exists: true,
          isGitRepo: false,
          childGitRepos
        };
      }
    }

    const repoRoot = topRes.stdout.trim() ? path.resolve(topRes.stdout.trim()) : dirPath;
    const repoId = makeRepoId(repoRoot);
    this.state.repoIdMap[repoId] = repoRoot;
    this.state.activePath = repoRoot;
    this.state.recentPaths = pushRecent(this.state.recentPaths, repoRoot);
    this.saveState();

    const [symHead, headRev, headsRes, remotesRefRes, tagsRes, remoteVRes, statusRes, stashRes] = await Promise.all([
      runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true }),
      runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], { allowFailure: true }),
      runGit(
        repoRoot,
        [
          "for-each-ref",
          "--sort=-committerdate",
          "--format=%(refname:short)%09%(objectname:short)%09%(upstream:short)%09%(upstream:track)",
          "refs/heads"
        ],
        { allowFailure: true }
      ),
      runGit(
        repoRoot,
        ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)%09%(objectname:short)", "refs/remotes"],
        { allowFailure: true }
      ),
      runGit(
        repoRoot,
        ["for-each-ref", "--sort=-creatordate", "--format=%(refname:short)%09%(objectname:short)", "refs/tags"],
        { allowFailure: true }
      ),
      runGit(repoRoot, ["remote", "-v"], { allowFailure: true }),
      runGit(repoRoot, ["status", "--porcelain=v1", "-uall"], { allowFailure: true }),
      runGit(repoRoot, ["stash", "list"], { allowFailure: true })
    ]);

    const headSha = headRev.code === 0 ? headRev.stdout.trim() : undefined;
    const symName = symHead.code === 0 ? symHead.stdout.trim() : "";
    const detachedHead = !symName && Boolean(headSha);
    const currentBranch = symName || (headSha ? `DETACHED@${headSha.slice(0, 7)}` : "main");

    const localBranches: LocalBranchItem[] = headsRes.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, sha, upstream, track] = line.split("\t");
        const aheadMatch = track ? /ahead (\d+)/.exec(track) : null;
        const behindMatch = track ? /behind (\d+)/.exec(track) : null;
        const ahead = aheadMatch ? Number(aheadMatch[1]) : undefined;
        const behind = behindMatch ? Number(behindMatch[1]) : undefined;
        return {
          name: name || "",
          sha: sha || "",
          ...(upstream ? { upstream } : {}),
          ...(track ? { track } : {}),
          ...(ahead !== undefined ? { ahead } : {}),
          ...(behind !== undefined ? { behind } : {}),
          isCurrent: name === symName
        };
      })
      .filter((b) => b.name);

    const remoteBranches: RemoteBranchItem[] = remotesRefRes.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, sha] = line.split("\t");
        return { name: name || "", sha: sha || "" };
      })
      .filter((b) => b.name && !b.name.endsWith("/HEAD") && b.name.includes("/"));

    const tags = tagsRefParse(tagsRes.stdout);

    const remoteMap = new Map<string, string>();
    for (const line of remoteVRes.stdout.split("\n")) {
      const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line.trim());
      if (m) remoteMap.set(m[1], m[2]);
    }
    const remotes = [...remoteMap.entries()].map(([name, url]) => {
      const githubSlug = extractGitHubSlug(url);
      return { name, url, ...(githubSlug ? { githubSlug } : {}) };
    });

    for (const r of remotes) {
      if (r.githubSlug && !this.state.recentRemotes.includes(r.githubSlug)) {
        this.state.recentRemotes = pushRecent(this.state.recentRemotes, r.githubSlug);
        this.saveState();
      }
    }

    let staged = 0;
    let modified = 0;
    let untracked = 0;
    for (const line of statusRes.stdout.split("\n")) {
      if (line.length < 2) continue;
      const x = line[0];
      const y = line[1];
      if (x === "?" && y === "?") {
        untracked++;
      } else {
        if (x !== " " && x !== "?") staged++;
        if (y !== " " && y !== "?") modified++;
      }
    }
    const stashCount = stashRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean).length;

    return {
      requestedPath: targetRaw,
      resolvedPath: repoRoot,
      exists: true,
      isGitRepo: true,
      repoId,
      repoName: path.basename(repoRoot) || repoRoot,
      currentBranch,
      detachedHead,
      headSha,
      localBranches,
      remoteBranches,
      tags,
      remotes,
      workingTree: {
        staged,
        modified,
        untracked,
        total: staged + modified + untracked,
        stashCount
      }
    };
  }

  async browseDirectories(targetPath?: string): Promise<DirectoryListing> {
    if (!targetPath || targetPath === "__DRIVES__") {
      const entries: DirectoryEntry[] = [];
      const shortcuts = [
        { name: `当前工作区 (${process.cwd()})`, path: process.cwd() },
        { name: `用户主目录 (${os.homedir()})`, path: os.homedir() },
        { name: "Desktop (桌面)", path: path.join(os.homedir(), "Desktop") },
        { name: "Documents (文档)", path: path.join(os.homedir(), "Documents") },
        { name: "Downloads (下载)", path: path.join(os.homedir(), "Downloads") }
      ];
      for (const sc of shortcuts) {
        if (fs.existsSync(sc.path)) {
          entries.push({
            name: sc.name,
            path: sc.path,
            isGitRepo: fs.existsSync(path.join(sc.path, ".git")),
            kind: "shortcut"
          });
        }
      }
      if (process.platform === "win32") {
        for (let code = 65; code <= 90; code++) {
          const drive = `${String.fromCharCode(code)}:\\`;
          if (fs.existsSync(drive)) {
            entries.push({ name: `本地磁盘 (${drive})`, path: drive, isGitRepo: false, kind: "drive" });
          }
        }
      } else {
        entries.push({ name: "Root (/)", path: "/", isGitRepo: false, kind: "drive" });
      }
      return {
        isDrivesView: true,
        currentPath: "",
        parentPath: null,
        currentIsGitRepo: false,
        entries
      };
    }

    const resolved = path.resolve(targetPath);
    const parsed = path.parse(resolved);
    const isDriveRoot = resolved === parsed.root;
    const parentPath = isDriveRoot ? "__DRIVES__" : path.dirname(resolved);
    const currentIsGitRepo = fs.existsSync(path.join(resolved, ".git"));

    const SKIP_DIRS = new Set(["$recycle.bin", "system volume information", "node_modules", ".git"]);
    const rawEntries = await fsp.readdir(resolved, { withFileTypes: true });
    const dirs: DirectoryEntry[] = [];

    for (const d of rawEntries) {
      if (!d.isDirectory()) continue;
      if (SKIP_DIRS.has(d.name.toLowerCase())) continue;
      const full = path.join(resolved, d.name);
      let isGit = false;
      try {
        isGit = fs.existsSync(path.join(full, ".git"));
      } catch {
        // ignore permission error on subfolders
      }
      dirs.push({ name: d.name, path: full, isGitRepo: isGit, kind: "dir" });
    }

    dirs.sort((a, b) => {
      if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });

    return {
      isDrivesView: false,
      currentPath: resolved,
      parentPath,
      currentIsGitRepo,
      entries: dirs.slice(0, 300)
    };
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
      this.state.recentRemotes = pushRecent(this.state.recentRemotes, this.state.activeRemote);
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
    const [mergePath, rebaseMergePath, rebaseApplyPath, cherryPath, unmergedRes] = await Promise.all([
      runGit(repoRoot, ["rev-parse", "--git-path", "MERGE_HEAD"], { allowFailure: true }),
      runGit(repoRoot, ["rev-parse", "--git-path", "rebase-merge"], { allowFailure: true }),
      runGit(repoRoot, ["rev-parse", "--git-path", "rebase-apply"], { allowFailure: true }),
      runGit(repoRoot, ["rev-parse", "--git-path", "CHERRY_PICK_HEAD"], { allowFailure: true }),
      runGit(repoRoot, ["diff", "--name-only", "--diff-filter=U"], { allowFailure: true })
    ]);

    const checkExists = (p: string) => {
      const trimmed = p.trim();
      if (!trimmed) return false;
      const full = path.isAbsolute(trimmed) ? trimmed : path.resolve(repoRoot, trimmed);
      return fs.existsSync(full);
    };

    let kind: "merge" | "rebase" | "cherry-pick" | null = null;
    if (checkExists(rebaseMergePath.stdout) || checkExists(rebaseApplyPath.stdout)) kind = "rebase";
    else if (checkExists(mergePath.stdout)) kind = "merge";
    else if (checkExists(cherryPath.stdout)) kind = "cherry-pick";

    const conflictedFiles = unmergedRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    return { kind, conflictedFiles };
  }

  private async buildLocalRichDiff(repoPath: string, base?: string, head?: string): Promise<any> {
    const resolvedHead = head?.trim() || "HEAD";
    const headInfo = await runGit(repoPath, [
      "log",
      "-1",
      "--format=%H%x09%P%x09%an%x09%ae%x09%aI%x09%s",
      resolvedHead
    ]);
    const [headSha, parentsRaw, headAuthor, headEmail, headDate, headSubject] = headInfo.stdout.trim().split("\t");
    const firstParent = (parentsRaw || "").split(" ").filter(Boolean)[0];
    const resolvedBase = base?.trim() || firstParent;

    let baseMeta = {
      sha: resolvedBase || "EMPTY_TREE",
      commit: {
        message: resolvedBase ? "" : "(Initial root tree)",
        author: { name: "", date: "" }
      }
    };

    if (resolvedBase) {
      const baseInfo = await runGit(
        repoPath,
        ["log", "-1", "--format=%H%x09%an%x09%aI%x09%s", resolvedBase],
        { allowFailure: true }
      );
      if (baseInfo.code === 0 && baseInfo.stdout.trim()) {
        const [bSha, bAuthor, bDate, bSubj] = baseInfo.stdout.trim().split("\t");
        baseMeta = {
          sha: bSha,
          commit: { message: bSubj || "", author: { name: bAuthor || "", date: bDate || "" } }
        };
      }
    }

    const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const diffRange = [resolvedBase || emptyTree, headSha];

    const [nameStatusRes, numstatRes] = await Promise.all([
      runGit(repoPath, ["diff", "--no-ext-diff", "--name-status", "-M", ...diffRange]),
      runGit(repoPath, ["diff", "--no-ext-diff", "--numstat", "-M", ...diffRange])
    ]);

    const statsMap = new Map<string, { additions: number; deletions: number }>();
    for (const line of numstatRes.stdout.split("\n").filter(Boolean)) {
      const [a, d, ...rest] = line.split("\t");
      const filePath = rest.join("\t");
      statsMap.set(filePath, {
        additions: a === "-" ? 0 : Number(a) || 0,
        deletions: d === "-" ? 0 : Number(d) || 0
      });
    }

    const rawLines = nameStatusRes.stdout.split("\n").filter(Boolean).slice(0, 60);
    const results: Array<any | undefined> = new Array(rawLines.length);
    const concurrency = Math.min(4, rawLines.length);
    let nextIdx = 0;
    const worker = async () => {
      while (nextIdx < rawLines.length) {
        const index = nextIdx++;
        const line = rawLines[index];
        const parts = line.split("\t");
        const code = parts[0] || "M";
        const isRename = code.startsWith("R");
        const prevName = isRename ? parts[1] : undefined;
        const filename = isRename ? parts[2] : parts[1];
        if (!filename) continue;
        const patchRes = await runGit(
          repoPath,
          ["diff", "--no-ext-diff", "--no-color", "--unified=3", ...diffRange, "--", filename],
          { allowFailure: true }
        );
        const rawPatch = patchRes.stdout || "";
        const hunkIdx = rawPatch.indexOf("\n@@");
        const cleanPatch = hunkIdx >= 0 ? rawPatch.slice(hunkIdx + 1) : rawPatch.startsWith("@@") ? rawPatch : "";
        const st = statsMap.get(filename) || { additions: 0, deletions: 0 };
        const status = code.startsWith("A")
          ? "added"
          : code.startsWith("D")
            ? "removed"
            : isRename
              ? "renamed"
              : "modified";
        results[index] = {
          filename,
          ...(prevName ? { previous_filename: prevName } : {}),
          status,
          additions: st.additions,
          deletions: st.deletions,
          changes: st.additions + st.deletions,
          patch: cleanPatch.slice(0, 40_000)
        };
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const files = results.filter(Boolean);

    return {
      source: "local",
      repoName: path.basename(repoPath),
      base_commit: baseMeta,
      commits: [
        {
          sha: headSha,
          commit: {
            message: headSubject || "",
            author: { name: headAuthor || "Unknown", email: headEmail || "", date: headDate || "" }
          }
        }
      ],
      total_commits: 1,
      files
    };
  }

  private async buildLocalCanvasData(repoRoot: string, limit = 26): Promise<any> {
    const inspection = await this.inspectLocalPath(repoRoot);
    if (!inspection.isGitRepo || !inspection.repoId) {
      throw new Error(`目标目录不是 Git 仓库: ${repoRoot}`);
    }

    const maxCount = Math.max(8, Math.min(45, limit));
    const [logRes, inProgress] = await Promise.all([
      inspection.headSha || inspection.localBranches?.length || inspection.remoteBranches?.length
        ? runGit(
            repoRoot,
            [
              "log",
              "--topo-order",
              `--max-count=${maxCount}`,
              "--format=%H%x09%P%x09%an%x09%ae%x09%aI%x09%cI%x09%s",
              "--branches",
              "--remotes",
              "--tags",
              ...(inspection.headSha ? [inspection.headSha] : [])
            ],
            { allowFailure: false }
          )
        : Promise.resolve({ code: 0, stdout: "", stderr: "" }),
      this.detectInProgressGitOp(repoRoot)
    ]);

    const commits =
      logRes.code === 0
        ? logRes.stdout
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
              const [oid, parentsRaw, authorName, authorEmail, authoredAt, committedAt, ...subjParts] =
                line.split("\t");
              return {
                oid: oid || "",
                parents: (parentsRaw || "").split(" ").filter(Boolean),
                authorName: authorName || "Unknown",
                authorEmail: authorEmail || "",
                authoredAt: authoredAt || "",
                committedAt: committedAt || "",
                subject: subjParts.join("\t") || "(无提交说明)"
              };
            })
            .filter((c) => c.oid)
        : [];

    const [headsFullRes, remotesFullRes, tagsFullRes] = await Promise.all([
      runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/heads"], {
        allowFailure: true
      }),
      runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/remotes"], {
        allowFailure: true
      }),
      runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/tags"], {
        allowFailure: true
      })
    ]);

    const parseFullRefs = (stdout: string, skipRemoteHead = false) =>
      stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const [name, sha] = line.split("\t");
          return { name: name || "", sha: sha || "" };
        })
        .filter((r) => r.name && r.sha && (!skipRemoteHead || (!r.name.endsWith("/HEAD") && r.name.includes("/"))));

    const undoStack = this.state.canvasUndoMap[inspection.repoId] ?? [];

    return {
      repoId: inspection.repoId,
      repoName: inspection.repoName,
      resolvedPath: inspection.resolvedPath,
      currentBranch: inspection.currentBranch,
      detachedHead: Boolean(inspection.detachedHead),
      headSha: inspection.headSha || "",
      workingTree: inspection.workingTree,
      commits,
      localBranches: parseFullRefs(headsFullRes.stdout),
      remoteBranches: parseFullRefs(remotesFullRes.stdout, true),
      tags: parseFullRefs(tagsFullRes.stdout).slice(0, 40),
      inProgress,
      undoTop: undoStack[0] ? { id: undoStack[0].id, label: undoStack[0].label, action: undoStack[0].action } : null
    };
  }

  private async buildWorkingTreeStatus(repoRoot: string): Promise<WorkingTreeStatusSnapshot> {
    const inspection = await this.inspectLocalPath(repoRoot);
    if (!inspection.isGitRepo || !inspection.repoId) {
      throw new Error(`目标目录不是 Git 仓库: ${repoRoot}`);
    }
    const statusRes = await runGit(
      inspection.resolvedPath,
      ["status", "--porcelain=v1", "-z", "-uall"],
      { allowFailure: true }
    );
    const tokens = statusRes.stdout.split("\0");
    const files: WorkingTreeFileItem[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const X = entry[0];
      const Y = entry[1];
      const filePath = entry.slice(3);
      let origPath: string | undefined;
      if (X === "R" || Y === "R" || X === "C" || Y === "C") {
        if (i + 1 < tokens.length) {
          origPath = tokens[i + 1];
          i++;
        }
      }
      const untracked = X === "?" && Y === "?";
      const staged = !untracked && X !== " ";
      const unstaged = !untracked && Y !== " ";
      const isConflict =
        X === "U" || Y === "U" || (X === "A" && Y === "A") || (X === "D" && Y === "D");
      let statusLabel = "修改";
      if (isConflict) statusLabel = "冲突";
      else if (untracked) statusLabel = "未跟踪";
      else if (X === "R" || Y === "R") statusLabel = "重命名";
      else if (X === "D" || Y === "D") statusLabel = "删除";
      else if (X === "A" || Y === "A") statusLabel = "新增";

      files.push({
        path: filePath,
        ...(origPath ? { origPath } : {}),
        indexStatus: X,
        worktreeStatus: Y,
        staged,
        unstaged,
        untracked,
        statusLabel
      });
    }

    const activeBranch = inspection.localBranches?.find((b) => b.isCurrent);
    return {
      repoRoot: inspection.resolvedPath,
      currentBranch: inspection.currentBranch || "main",
      detachedHead: Boolean(inspection.detachedHead),
      ...(activeBranch?.upstream ? { upstream: activeBranch.upstream } : {}),
      ahead: activeBranch?.ahead ?? 0,
      behind: activeBranch?.behind ?? 0,
      remotes: inspection.remotes ?? [],
      hasGithubToken: this.hasConfiguredToken(),
      files
    };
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
    const buildConflictResult = async (opLabel: string): Promise<GitActionResult | null> => {
      const [inProgress, updated] = await Promise.all([
        this.detectInProgressGitOp(repoRoot),
        this.inspectLocalPath(repoRoot)
      ]);
      if (inProgress.kind) {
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
        if (destBranch !== prevBranch || prevDetached) {
          await runGit(repoRoot, ["checkout", destBranch]);
        }
        const destBeforeSha = await resolveFullSha(`refs/heads/${destBranch}`);
        const mergeArgs = ["merge", args.noFf === false ? "--ff" : "--no-ff", "--no-edit", source];
        const res = await runGit(repoRoot, mergeArgs, { allowFailure: true });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResult(`合并 ${source} → ${destBranch}`);
          if (conflictRes) return conflictRes;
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
        outputMsg = `已将 ${source} 合并到 ${destBranch}`;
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
        if (targetBranch !== prevBranch || prevDetached) {
          await runGit(repoRoot, ["checkout", targetBranch]);
        }
        const targetBeforeSha = await resolveFullSha(`refs/heads/${targetBranch}`);
        const res = await runGit(repoRoot, ["-c", "core.editor=true", "rebase", ontoRef], {
          allowFailure: true,
          timeoutMs: 45_000
        });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResult(`变基 ${targetBranch} → ${ontoRef}`);
          if (conflictRes) return conflictRes;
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
        outputMsg = `已将 ${targetBranch} 变基（Rebase）到 ${ontoRef} 之后`;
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
        if (destBranch !== prevBranch || prevDetached) {
          await runGit(repoRoot, ["checkout", destBranch]);
        }
        const destBeforeSha = await resolveFullSha(`refs/heads/${destBranch}`);
        const res = await runGit(repoRoot, ["cherry-pick", commitSha], { allowFailure: true });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResult(`Cherry-pick ${commitSha.slice(0, 7)}`);
          if (conflictRes) return conflictRes;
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
        outputMsg = `已将提交 ${commitSha.slice(0, 7)} 摘取到 ${destBranch}`;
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
        const subCmd =
          inProgress.kind === "rebase"
            ? ["rebase", "--continue"]
            : inProgress.kind === "merge"
              ? ["merge", "--continue"]
              : ["cherry-pick", "--continue"];
        const res = await runGit(repoRoot, ["-c", "core.editor=true", ...subCmd], { allowFailure: true });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResult("继续操作");
          if (conflictRes) return conflictRes;
          throw new Error((res.stderr || res.stdout || "继续操作失败").trim());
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
        if (Array.isArray(args.files) && args.stageAll !== true) {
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

        const scrubSecrets = (text: string, token?: string, basicAuth?: string): string => {
          let out = text;
          if (basicAuth) out = out.split(basicAuth).join("***");
          if (token) out = out.split(token).join("***");
          return out;
        };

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
      this.externalTokenCache = undefined;
      this.githubProviders.clear();
      if (persist && next) {
        // Explicit opt-in: remember on this machine in secrets.json (0600), never in state.json.
        this.state.githubToken = undefined;
        this.writeSecrets(next);
      } else {
        // Default: keep the token in memory for this session only and never write it to disk.
        this.state.githubToken = next;
        this.writeSecrets(undefined);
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
