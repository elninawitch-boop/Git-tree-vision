import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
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
const MAX_WORKTREE_DEPTH = 4;
const MAX_WORKTREE_WATCHERS = 150;
const MAX_DIRTY_STAT_FILES = 500;
const MAX_DIRTY_HASH_FILES = 200;
const MAX_DIRTY_HASH_FILE_BYTES = 64 * 1024;
const MAX_DIRTY_HASH_TOTAL_BYTES = 1 * 1024 * 1024;
const UNTRACKED_STAT_ONLY_THRESHOLD = 100;

export interface PrioritizedDirtyStatus {
  workingTreeTotal: number;
  trackedCount: number;
  untrackedCount: number;
  entries: Array<{ path: string; tracked: boolean }>;
}

/**
 * Prioritize tracked modified files ahead of untracked files when building the
 * dirty-file stat/hash budget so large untracked directories never starve
 * content-hash detection on tracked edits.
 */
export function prioritizeDirtyStatusPaths(
  statusPorcelainZ: string,
  maxStatFiles = MAX_DIRTY_STAT_FILES
): PrioritizedDirtyStatus {
  const tokens = statusPorcelainZ.split("\0");
  const trackedPaths: string[] = [];
  const untrackedPaths: string[] = [];
  const seen = new Set<string>();
  let workingTreeTotal = 0;
  let trackedCount = 0;
  let untrackedCount = 0;

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const relPath = entry.slice(3);
    const isUntracked = x === "?" && y === "?";
    workingTreeTotal += 1;
    if (isUntracked) untrackedCount += 1;
    else trackedCount += 1;

    if (relPath && !seen.has(relPath)) {
      seen.add(relPath);
      if (isUntracked) {
        if (untrackedPaths.length < maxStatFiles) untrackedPaths.push(relPath);
      } else {
        if (trackedPaths.length < maxStatFiles) trackedPaths.push(relPath);
      }
    }
    if ((x === "R" || y === "R" || x === "C" || y === "C") && i + 1 < tokens.length) {
      i += 1;
    }
  }

  const entries: Array<{ path: string; tracked: boolean }> = [];
  for (const p of trackedPaths) {
    if (entries.length >= maxStatFiles) break;
    entries.push({ path: p, tracked: true });
  }
  for (const p of untrackedPaths) {
    if (entries.length >= maxStatFiles) break;
    entries.push({ path: p, tracked: false });
  }

  return { workingTreeTotal, trackedCount, untrackedCount, entries };
}

const IGNORED_WORKTREE_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  ".gradle",
  ".idea",
  ".vs",
  ".tmp-test",
  ".tmp-verify",
  ".tmp-e2e"
]);

function isIgnoredWorktreeDirName(name: string): boolean {
  const lower = name.toLowerCase();
  return IGNORED_WORKTREE_DIRS.has(lower) || lower.startsWith(".tmp-");
}

function isIgnoredWorktreeFilename(filename: string | null): boolean {
  if (!filename) return false;
  const base = path.basename(filename).toLowerCase();
  if (!base) return true;
  if (base === ".git" || base === ".ds_store" || base === "thumbs.db" || base === "4913") {
    return true;
  }
  if (
    base.endsWith(".lock") ||
    base.endsWith(".tmp") ||
    base.endsWith(".temp") ||
    base.endsWith(".swp") ||
    base.endsWith(".swo") ||
    base.endsWith(".swx") ||
    base.endsWith(".bak") ||
    base.endsWith("~") ||
    base.startsWith(".#") ||
    (base.startsWith("#") && base.endsWith("#"))
  ) {
    return true;
  }
  return false;
}

export interface RepoVersionSnapshot {
  repoRoot: string;
  branch: string;
  headSha: string;
  refsHash: string;
  workingTreeTotal: number;
  version: string;
}

