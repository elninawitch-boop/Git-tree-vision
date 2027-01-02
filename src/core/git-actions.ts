import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { LocalGitBackend } from "@web-git-graph/node";
import type { GitHubGitGraphProvider } from "@web-git-graph/web/providers/github";
import type { GitGraphRevision } from "@web-git-graph/protocol";
import {
  createActionContext,
  dispatchMutatingAction,
  type MutatingGitActionArgs
} from "./actions";
import {
  AI_COMMIT_SYSTEM_PROMPT,
  collectWorktreeAiDiffPackage,
  matchSensitiveFilePath,
  parseAiCommitDraftResponse,
  parseExcludePatterns
} from "./ai-diff";
import { buildLocalCanvasData } from "./canvas-data";
import {
  buildCommitSearchGitArgs,
  parseCommitSearchOutput,
  searchLocalCommits
} from "./commit-search";
import {
  buildTerminalLaunch,
  configureGitProcessEnv,
  getSharedDataDirLocatorPath,
  isEphemeralDataDir,
  launchSystemTerminal,
  parseDataDir,
  parseExplicitDataDir,
  recordSharedDataDir,
  runGit,
  type LinuxTerminalCmd,
  type TerminalLaunchSpec
} from "./data-dir";
import {
  createGitHubProvider,
  executeRemoteGitHubGraphOp,
  fetchGitHubApi,
  normalizeGitHubSlug
} from "./github-client";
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
import {
  loadWorkbenchState,
  mergeRecentLists,
  readPersistedStateFromDisk,
  sleepSync,
  writePrivateJson
} from "./state-io";
import { TokenStore } from "./token-store";
import {
  DEFAULT_REMOTES,
  GIT_ACTION_NAMES,
  LOCAL_GRAPH_OP_NAMES,
  REMOTE_GITHUB_OP_NAMES,
  type AiCommitDraft,
  type AiDiffExcludedFile,
  type AiDiffIncludedFile,
  type AiDiffPackage,
  type AiDiffPreviewOptions,
  type AiDiffScope,
  type AiLocalRiskSignal,
  type CanvasUndoEntry,
  type CanvasWindowMeta,
  type CanvasWindowOptions,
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
import {
  buildSingleHunkPatch,
  buildWorkingTreeFileDiff,
  parseUnifiedDiffHunks
} from "./worktree-diff";
import {
  listWorktrees,
  parseWorktreeListPorcelain
} from "./worktree-ops";

export {
  AI_COMMIT_SYSTEM_PROMPT,
  DEFAULT_REMOTES,
  GIT_ACTION_NAMES,
  LOCAL_GRAPH_OP_NAMES,
  REMOTE_GITHUB_OP_NAMES,
  buildCommitSearchGitArgs,
  buildSingleHunkPatch,
  buildTerminalLaunch,
  collectWorktreeAiDiffPackage,
  configureGitProcessEnv,
  getSharedDataDirLocatorPath,
  isEphemeralDataDir,
  matchSensitiveFilePath,
  normalizeGitHubSlug,
  parseAiCommitDraftResponse,
  parseCommitSearchOutput,
  parseDataDir,
  parseExcludePatterns,
  parseExplicitDataDir,
  parseUnifiedDiffHunks,
  parseWorktreeListPorcelain,
  recordSharedDataDir,
  runGit,
  type AiCommitDraft,
  type AiDiffExcludedFile,
  type AiDiffIncludedFile,
  type AiDiffPackage,
  type AiDiffPreviewOptions,
  type AiDiffScope,
  type AiLocalRiskSignal,
  type CanvasUndoEntry,
  type CanvasWindowMeta,
  type CanvasWindowOptions,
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
  type LinuxTerminalCmd,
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
  type TerminalLaunchSpec,
  type WorkbenchBundle,
  type WorkbenchState,
  type WorkingTreeFileDiff,
  type WorkingTreeFileItem,
  type WorkingTreeStatusSnapshot
};

configureGitProcessEnv();

const STATE_LOCK_RETRY_MS = 50;
const STATE_LOCK_MAX_WAIT_MS = 8_000; // must exceed STATE_LOCK_STALE_MS to survive a stale-lock takeover
const STATE_LOCK_STALE_MS = 5_000;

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
    this.state = loadWorkbenchState(this.stateFile);
    this.tokenStore = new TokenStore(
      this.secretsFile,
      () => this.state,
      writePrivateJson
    );
    this.ctx = {
      dataDir: this.dataDir,
      stateFile: this.stateFile,
      secretsFile: this.secretsFile,
      getState: () => this.state,
      saveState: (force?: boolean) => this.saveState(force),
      writePrivateJson,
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

  private saveState(force = false): void {
    try {
      // Never persist the token into state.json; it lives only in secrets.json.
      const { githubToken: _secret, ...localPersisted } = this.state;
      const localSerialized = JSON.stringify(localPersisted, null, 2);
      if (!force && localSerialized === this.lastSavedStateJson) return;
      this.withStateLock(() => {
        const disk = readPersistedStateFromDisk(this.stateFile);
        const merged: Omit<WorkbenchState, "githubToken"> = {
          activeMode: localPersisted.activeMode,
          activePath: localPersisted.activePath,
          recentPaths: disk
            ? mergeRecentLists(localPersisted.recentPaths, disk.recentPaths, 15)
            : localPersisted.recentPaths,
          activeRemote: localPersisted.activeRemote,
          recentRemotes: disk
            ? mergeRecentLists(localPersisted.recentRemotes, disk.recentRemotes, 15)
            : localPersisted.recentRemotes,
          repoIdMap: disk ? { ...disk.repoIdMap, ...localPersisted.repoIdMap } : localPersisted.repoIdMap,
          canvasUndoMap: disk
            ? { ...disk.canvasUndoMap, ...localPersisted.canvasUndoMap }
            : localPersisted.canvasUndoMap
        };
        writePrivateJson(this.stateFile, merged);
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
    const disk = readPersistedStateFromDisk(this.stateFile);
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

  private buildLocalCanvasData(
    repoRoot: string,
    optionsOrLimit?: number | CanvasWindowOptions
  ): Promise<any> {
    return buildLocalCanvasData(this.ctx, repoRoot, optionsOrLimit);
  }

  private buildWorkingTreeStatus(repoRoot: string): Promise<WorkingTreeStatusSnapshot> {
    return buildWorkingTreeStatus(this.ctx, repoRoot);
  }

  async prepareAiDiffPackage(args: {
    repositoryId: string;
    repoPath?: string;
    aiDiff?: AiDiffPreviewOptions;
  }): Promise<AiDiffPackage> {
    if (!this.state.repoIdMap[args.repositoryId] && args.repoPath?.trim()) {
      const inspected = await this.inspectLocalPath(args.repoPath.trim());
      if (inspected.repoId) {
        this.state.repoIdMap[args.repositoryId] = inspected.resolvedPath;
        this.saveState();
      }
    }
    const repoPath = this.state.repoIdMap[args.repositoryId] || args.repoPath?.trim();
    if (!repoPath) throw new Error("未注册的本地仓库 ID");
    return collectWorktreeAiDiffPackage(repoPath, args.aiDiff, runGit);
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
        const windowOpt = args.window
          ? { ...args.window, ...(args.limit !== undefined ? { limit: args.limit } : {}) }
          : args.limit !== undefined
            ? { limit: args.limit }
            : undefined;
        result = await this.buildLocalCanvasData(repoPath, windowOpt);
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
      case "ai_diff_preview": {
        result = await this.prepareAiDiffPackage(args);
        break;
      }
    }
    return { data: result };
  }

  async runGitAction(args: GitActionArgs): Promise<GitActionResult> {
    const resolvedDir = path.resolve(args.path);

    if (args.action === "open_terminal") {
      const { workDir, message } = await launchSystemTerminal(resolvedDir);
      const updated = await this.inspectLocalPath(workDir);
      return {
        text: message,
        payload: {
          ok: true,
          message,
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
    if (args.action === "init") {
      const res = await runGit(resolvedDir, ["init"]);
      const message = res.stdout.trim() || "已初始化 Git 仓库";
      const updated = await this.inspectLocalPath(resolvedDir);
      return {
        text: message,
        payload: {
          ok: true,
          message,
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
    const actionCtx = createActionContext({
      inspectionBefore,
      state: this.state,
      saveState: (force?: boolean) => this.saveState(force),
      runGit,
      detectInProgressGitOp: (root: string) => this.detectInProgressGitOp(root),
      resolveToken: (explicit?: string) => this.resolveToken(explicit)
    });

    const outcome = await dispatchMutatingAction(actionCtx, args as MutatingGitActionArgs);

    if (!outcome.conflict && outcome.undoEntry) {
      this.recordCanvasUndo(repoId, outcome.undoEntry);
    }

    const updated = await this.inspectLocalPath(repoRoot);
    if (outcome.conflict) {
      return {
        text: outcome.message,
        payload: {
          ok: false,
          conflict: true,
          inProgress: outcome.conflict.inProgress,
          message: outcome.message,
          local: updated,
          recentPaths: this.state.recentPaths
        }
      };
    }

    return {
      text: outcome.message,
      payload: {
        ok: true,
        message: outcome.message,
        ...(outcome.extraPayload ?? {}),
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
    const data = await executeRemoteGitHubGraphOp(
      args as RemoteGitHubOpArgs & { op: Exclude<RemoteGitHubOpArgs["op"], "save_token"> },
      slug,
      provider,
      (endpoint, token) => this.fetchGitHubApi(endpoint, token)
    );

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
