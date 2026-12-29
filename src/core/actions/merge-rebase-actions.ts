import type { GitActionArgs } from "../types";
import type { ActionContext, ActionOutcome } from "./action-context";

export type MergeRebaseActionName =
  | "merge"
  | "rebase"
  | "cherry_pick"
  | "abort_in_progress"
  | "continue_in_progress"
  | "undo_canvas_action";

export async function handleMergeRebaseAction(
  ctx: ActionContext,
  args: GitActionArgs & { action: MergeRebaseActionName }
): Promise<ActionOutcome> {
  const { repoRoot, repoId, prevHeadSha, prevBranch, prevDetached } = ctx;

  switch (args.action) {
    case "merge": {
      const source = ctx.cleanRefArg(args.target);
      if (!source) throw new Error("未指定要合并的源分支或提交");
      const destBranch = ctx.cleanRefArg(args.intoBranch) || prevBranch;
      if (prevDetached && !ctx.cleanRefArg(args.intoBranch)) {
        throw new Error("当前处于游离 HEAD 状态，请先切换到目标本地分支再执行合并");
      }
      const alreadyMerged = await ctx.runGit(
        repoRoot,
        ["merge-base", "--is-ancestor", source, `refs/heads/${destBranch}`],
        { allowFailure: true }
      );
      if (alreadyMerged.code === 0) {
        throw new Error(`分支「${destBranch}」已包含「${source}」的全部提交，无需重复合并。`);
      }
      ctx.ensureCleanWorktree("合并 Merge");
      const switchedBranch = destBranch !== prevBranch || prevDetached;
      if (switchedBranch) {
        await ctx.runGit(repoRoot, ["checkout", destBranch]);
      }
      try {
        await ctx.assertOnBranch(destBranch, `合并 ${source} → ${destBranch}`);
        const destBeforeSha = await ctx.resolveFullSha(`refs/heads/${destBranch}`);
        const mergeArgs = ["merge", args.noFf === false ? "--ff" : "--no-ff", "--no-edit", source];
        const res = await ctx.runGit(repoRoot, mergeArgs, { allowFailure: true });
        if (res.code !== 0) {
          const conflictOutcome = await ctx.buildConflictOutcome(
            `合并 ${source} → ${destBranch}`,
            "merge",
            `${res.stdout}\n${res.stderr}`
          );
          if (conflictOutcome) return conflictOutcome;
          throw new Error((res.stderr || res.stdout || "Merge 失败").trim());
        }
        const resultSha = await ctx.resolveFullSha(`refs/heads/${destBranch}`);
        const restored = await ctx.restoreBranchIfSwitched(switchedBranch);
        const message = switchedBranch
          ? restored
            ? `已将 ${source} 合并到 ${destBranch}（已切回原分支 ${prevBranch}）`
            : `已切换到 ${destBranch} 并将 ${source} 合并到 ${destBranch}`
          : `已将 ${source} 合并到 ${destBranch}`;
        return {
          message,
          undoEntry: {
            label: `撤销合并 (${source} → ${destBranch})`,
            action: "merge",
            prevBranch,
            prevDetached,
            prevHeadSha,
            movedBranch: destBranch,
            prevBranchSha: destBeforeSha,
            resultSha
          }
        };
      } catch (err) {
        await ctx.restoreBranchIfSwitched(switchedBranch);
        throw err;
      }
    }
    case "rebase": {
      const ontoRef = ctx.cleanRefArg(args.startPoint);
      if (!ontoRef) throw new Error("未指定 Rebase 目标基准分支或提交");
      const targetBranch = ctx.cleanRefArg(args.target) || prevBranch;
      if (prevDetached && !ctx.cleanRefArg(args.target)) {
        throw new Error("当前处于游离 HEAD 状态，请先指定要变基的分支");
      }
      const alreadyBased = await ctx.runGit(
        repoRoot,
        ["merge-base", "--is-ancestor", ontoRef, `refs/heads/${targetBranch}`],
        { allowFailure: true }
      );
      if (alreadyBased.code === 0) {
        throw new Error(`分支「${targetBranch}」已经在「${ontoRef}」的基础上，无需执行变基（Rebase）。`);
      }
      ctx.ensureCleanWorktree("变基 Rebase");
      const switchedBranch = targetBranch !== prevBranch || prevDetached;
      if (switchedBranch) {
        await ctx.runGit(repoRoot, ["checkout", targetBranch]);
      }
      try {
        await ctx.assertOnBranch(targetBranch, `变基 ${targetBranch} → ${ontoRef}`);
        const targetBeforeSha = await ctx.resolveFullSha(`refs/heads/${targetBranch}`);
        const res = await ctx.runGit(repoRoot, ["-c", "core.editor=true", "rebase", ontoRef], {
          allowFailure: true,
          timeoutMs: 45_000,
          env: { ...process.env, GIT_EDITOR: ":" }
        });
        if (res.code !== 0) {
          const conflictOutcome = await ctx.buildConflictOutcome(
            `变基 ${targetBranch} → ${ontoRef}`,
            "rebase",
            `${res.stdout}\n${res.stderr}`
          );
          if (conflictOutcome) return conflictOutcome;
          throw new Error((res.stderr || res.stdout || "Rebase 失败").trim());
        }
        const resultSha = await ctx.resolveFullSha(`refs/heads/${targetBranch}`);
        const restored = await ctx.restoreBranchIfSwitched(switchedBranch);
        const message = switchedBranch
          ? restored
            ? `已将 ${targetBranch} 变基（Rebase）到 ${ontoRef} 之后（已切回原分支 ${prevBranch}）`
            : `已切换到 ${targetBranch} 并变基（Rebase）到 ${ontoRef} 之后`
          : `已将 ${targetBranch} 变基（Rebase）到 ${ontoRef} 之后`;
        return {
          message,
          undoEntry: {
            label: `撤销 Rebase (${targetBranch})`,
            action: "rebase",
            prevBranch,
            prevDetached,
            prevHeadSha,
            movedBranch: targetBranch,
            prevBranchSha: targetBeforeSha,
            resultSha
          }
        };
      } catch (err) {
        await ctx.restoreBranchIfSwitched(switchedBranch);
        throw err;
      }
    }
    case "cherry_pick": {
      const commitSha = ctx.cleanRefArg(args.target);
      if (!commitSha) throw new Error("未指定要摘取的提交");
      const destBranch = ctx.cleanRefArg(args.intoBranch) || prevBranch;
      if (prevDetached && !ctx.cleanRefArg(args.intoBranch)) {
        throw new Error("当前处于游离 HEAD 状态，请先切换到目标分支再摘取提交");
      }
      const alreadyContained = await ctx.runGit(
        repoRoot,
        ["merge-base", "--is-ancestor", commitSha, `refs/heads/${destBranch}`],
        { allowFailure: true }
      );
      if (alreadyContained.code === 0) {
        throw new Error(`分支「${destBranch}」已包含提交 ${commitSha.slice(0, 7)}，无需重复摘取（Cherry-pick）。`);
      }
      ctx.ensureCleanWorktree("摘取提交 Cherry-pick");
      const switchedBranch = destBranch !== prevBranch || prevDetached;
      if (switchedBranch) {
        await ctx.runGit(repoRoot, ["checkout", destBranch]);
      }
      try {
        await ctx.assertOnBranch(destBranch, `Cherry-pick ${commitSha.slice(0, 7)} → ${destBranch}`);
        const destBeforeSha = await ctx.resolveFullSha(`refs/heads/${destBranch}`);
        const res = await ctx.runGit(repoRoot, ["cherry-pick", commitSha], { allowFailure: true });
        if (res.code !== 0) {
          const conflictOutcome = await ctx.buildConflictOutcome(
            `Cherry-pick ${commitSha.slice(0, 7)}`,
            "cherry-pick",
            `${res.stdout}\n${res.stderr}`
          );
          if (conflictOutcome) return conflictOutcome;
          throw new Error((res.stderr || res.stdout || "Cherry-pick 失败").trim());
        }
        const resultSha = await ctx.resolveFullSha(`refs/heads/${destBranch}`);
        const restored = await ctx.restoreBranchIfSwitched(switchedBranch);
        const message = switchedBranch
          ? restored
            ? `已将提交 ${commitSha.slice(0, 7)} 摘取到 ${destBranch}（已切回原分支 ${prevBranch}）`
            : `已切换到 ${destBranch} 并将提交 ${commitSha.slice(0, 7)} 摘取到 ${destBranch}`
          : `已将提交 ${commitSha.slice(0, 7)} 摘取到 ${destBranch}`;
        return {
          message,
          undoEntry: {
            label: `撤销 Cherry-pick (${commitSha.slice(0, 7)})`,
            action: "cherry_pick",
            prevBranch,
            prevDetached,
            prevHeadSha,
            movedBranch: destBranch,
            prevBranchSha: destBeforeSha,
            resultSha
          }
        };
      } catch (err) {
        await ctx.restoreBranchIfSwitched(switchedBranch);
        throw err;
      }
    }
    case "abort_in_progress": {
      const inProgress = await ctx.detectInProgressGitOp(repoRoot);
      if (!inProgress.kind) {
        return { message: "当前没有进行中的合并或变基操作" };
      }
      if (inProgress.kind === "rebase") await ctx.runGit(repoRoot, ["rebase", "--abort"]);
      else if (inProgress.kind === "merge") await ctx.runGit(repoRoot, ["merge", "--abort"]);
      else await ctx.runGit(repoRoot, ["cherry-pick", "--abort"]);
      return { message: "已中止当前冲突操作并恢复到操作前状态" };
    }
    case "continue_in_progress": {
      const inProgress = await ctx.detectInProgressGitOp(repoRoot);
      if (!inProgress.kind) {
        return { message: "当前没有待继续的合并或变基操作" };
      }
      if (inProgress.conflictedFiles.length > 0) {
        throw new Error(
          `仍有 ${inProgress.conflictedFiles.length} 个冲突文件未标记解决：${inProgress.conflictedFiles.slice(0, 4).join(", ")}`
        );
      }
      const origHeadRes = await ctx.runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "ORIG_HEAD"], {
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
      const res = await ctx.runGit(repoRoot, ["-c", "core.editor=true", ...subCmd], {
        allowFailure: true,
        env: { ...process.env, GIT_EDITOR: ":" }
      });
      if (res.code !== 0) {
        const conflictOutcome = await ctx.buildConflictOutcome(
          "继续操作",
          inProgress.kind,
          `${res.stdout}\n${res.stderr}`
        );
        if (conflictOutcome) return conflictOutcome;
        throw new Error((res.stderr || res.stdout || "继续操作失败").trim());
      }
      const afterInProgress = await ctx.detectInProgressGitOp(repoRoot);
      if (!afterInProgress.kind && undoBaseSha) {
        const symAfter = await ctx.runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
          allowFailure: true
        });
        const finishedBranch = symAfter.code === 0 ? symAfter.stdout.trim() : "";
        const afterSha = await ctx.resolveFullSha("HEAD");
        if (finishedBranch && afterSha && afterSha !== undoBaseSha) {
          const kindLabel =
            inProgress.kind === "rebase"
              ? " Rebase "
              : inProgress.kind === "merge"
                ? "合并"
                : " Cherry-pick ";
          return {
            message: "已完成合并/变基操作",
            undoEntry: {
              label: `撤销${kindLabel} (${finishedBranch})`,
              action: inProgress.kind,
              prevBranch: finishedBranch,
              prevDetached: false,
              prevHeadSha: undoBaseSha,
              movedBranch: finishedBranch,
              prevBranchSha: undoBaseSha,
              resultSha: afterSha
            }
          };
        }
      }
      return { message: "已完成合并/变基操作" };
    }
    case "undo_canvas_action": {
      const stack = ctx.state.canvasUndoMap[repoId] ?? [];
      const entry = stack[0];
      if (!entry) throw new Error("暂无可撤销的画布操作记录");
      const inProgress = await ctx.detectInProgressGitOp(repoRoot);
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
        const tipRes = await ctx.runGit(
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
        const prevRefRes = await ctx.runGit(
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
        ctx.ensureCleanWorktree("撤销上一步");
      }
      if (entry.movedBranch && entry.prevBranchSha) {
        if (!prevDetached && entry.movedBranch === prevBranch) {
          await ctx.runGit(repoRoot, ["reset", "--hard", entry.prevBranchSha]);
        } else {
          await ctx.runGit(repoRoot, ["branch", "-f", entry.movedBranch, entry.prevBranchSha]);
        }
      }
      if (entry.prevDetached) {
        await ctx.runGit(repoRoot, ["checkout", entry.prevHeadSha]);
      } else {
        const curAfter = await ctx.runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
          allowFailure: true
        });
        if (curAfter.stdout.trim() !== entry.prevBranch) {
          await ctx.runGit(repoRoot, ["checkout", entry.prevBranch]);
        }
      }
      ctx.state.canvasUndoMap[repoId] = stack.slice(1);
      ctx.saveState();
      return { message: `已执行：${entry.label}` };
    }
  }
}
