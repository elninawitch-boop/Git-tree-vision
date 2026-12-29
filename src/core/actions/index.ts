import {
  createActionContext,
  type ActionContext,
  type ActionOutcome,
  type MutatingGitActionArgs,
  type MutatingGitActionName
} from "./action-context";
import { handleBranchAction } from "./branch-actions";
import { handleCommitHunkAction } from "./commit-hunk-actions";
import { handleMergeRebaseAction } from "./merge-rebase-actions";
import { handleSyncStashAction } from "./sync-stash-actions";
import { handleWorktreeAction } from "./worktree-actions";

export {
  createActionContext,
  type ActionContext,
  type ActionOutcome,
  type MutatingGitActionArgs,
  type MutatingGitActionName
};

export async function dispatchMutatingAction(
  ctx: ActionContext,
  args: MutatingGitActionArgs
): Promise<ActionOutcome> {
  switch (args.action) {
    case "checkout":
    case "create_branch":
    case "delete_branch":
    case "move_branch":
      return handleBranchAction(ctx, args as typeof args & { action: typeof args.action });
    case "merge":
    case "rebase":
    case "cherry_pick":
    case "abort_in_progress":
    case "continue_in_progress":
    case "undo_canvas_action":
      return handleMergeRebaseAction(ctx, args as typeof args & { action: typeof args.action });
    case "commit":
    case "stage_file":
    case "unstage_file":
    case "stage_hunk":
    case "unstage_hunk":
      return handleCommitHunkAction(ctx, args as typeof args & { action: typeof args.action });
    case "worktree_add":
    case "worktree_remove":
    case "worktree_prune":
      return handleWorktreeAction(ctx, args as typeof args & { action: typeof args.action });
    case "fetch":
    case "pull":
    case "push":
    case "stash_push":
    case "stash_pop":
      return handleSyncStashAction(ctx, args as typeof args & { action: typeof args.action });
    default: {
      const exhaustive: never = args.action;
      throw new Error(`不支持的 Git 操作: ${String(exhaustive)}`);
    }
  }
}
