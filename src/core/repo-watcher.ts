import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const WATCHED_ROOT_FILES = new Set([
  "HEAD",
  "index",
  "packed-refs",
  "FETCH_HEAD",
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "ORIG_HEAD"
]);

const REF_TOP_DIRS = ["heads", "remotes", "tags"] as const;
const MAX_REF_SUBDIR_DEPTH = 4;

export interface RepoVersionSnapshot {
  repoRoot: string;
  branch: string;
  headSha: string;
  refsHash: string;
  workingTreeTotal: number;
  version: string;
}

export interface RepoWatchEvent {
  repoRoot: string;
  timestamp: number;
}

function sha256Short(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}

async function execGitQuiet(repoRoot: string, args: string[]): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoRoot, ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.quotepath",
        GIT_CONFIG_VALUE_0: "false"
      }
    });
    return { code: 0, stdout: stdout || "" };
  } catch (err: any) {
    return {
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: typeof err?.stdout === "string" ? err.stdout : ""
    };
  }
}

export function hasRepoVersionChanged(
  prev: RepoVersionSnapshot | null | undefined,
  next: RepoVersionSnapshot | null | undefined
): boolean {
  if (!prev && !next) return false;
  if (!prev || !next) return true;
  return prev.repoRoot !== next.repoRoot || prev.version !== next.version;
}

/**
 * Resolve both `--absolute-git-dir` and `--git-common-dir` so normal repos,
 * linked worktrees (where `.git` is a file), and submodules all work reliably.
 */
export async function resolveGitDirs(
  repoRoot: string
): Promise<{ gitDir: string; commonDir: string } | undefined> {
  const [gitDirRes, commonDirRes] = await Promise.all([
    execGitQuiet(repoRoot, ["rev-parse", "--absolute-git-dir"]),
    execGitQuiet(repoRoot, ["rev-parse", "--git-common-dir"])
  ]);
  if (gitDirRes.code !== 0) return undefined;
  const gitDirRaw = gitDirRes.stdout.trim();
  if (!gitDirRaw) return undefined;
  const gitDir = path.resolve(gitDirRaw);
  const commonRaw = commonDirRes.code === 0 ? commonDirRes.stdout.trim() : "";
  const commonDir = commonRaw
    ? path.isAbsolute(commonRaw)
      ? path.resolve(commonRaw)
      : path.resolve(repoRoot, commonRaw)
    : gitDir;
  return { gitDir, commonDir };
}

/**
 * Compute a lightweight repository version fingerprint (much cheaper than full `inspectLocalPath`).
 */
export async function computeRepoVersion(repoRoot: string): Promise<RepoVersionSnapshot | undefined> {
  const resolved = path.resolve(repoRoot);
  const [branchRes, refsRes, statusRes] = await Promise.all([
    execGitQuiet(resolved, ["rev-parse", "--abbrev-ref", "HEAD"]),
    execGitQuiet(resolved, ["show-ref", "--head"]),
    execGitQuiet(resolved, ["status", "--porcelain=v1", "--untracked-files=normal"])
  ]);
  if (refsRes.code !== 0 && branchRes.code !== 0 && statusRes.code !== 0) {
    return undefined;
  }

  let headSha = "";
  for (const line of refsRes.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([0-9a-f]{40,64})\s+HEAD$/i.exec(trimmed);
    if (match) {
      headSha = match[1];
      break;
    }
  }

  const branch = branchRes.code === 0 ? branchRes.stdout.trim() || "HEAD" : "HEAD";
  const refsHash = sha256Short(refsRes.stdout);
  const statusLines = statusRes.stdout.split(/\r?\n/).filter((l) => l.length >= 2);
  const workingTreeTotal = statusLines.length;
  const statusHash = sha256Short(statusRes.stdout);
  const version = sha256Short([branch, headSha, refsHash, statusHash].join("\0"));

  return {
    repoRoot: resolved,
    branch,
    headSha,
    refsHash,
    workingTreeTotal,
    version
  };
}

/**
 * Non-recursive, debounced `.git` watcher with self-write muting.
 *
 * Explicitly avoids watching `.git/objects/` so large fetches or GC runs never
 * produce event storms. Watches gitdir root + `refs/{heads,remotes,tags}` (including
 * nested ref subdirectories for slashed branch names).
 */
export class RepoWatcher {
  private readonly debounceMs: number;
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private watchedRepo?: string;
  private onChange?: (ev: RepoWatchEvent) => void;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private muteDepth = 0;
  private pendingWhileMuted = false;
  private disposed = true;

