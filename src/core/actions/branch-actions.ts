import type { GitActionArgs } from "../types";
import type { ActionContext, ActionOutcome } from "./action-context";

export type BranchActionName = "checkout" | "create_branch" | "delete_branch" | "move_branch";

export async function handleBranchAction(
  ctx: ActionContext,
  args: GitActionArgs & { action: BranchActionName }
): Promise<ActionOutcome> {
  const { repoRoot, prevHeadSha, prevBranch, prevDetached, inspectionBefore } = ctx;

  switch (args.action) {
    case "checkout": {
      const target = ctx.cleanRefArg(args.target);
      if (!target) throw new Error("未指定要切换的分支或提交");
      let message: string;
      if (args.createTracking && target.includes("/")) {
        const localName = target.split("/").slice(1).join("/");
        const existsLocal = inspectionBefore.localBranches?.some((b) => b.name === localName);
        const res = existsLocal
          ? await ctx.runGit(repoRoot, ["checkout", localName])
          : await ctx.runGit(repoRoot, ["checkout", "--track", target]);
        message = ctx.formatCheckoutSummary(`分支 ${localName}`, res.stdout);
      } else {
        const res = await ctx.runGit(repoRoot, ["checkout", target]);
        message = ctx.formatCheckoutSummary(target, res.stdout);
      }
      if (prevHeadSha) {
        const afterHeadSha = await ctx.resolveFullSha("HEAD");
        return {
          message,
          undoEntry: {
            label: `切换回 ${prevDetached ? prevHeadSha.slice(0, 7) : prevBranch}`,
            action: "checkout",
            prevBranch,
            prevDetached,
            prevHeadSha,
            resultSha: afterHeadSha
          }
        };
      }
      return { message };
    }
    case "create_branch": {
      const branchName = ctx.cleanRefArg(args.target);
      if (!branchName) throw new Error("请输入新分支名称");
      await ctx.runGit(repoRoot, ["check-ref-format", "--branch", branchName]);
      const cmdArgs = ["checkout", "-b", branchName];
      const sp = ctx.cleanRefArg(args.startPoint);
      if (sp) {
        cmdArgs.push(sp);
      }
      await ctx.runGit(repoRoot, cmdArgs);
      const message = `已创建并切换到分支 ${branchName}`;
      if (prevHeadSha) {
        const afterHeadSha = await ctx.resolveFullSha("HEAD");
        return {
          message,
          undoEntry: {
            label: `切回 ${prevDetached ? prevHeadSha.slice(0, 7) : prevBranch}`,
            action: "create_branch",
            prevBranch,
            prevDetached,
            prevHeadSha,
            resultSha: afterHeadSha
          }
        };
      }
      return { message };
    }
    case "delete_branch": {
      const branchName = ctx.cleanRefArg(args.target);
      if (!branchName) throw new Error("未指定要删除的分支");
      if (branchName === inspectionBefore.currentBranch) {
        throw new Error("不能删除当前正检出的分支，请先切换到其他分支");
      }
      const res = await ctx.runGit(repoRoot, ["branch", args.force ? "-D" : "-d", branchName]);
      return {
        message: (res.stdout || res.stderr).trim() || `已删除分支 ${branchName}`
      };
    }
    case "move_branch": {
      const branchName = ctx.cleanRefArg(args.target);
      const destRef = ctx.cleanRefArg(args.startPoint);
      if (!branchName || !destRef) throw new Error("缺少要移动的分支名称或目标提交");
      const oldBranchSha = await ctx.resolveFullSha(`refs/heads/${branchName}`);
      const destSha = await ctx.resolveFullSha(destRef);
      if (oldBranchSha === destSha) {
        return { message: `分支 ${branchName} 已位于 ${destSha.slice(0, 7)}` };
      }
      if (!prevDetached && branchName === prevBranch) {
        ctx.ensureCleanWorktree(`移动当前分支 ${branchName}`);
        await ctx.runGit(repoRoot, ["reset", "--hard", destSha]);
      } else {
        await ctx.runGit(repoRoot, ["branch", "-f", branchName, destSha]);
      }
      return {
        message: `已将分支 ${branchName} 移动到 ${destSha.slice(0, 7)}`,
        undoEntry: {
          label: `恢复分支 ${branchName} 到 ${oldBranchSha.slice(0, 7)}`,
          action: "move_branch",
          prevBranch,
          prevDetached,
          prevHeadSha,
          movedBranch: branchName,
          prevBranchSha: oldBranchSha,
          resultSha: destSha
        }
      };
    }
  }
}
