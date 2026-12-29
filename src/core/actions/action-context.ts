import type {
  CanvasUndoEntry,
  GitActionArgs,
  GitActionName,
  GithubTokenSource,
  InProgressGitOp,
  RepoInspection,
  RunGitFn,
  WorkbenchState
} from "../types";

export type MutatingGitActionName = Exclude<GitActionName, "open_terminal" | "init">;
export type MutatingGitActionArgs = GitActionArgs & { action: MutatingGitActionName };

export interface ActionOutcome {
  message: string;
  conflict?: { inProgress: InProgressGitOp };
  undoEntry?: Omit<CanvasUndoEntry, "id" | "createdAt">;
  extraPayload?: Record<string, unknown>;
}

export interface ActionContext {
  readonly repoRoot: string;
  readonly repoId: string;
  readonly prevHeadSha: string;
  readonly prevBranch: string;
  readonly prevDetached: boolean;
  readonly inspectionBefore: RepoInspection;
  readonly state: WorkbenchState;
  readonly saveState: (force?: boolean) => void;
  readonly runGit: RunGitFn;
  readonly detectInProgressGitOp: (repoRoot: string) => Promise<InProgressGitOp>;
  readonly resolveToken: (explicit?: string) => Promise<{ token?: string; source: GithubTokenSource }>;
  cleanRefArg: (val?: string) => string;
  formatCheckoutSummary: (branchLabel: string, stdoutText: string) => string;
  ensureCleanWorktree: (opLabel: string) => void;
  resolveFullSha: (refName: string) => Promise<string>;
  assertOnBranch: (expectedBranch: string, opLabel: string) => Promise<void>;
  restoreBranchIfSwitched: (switched: boolean) => Promise<boolean>;
  buildConflictOutcome: (
    opLabel: string,
    expectedKind: "merge" | "rebase" | "cherry-pick",
    cmdOutput: string
  ) => Promise<ActionOutcome | null>;
}

export const CONFLICT_OUTPUT_RE =
  /CONFLICT\s*\(|Automatic merge failed|fix conflicts and then commit|Resolve all conflicts manually|could not apply|Merge conflict in/i;

export function createActionContext(params: {
  inspectionBefore: RepoInspection;
  state: WorkbenchState;
  saveState: (force?: boolean) => void;
  runGit: RunGitFn;
  detectInProgressGitOp: (repoRoot: string) => Promise<InProgressGitOp>;
  resolveToken: (explicit?: string) => Promise<{ token?: string; source: GithubTokenSource }>;
}): ActionContext {
  const { inspectionBefore, state, saveState, runGit, detectInProgressGitOp, resolveToken } = params;
  const repoRoot = inspectionBefore.resolvedPath;
  const repoId = inspectionBefore.repoId!;
  const prevHeadSha = inspectionBefore.headSha || "";
  const prevBranch = inspectionBefore.currentBranch || "main";
  const prevDetached = Boolean(inspectionBefore.detachedHead);

  const cleanRefArg = (val?: string): string => (val || "").replace(/^[◇≋↗⑂]\s*/u, "").trim();

  const formatCheckoutSummary = (branchLabel: string, stdoutText: string): string => {
    const dirtyCount = stdoutText
      .split(/\r?\n/)
      .filter((line) => /^[MADRCU]\t/.test(line)).length;
    return dirtyCount > 0
      ? `已切换到 ${branchLabel}（保留 ${dirtyCount} 个未提交改动）`
      : `已切换到 ${branchLabel}`;
  };

  const ensureCleanWorktree = (opLabel: string): void => {
    if ((inspectionBefore.workingTree?.total || 0) > 0) {
      throw new Error(`执行「${opLabel}」前工作区不能有未提交改动，请先点击「暂存」或提交改动。`);
    }
  };

  const resolveFullSha = async (refName: string): Promise<string> => {
    const res = await runGit(repoRoot, ["rev-parse", "--verify", refName]);
    return res.stdout.trim();
  };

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

  const restoreBranchIfSwitched = async (switched: boolean): Promise<boolean> => {
    if (!switched || prevDetached || !prevBranch) return false;
    try {
      const ip = await detectInProgressGitOp(repoRoot);
      if (ip.kind) return false;
      const st = await runGit(repoRoot, ["--no-optional-locks", "status", "--porcelain=v1"], {
        allowFailure: true
      });
      if (st.code === 0 && !st.stdout.trim()) {
        const res = await runGit(repoRoot, ["checkout", prevBranch], { allowFailure: true });
        return res.code === 0;
      }
      return false;
    } catch {
      return false;
    }
  };

  const buildConflictOutcome = async (
    opLabel: string,
    expectedKind: "merge" | "rebase" | "cherry-pick",
    cmdOutput: string
  ): Promise<ActionOutcome | null> => {
    const inProgress = await detectInProgressGitOp(repoRoot);
    const matchesExpected = inProgress.kind === expectedKind;
    const hasRealConflict =
      inProgress.conflictedFiles.length > 0 || CONFLICT_OUTPUT_RE.test(cmdOutput);
    if (matchesExpected && hasRealConflict) {
      const message = `${opLabel}遇到代码冲突（${inProgress.conflictedFiles.length} 个文件），请解决后继续，或点「中止恢复」 / 让 AI 协助处理。`;
      return {
        message,
        conflict: { inProgress }
      };
    }
    return null;
  };

  return {
    repoRoot,
    repoId,
    prevHeadSha,
    prevBranch,
    prevDetached,
    inspectionBefore,
    state,
    saveState,
    runGit,
    detectInProgressGitOp,
    resolveToken,
    cleanRefArg,
    formatCheckoutSummary,
    ensureCleanWorktree,
    resolveFullSha,
    assertOnBranch,
    restoreBranchIfSwitched,
    buildConflictOutcome
  };
}
