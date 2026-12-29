import { addWorktree, pruneWorktrees, removeWorktree } from "../worktree-ops";
import type { GitActionArgs } from "../types";
import type { ActionContext, ActionOutcome } from "./action-context";

export type WorktreeActionName = "worktree_add" | "worktree_remove" | "worktree_prune";

export async function handleWorktreeAction(
  ctx: ActionContext,
  args: GitActionArgs & { action: WorktreeActionName }
): Promise<ActionOutcome> {
  const { repoRoot } = ctx;

  switch (args.action) {
    case "worktree_add": {
      const res = await addWorktree(
        repoRoot,
        {
          worktreePath: args.worktreePath || "",
          target: ctx.cleanRefArg(args.target),
          createBranch: args.createBranch,
          startPoint: ctx.cleanRefArg(args.startPoint)
        },
        ctx.runGit
      );
      return {
        message: res.message,
        extraPayload: { worktreePath: res.createdPath }
      };
    }
    case "worktree_remove": {
      const res = await removeWorktree(
        repoRoot,
        args.worktreePath || args.target || "",
        Boolean(args.force),
        ctx.runGit
      );
      return { message: res.message };
    }
    case "worktree_prune": {
      return { message: await pruneWorktrees(repoRoot, ctx.runGit) };
    }
  }
}