  constructor(options: { debounceMs?: number } = {}) {
    this.debounceMs = Math.max(20, options.debounceMs ?? 220);
  }

  getWatchedRepo(): string | undefined {
    return this.watchedRepo;
  }

  async watch(repoRoot: string, onChange: (ev: RepoWatchEvent) => void): Promise<void> {
    this.dispose();
    const resolved = path.resolve(repoRoot);
    this.disposed = false;
    this.watchedRepo = resolved;
    this.onChange = onChange;

    const dirs = await resolveGitDirs(resolved);
    if (!dirs || this.disposed || this.watchedRepo !== resolved) {
      if (!dirs && this.watchedRepo === resolved) {
        this.dispose();
      }
      return;
    }

    // 1. Watch gitdir root (non-recursive) for HEAD, index, packed-refs, merge/rebase state files.
    this.attachDirWatcher(dirs.gitDir, (filename) => {
      if (!filename) return true;
      const base = path.basename(filename);
      if (base.endsWith(".lock")) return false;
      return WATCHED_ROOT_FILES.has(base);
    });

    // 2. For linked worktrees where commonDir differs from gitDir, also watch commonDir for packed-refs.
    if (dirs.commonDir !== dirs.gitDir) {
      this.attachDirWatcher(dirs.commonDir, (filename) => {
        if (!filename) return true;
        const base = path.basename(filename);
        if (base.endsWith(".lock")) return false;
        return base === "packed-refs" || base === "HEAD";
      });
    }

    // 3. Watch refs/{heads,remotes,tags} non-recursively per directory up to MAX_REF_SUBDIR_DEPTH.
    const refsRoot = path.join(dirs.commonDir, "refs");
    for (const top of REF_TOP_DIRS) {
      const topDir = path.join(refsRoot, top);
      this.watchRefDirTree(topDir, 0);
    }
  }

  mute(): void {
    this.muteDepth += 1;
  }

  unmute(emitIfPending = true): void {
    if (this.muteDepth === 0) return;
    this.muteDepth -= 1;
    if (this.muteDepth === 0) {
      const shouldEmit = this.pendingWhileMuted || emitIfPending;
      this.pendingWhileMuted = false;
      if (shouldEmit && !this.disposed && this.watchedRepo && this.onChange) {
        this.scheduleEmit();
      }
    }
  }

  async withMuted<T>(fn: () => Promise<T>, emitAfter = true): Promise<T> {
    this.mute();
    try {
      return await fn();
    } finally {
      this.unmute(emitAfter);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.watchedRepo = undefined;
    this.onChange = undefined;
    this.pendingWhileMuted = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // ignore close errors
      }
    }
    this.watchers.clear();
  }

  private watchRefDirTree(dirPath: string, depth: number): void {
    if (this.disposed || depth > MAX_REF_SUBDIR_DEPTH) return;
    if (!fs.existsSync(dirPath)) return;
    this.attachDirWatcher(dirPath, (filename) => {
      if (filename && filename.endsWith(".lock")) return false;
      if (filename && depth < MAX_REF_SUBDIR_DEPTH) {
        const candidate = path.join(dirPath, filename);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
            this.watchRefDirTree(candidate, depth + 1);
          }
        } catch {
          // ignore transient filesystem race
        }
      }
      return true;
    });
    try {
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          this.watchRefDirTree(path.join(dirPath, entry.name), depth + 1);
        }
      }
    } catch {
      // ignore permission/race errors
    }
  }

  private attachDirWatcher(dirPath: string, accept: (filename: string | null) => boolean): void {
    const key = process.platform === "win32" ? path.resolve(dirPath).toLowerCase() : path.resolve(dirPath);
    if (this.watchers.has(key) || !fs.existsSync(dirPath)) return;
    try {
      const watcher = fs.watch(dirPath, { persistent: false }, (_eventType, rawFilename) => {
        if (this.disposed) return;
        const filename = rawFilename ? String(rawFilename) : null;
        if (!accept(filename)) return;
        if (this.muteDepth > 0) {
          this.pendingWhileMuted = true;
          return;
        }
        this.scheduleEmit();
      });
      watcher.on("error", () => {
        // Swallow transient watcher errors (e.g. directory removed during branch pruning).
      });
      this.watchers.set(key, watcher);
    } catch {
      // ignore unwatcheable directory
    }
  }

  private scheduleEmit(): void {
    if (this.disposed || !this.watchedRepo || !this.onChange) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    const targetRepo = this.watchedRepo;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (this.disposed || this.watchedRepo !== targetRepo || !this.onChange) return;
      this.onChange({ repoRoot: targetRepo, timestamp: Date.now() });
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }
}