export interface PrecomputedRepoVersionInputs {
  branch?: string;
  showRefOutput?: string;
  statusPorcelainZ?: string;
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
        GIT_OPTIONAL_LOCKS: "0",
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
 * Fast-path synchronous `.git` directory / `gitdir:` file resolver to avoid spawning
 * `git rev-parse` subprocesses on normal repos and linked worktrees.
 */
export function resolveGitDirsSync(
  repoRoot: string
): { gitDir: string; commonDir: string } | undefined {
  const resolvedRoot = path.resolve(repoRoot);
  const dotGit = path.join(resolvedRoot, ".git");
  try {
    const stat = fs.lstatSync(dotGit);
    if (stat.isDirectory()) {
      return { gitDir: dotGit, commonDir: dotGit };
    }
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      if (!match) return undefined;
      const rawGitDir = match[1].trim();
      const gitDir = path.isAbsolute(rawGitDir)
        ? path.resolve(rawGitDir)
        : path.resolve(resolvedRoot, rawGitDir);
      let commonDir = gitDir;
      const commonDirFile = path.join(gitDir, "commondir");
      try {
        if (fs.existsSync(commonDirFile)) {
          const rawCommon = fs.readFileSync(commonDirFile, "utf8").trim();
          if (rawCommon) {
            commonDir = path.isAbsolute(rawCommon)
              ? path.resolve(rawCommon)
              : path.resolve(gitDir, rawCommon);
          }
        }
      } catch {
        commonDir = gitDir;
      }
      return { gitDir, commonDir };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Resolve both `--absolute-git-dir` and `--git-common-dir` so normal repos,
 * linked worktrees (where `.git` is a file), and submodules all work reliably.
 */
export async function resolveGitDirs(
  repoRoot: string
): Promise<{ gitDir: string; commonDir: string } | undefined> {
  const fast = resolveGitDirsSync(repoRoot);
  if (fast) return fast;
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
 * Callers that already executed `show-ref --head` or `status --porcelain=v1 -z --untracked-files=all`
 * can pass them via `precomputed` to avoid spawning redundant git subprocesses while keeping
 * an identical version hash.
 */
export async function computeRepoVersion(
  repoRoot: string,
  precomputed?: PrecomputedRepoVersionInputs
): Promise<RepoVersionSnapshot | undefined> {
  const resolved = path.resolve(repoRoot);
  const [branchRes, refsRes, statusRes] = await Promise.all([
    precomputed?.branch !== undefined
      ? Promise.resolve({ code: 0, stdout: precomputed.branch })
      : execGitQuiet(resolved, ["rev-parse", "--abbrev-ref", "HEAD"]),
    precomputed?.showRefOutput !== undefined
      ? Promise.resolve({ code: 0, stdout: precomputed.showRefOutput })
      : execGitQuiet(resolved, ["show-ref", "--head"]),
    precomputed?.statusPorcelainZ !== undefined
      ? Promise.resolve({ code: 0, stdout: precomputed.statusPorcelainZ })
      : execGitQuiet(resolved, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"])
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

  const { workingTreeTotal, untrackedCount, entries: prioritizedDirty } =
    prioritizeDirtyStatusPaths(statusRes.stdout, MAX_DIRTY_STAT_FILES);
  const skipUntrackedContentHash = untrackedCount > UNTRACKED_STAT_ONLY_THRESHOLD;

  const dirtyEntries: string[] = [];
  let hashedFiles = 0;
  let hashedBytes = 0;
  for (const { path: relPath, tracked } of prioritizedDirty) {
    const fullPath = path.join(resolved, relPath);
    try {
      const st = await fsp.lstat(fullPath);
      if (st.isFile()) {
        let stamp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
        const allowContentHash = tracked || !skipUntrackedContentHash;
        if (
          allowContentHash &&
          st.size <= MAX_DIRTY_HASH_FILE_BYTES &&
          hashedFiles < MAX_DIRTY_HASH_FILES &&
          hashedBytes + st.size <= MAX_DIRTY_HASH_TOTAL_BYTES
        ) {
          try {
            const buf = await fsp.readFile(fullPath);
            hashedFiles += 1;
            hashedBytes += buf.length;
            const contentHash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
            stamp += `:${contentHash}`;
          } catch {
            // keep stat-based stamp if file disappears mid-read
          }
        }
        dirtyEntries.push(`${relPath}\tfile:${stamp}`);
      } else if (st.isSymbolicLink()) {
        dirtyEntries.push(`${relPath}\tlink:${st.size}:${st.mtimeMs}`);
      } else {
        dirtyEntries.push(`${relPath}\tother:${st.size}:${st.mtimeMs}`);
      }
    } catch {
      dirtyEntries.push(`${relPath}\tmissing`);
    }
  }

  const statusHash = sha256Short(statusRes.stdout + "\0" + dirtyEntries.join("\n"));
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
 * Non-recursive, debounced `.git` + bounded working-tree watcher with self-write muting.
 *
 * Explicitly avoids watching `.git/objects/` and heavy generated directories (`node_modules`,
 * `dist`, `build`, etc.) so large fetches, GC runs, or builds never produce event storms.
 */
export class RepoWatcher {
  private readonly debounceMs: number;
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private watchedRepo?: string;
  private attachedRepo?: string;
  private onChange?: (ev: RepoWatchEvent) => void;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private muteDepth = 0;
  private pendingWhileMuted = false;
  private watchEpoch = 0;
  private disposed = true;

  constructor(options: { debounceMs?: number } = {}) {
    this.debounceMs = Math.max(20, options.debounceMs ?? 220);
  }

  getAttachedRepo(): string | undefined {
    return this.attachedRepo;
  }

  getWatchedRepo(): string | undefined {
    return this.attachedRepo;
  }

  async watch(repoRoot: string, onChange: (ev: RepoWatchEvent) => void): Promise<void> {
    this.dispose();
    const myEpoch = this.watchEpoch;
    const resolved = path.resolve(repoRoot);
    this.disposed = false;
    this.watchedRepo = resolved;
    this.onChange = onChange;

    let dirs = resolveGitDirsSync(resolved);
    if (!dirs) {
      dirs = await resolveGitDirs(resolved);
    }
    if (!dirs || this.disposed || this.watchEpoch !== myEpoch || this.watchedRepo !== resolved) {
      if (!dirs && this.watchEpoch === myEpoch) {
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

    // 4. Watch working tree (bounded depth & count, skipping .git / node_modules / build outputs).
    this.watchWorktreeDirTree(resolved, 0, { count: 0 });

    this.attachedRepo = resolved;
  }

  mute(): void {
    this.muteDepth += 1;
  }

  unmute(forceEmit = false): void {
    if (this.muteDepth === 0) return;
    this.muteDepth -= 1;
    if (this.muteDepth === 0) {
      const shouldEmit = this.pendingWhileMuted || forceEmit;
      this.pendingWhileMuted = false;
      if (shouldEmit && !this.disposed && this.watchedRepo && this.onChange) {
        this.scheduleEmit();
      }
    }
  }

  async withMuted<T>(fn: () => Promise<T>, forceEmitAfter = false): Promise<T> {
    const epoch = this.watchEpoch;
    this.mute();
    try {
      return await fn();
    } finally {
      if (this.watchEpoch === epoch) {
        this.unmute(forceEmitAfter);
      }
    }
  }

  dispose(): void {
    this.watchEpoch += 1;
    this.disposed = true;
    this.watchedRepo = undefined;
    this.attachedRepo = undefined;
    this.onChange = undefined;
    this.muteDepth = 0;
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

  private watchWorktreeDirTree(dirPath: string, depth: number, counter: { count: number }): void {
    if (this.disposed || depth > MAX_WORKTREE_DEPTH || counter.count >= MAX_WORKTREE_WATCHERS) return;
    if (!fs.existsSync(dirPath)) return;
    const added = this.attachDirWatcher(dirPath, (filename) => {
      if (isIgnoredWorktreeFilename(filename)) return false;
      if (filename && isIgnoredWorktreeDirName(filename)) return false;
      if (filename && depth < MAX_WORKTREE_DEPTH && counter.count < MAX_WORKTREE_WATCHERS) {
        const candidate = path.join(dirPath, filename);
        try {
          const st = fs.lstatSync(candidate);
          if (st.isDirectory() && !isIgnoredWorktreeDirName(path.basename(candidate))) {
            this.watchWorktreeDirTree(candidate, depth + 1, counter);
          }
        } catch {
          // ignore transient filesystem race
        }
      }
      return true;
    });
    if (added) {
      counter.count += 1;
    }
    try {
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (counter.count >= MAX_WORKTREE_WATCHERS) break;
        if (!entry.isDirectory()) continue;
        if (isIgnoredWorktreeDirName(entry.name)) continue;
        this.watchWorktreeDirTree(path.join(dirPath, entry.name), depth + 1, counter);
      }
    } catch {
      // ignore permission/race errors
    }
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

  private attachDirWatcher(dirPath: string, accept: (filename: string | null) => boolean): boolean {
    const key = process.platform === "win32" ? path.resolve(dirPath).toLowerCase() : path.resolve(dirPath);
    if (this.watchers.has(key) || !fs.existsSync(dirPath)) return false;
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
        this.watchers.delete(key);
        try {
          watcher.close();
        } catch {
          // ignore close errors
        }
      });
      this.watchers.set(key, watcher);
      return true;
    } catch {
      return false;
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
