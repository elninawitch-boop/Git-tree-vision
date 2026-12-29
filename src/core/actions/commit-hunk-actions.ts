import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { applyWorkingTreeHunk, assertSafeRepoRelativePath } from "../worktree-diff";
import type { GitActionArgs } from "../types";
import type { ActionContext, ActionOutcome } from "./action-context";

export type CommitHunkActionName =
  | "commit"
  | "stage_file"
  | "unstage_file"
  | "stage_hunk"
  | "unstage_hunk";

async function runCommitCommand(
  ctx: ActionContext,
  summary: string,
  description: string,
  env?: NodeJS.ProcessEnv
): Promise<void> {
  const commitArgs = ["commit", "-m", summary];
  if (description) commitArgs.push("-m", description);
  const commitRes = await ctx.runGit(ctx.repoRoot, commitArgs, {
    allowFailure: true,
    ...(env ? { env } : {})
  });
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

export async function handleCommitHunkAction(
  ctx: ActionContext,
  args: GitActionArgs & { action: CommitHunkActionName }
): Promise<ActionOutcome> {
  const { repoRoot, prevHeadSha } = ctx;

  switch (args.action) {
    case "commit": {
      const summary = (args.message || "").trim();
      if (!summary) throw new Error("请输入提交说明（Summary）");
      const description = (args.description || "").trim();
      if (args.stagedOnly === true) {
        const diffCheck = await ctx.runGit(repoRoot, ["diff", "--cached", "--quiet"], { allowFailure: true });
        if (diffCheck.code === 0) {
          throw new Error("暂存区为空，请先暂存文件或代码块（Hunk）后再提交");
        }
        await runCommitCommand(ctx, summary, description);
      } else if (Array.isArray(args.files) && args.stageAll !== true) {
        const selectedFiles = args.files.filter((f) => typeof f === "string" && f.length > 0);
        if (selectedFiles.length === 0) {
          throw new Error("请至少勾选一个要提交的文件");
        }
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gtv-idx-"));
        const tmpIndex = path.join(tmpDir, "index");
        const idxEnv: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
        try {
          await ctx.runGit(repoRoot, ["read-tree", prevHeadSha ? "HEAD" : "--empty"], { env: idxEnv });
          await ctx.runGit(repoRoot, ["--literal-pathspecs", "add", "-A", "--", ...selectedFiles], { env: idxEnv });
          const diffCheck = await ctx.runGit(repoRoot, ["diff", "--cached", "--quiet"], {
            allowFailure: true,
            env: idxEnv
          });
          if (diffCheck.code === 0) {
            throw new Error("没有可提交的改动（工作区或所选文件无变更）");
          }
          await runCommitCommand(ctx, summary, description, idxEnv);
          await ctx.runGit(repoRoot, ["--literal-pathspecs", "reset", "--quiet", "HEAD", "--", ...selectedFiles], {
            allowFailure: true
          });
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      } else {
        await ctx.runGit(repoRoot, ["add", "-A"]);
        const diffCheck = await ctx.runGit(repoRoot, ["diff", "--cached", "--quiet"], { allowFailure: true });
        if (diffCheck.code === 0) {
          throw new Error("没有可提交的改动（工作区或所选文件无变更）");
        }
        await runCommitCommand(ctx, summary, description);
      }
      const shaRes = await ctx.runGit(repoRoot, ["rev-parse", "--short", "HEAD"], { allowFailure: true });
      const commitSha = shaRes.code === 0 ? shaRes.stdout.trim() : undefined;
      return {
        message: commitSha ? `已创建提交 ${commitSha}：${summary}` : `已创建提交：${summary}`,
        extraPayload: commitSha ? { commitSha } : undefined
      };
    }
    case "stage_file": {
      const safePath = assertSafeRepoRelativePath(repoRoot, args.filePath || args.target || "");
      await ctx.runGit(repoRoot, ["--literal-pathspecs", "add", "-A", "--", safePath]);
      return { message: `已暂存文件：${safePath}` };
    }
    case "unstage_file": {
      const safePath = assertSafeRepoRelativePath(repoRoot, args.filePath || args.target || "");
      if (prevHeadSha) {
        await ctx.runGit(repoRoot, ["--literal-pathspecs", "reset", "--quiet", "HEAD", "--", safePath]);
      } else {
        await ctx.runGit(repoRoot, ["--literal-pathspecs", "rm", "--cached", "--quiet", "--", safePath]);
      }
      return { message: `已取消暂存文件：${safePath}` };
    }
    case "stage_hunk": {
      const safePath = assertSafeRepoRelativePath(repoRoot, args.filePath || args.target || "");
      await applyWorkingTreeHunk(repoRoot, safePath, args.hunkIndex ?? -1, "stage", ctx.runGit, {
        diffHash: args.diffHash,
        expectedHeader: args.expectedHeader
      });
      return { message: `已暂存 ${safePath} 的代码块 #${(args.hunkIndex ?? 0) + 1}` };
    }
    case "unstage_hunk": {
      const safePath = assertSafeRepoRelativePath(repoRoot, args.filePath || args.target || "");
      await applyWorkingTreeHunk(repoRoot, safePath, args.hunkIndex ?? -1, "unstage", ctx.runGit, {
        diffHash: args.diffHash,
        expectedHeader: args.expectedHeader
      });
      return { message: `已取消暂存 ${safePath} 的代码块 #${(args.hunkIndex ?? 0) + 1}` };
    }
  }
}
