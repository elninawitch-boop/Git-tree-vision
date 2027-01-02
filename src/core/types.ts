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
  "status_files",
  "worktree_diff",
  "worktrees",
  "search_commits",
  "ai_diff_preview"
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
  "open_terminal",
  "stage_file",
  "unstage_file",
  "stage_hunk",
  "unstage_hunk",
  "worktree_add",
  "worktree_remove",
  "worktree_prune"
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

export interface DiffHunkLine {
  type: "context" | "add" | "del" | "meta";
  content: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  index: number;
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffHunkLine[];
  rawLines: string[];
}

export interface WorkingTreeFileDiff {
  path: string;
  origPath?: string;
  mode: "unstaged" | "staged" | "untracked";
  binary: boolean;
  truncated: boolean;
  diffHash: string;
  fileHeader: string[];
  hunks: DiffHunk[];
  rawPatch: string;
}

export interface GitWorktreeItem {
  path: string;
  headSha: string;
  branch?: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockReason?: string;
  prunable: boolean;
  pruneReason?: string;
  isMain: boolean;
  isCurrent: boolean;
}

export type AiDiffScope = "staged" | "selected" | "all";

export interface AiDiffPreviewOptions {
  scope?: AiDiffScope;
  files?: string[];
  excludePatterns?: string[];
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface AiDiffIncludedFile {
  path: string;
  origPath?: string;
  status: string;
  additions: number;
  deletions: number;
  bytes: number;
  binary: boolean;
  truncated: boolean;
}

export interface AiDiffExcludedFile {
  path: string;
  reason: string;
  kind: "sensitive" | "custom";
}

export interface AiLocalRiskSignal {
  level: "info" | "warn" | "high";
  code: string;
  message: string;
}

export interface AiDiffPackage {
  repoName: string;
  branch: string;
  scope: AiDiffScope;
  includedFiles: AiDiffIncludedFile[];
  excludedFiles: AiDiffExcludedFile[];
  skippedOverflowCount: number;
  totalCandidateFiles: number;
  totalBytes: number;
  truncated: boolean;
  truncatedReasons: string[];
  localRisks: AiLocalRiskSignal[];
  prompt: string;
  diffHash: string;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface AiCommitDraft {
  riskLevel: "low" | "medium" | "high";
  riskSummary: string[];
  summary: string;
  description: string;
  rawText: string;
  parsedJson: boolean;
}

export interface CommitSearchFilter {
  text?: string;
  author?: string;
  filePath?: string;
  ref?: string;
  limit?: number;
}

export interface CommitSearchResultItem {
  oid: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  subject: string;
  refs: string[];
}

export interface CommitSearchResponse {
  repoRoot: string;
  total: number;
  truncated: boolean;
  commits: CommitSearchResultItem[];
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
  worktreeCount?: number;
  repoVersion?: string;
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
  hostCanSample?: boolean;
  initialRemoteSubView: "graph" | "commits" | "diff";
  initialRef?: string;
  initialBase?: string;
  initialHead?: string;
  generatedAt: number;
  [key: string]: unknown;
}

export interface CanvasLinearSegment {
  headOid: string;
  tailOid: string;
  oids: string[];
  count: number;
}

export interface CanvasWindowOptions {
  mode?: "window" | "legacy";
  anchorOid?: string;
  branchTips?: number;
  mainCount?: number;
  branchCommitDepth?: number;
  limit?: number;
  since?: string;
  until?: string;
  author?: string;
  filePath?: string;
}

export interface CanvasWindowMeta {
  mode: "window";
  anchorOid: string;
  isAnchored: boolean;
  mainCount: number;
  branchTips: number;
  loadedCount: number;
  totalLocalBranches: number;
  outOfWindowLocalCount: number;
  outOfWindowRemoteCount: number;
  filters?: {
    since?: string;
    until?: string;
    author?: string;
    filePath?: string;
  };
  linearSegments?: CanvasLinearSegment[];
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
  window?: CanvasWindowOptions;
  diffMode?: "unstaged" | "staged" | "untracked";
  filter?: CommitSearchFilter;
  aiDiff?: AiDiffPreviewOptions;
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
  stagedOnly?: boolean;
  filePath?: string;
  hunkIndex?: number;
  diffHash?: string;
  expectedHeader?: string;
  worktreePath?: string;
  createBranch?: boolean;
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

export type RunGitFn = (
  cwd: string,
  args: string[],
  options?: { allowFailure?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv }
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * Explicit seam shared by core helper modules so they never create duplicate state
 * or circular imports back to `GitWorkbenchEngine`.
 */
export interface EngineContext {
  readonly dataDir: string;
  readonly stateFile: string;
  readonly secretsFile: string;
  getState: () => WorkbenchState;
  saveState: (force?: boolean) => void;
  writePrivateJson: (file: string, value: unknown) => void;
  hasConfiguredToken: () => boolean;
  inspectLocalPath: (inputPath?: string) => Promise<RepoInspection>;
  detectInProgressGitOp: (repoRoot: string) => Promise<InProgressGitOp>;
  ensureWatchingRepo: (repoRoot: string, baselineVersion?: string) => Promise<void>;
  runGit: RunGitFn;
}
