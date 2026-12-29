import fs from "node:fs";
import path from "node:path";

import type { GitWorktreeItem, RunGitFn } from "./types";

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function parseWorktreeListPorcelain(
  stdout: string,
  currentRepoRoot: string
): GitWorktreeItem[] {
  const currentKey = normalizePathKey(currentRepoRoot);
  const blocks = stdout
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);

  const items: GitWorktreeItem[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split(/\r?\n/);
    let wtPath = "";
    let headSha = "";
    let branch: string | undefined;
    let detached = false;
    let bare = false;
    let locked = false;
    let lockReason: string | undefined;
    let prunable = false;
    let pruneReason: string | undefined;

    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        headSha = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") {
        detached = true;
      } else if (line === "bare") {
        bare = true;
      } else if (line === "locked" || line.startsWith("locked ")) {
        locked = true;
        const reason = line.slice("locked".length).trim();
        if (reason) lockReason = reason;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        prunable = true;
        const reason = line.slice("prunable".length).trim();
        if (reason) pruneReason = reason;
      }
    }

    if (!wtPath) continue;
    const resolvedWt = path.resolve(wtPath);
    items.push({
      path: resolvedWt,
      headSha,
      ...(branch ? { branch } : {}),
      detached,
      bare,
      locked,
      ...(lockReason ? { lockReason } : {}),
      prunable,
      ...(pruneReason ? { pruneReason } : {}),
      isMain: i === 0,
      isCurrent: normalizePathKey(resolvedWt) === currentKey
    });
  }
  return items;
}

export async function listWorktrees(
  repoRoot: string,
  runGit: RunGitFn
): Promise<{ repoRoot: string; worktrees: GitWorktreeItem[] }> {
  const res = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  return {
    repoRoot: path.resolve(repoRoot),
    worktrees: parseWorktreeListPorcelain(res.stdout, repoRoot)
  };
}

export async function addWorktree(
  repoRoot: string,
  args: {
    worktreePath: string;
    target?: string;
    createBranch?: boolean;
    startPoint?: string;
  },
  runGit: RunGitFn
): Promise<{ createdPath: string; message: string }> {
  const rawPath = (args.worktreePath || "").trim();
  if (!rawPath) {
    throw new Error("请输入目标 Worktree 目录路径");
  }
  if (rawPath.includes("\0")) {
    throw new Error("目标路径包含非法字符");
  }
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedTarget = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(path.dirname(resolvedRoot), rawPath);

  if (normalizePathKey(resolvedTarget) === normalizePathKey(resolvedRoot)) {
    throw new Error("目标 Worktree 路径不能与当前仓库根目录相同");
  }
  if (fs.existsSync(resolvedTarget)) {
    const entries = fs.readdirSync(resolvedTarget);
    if (entries.length > 0) {
      throw new Error(`目标目录已存在且非空: ${resolvedTarget}`);
    }
  }

  const branchName = (args.target || "").trim();
  const startPoint = (args.startPoint || "").trim();
  if (branchName) {
    if (branchName.startsWith("-") || /[\s\0]/.test(branchName)) {
      throw new Error(`非法分支名: ${branchName}`);
    }
    const checkRef = await runGit(repoRoot, ["check-ref-format", "--branch", branchName], {
      allowFailure: true
    });
    if (checkRef.code !== 0) {
      throw new Error(`非法分支名: ${branchName}`);
    }
  }
  if (startPoint && (startPoint.startsWith("-") || /[\0]/.test(startPoint))) {
    throw new Error(`非法起点引用: ${startPoint}`);
  }

  let gitArgs: string[];
  let message: string;
  if (args.createBranch) {
    if (!branchName) {
      throw new Error("新建分支模式下请输入分支名");
    }
    gitArgs = ["worktree", "add", "-b", branchName, "--", resolvedTarget];
    if (startPoint) gitArgs.push(startPoint);
    message = `已创建 Worktree（新分支 ${branchName}）：${resolvedTarget}`;
  } else if (branchName) {
    gitArgs = ["worktree", "add", "--", resolvedTarget, branchName];
    message = `已创建 Worktree（分支 ${branchName}）：${resolvedTarget}`;
  } else {
    gitArgs = ["worktree", "add", "--detach", "--", resolvedTarget, startPoint || "HEAD"];
    message = `已创建游离 HEAD Worktree：${resolvedTarget}`;
  }

  await runGit(repoRoot, gitArgs);
  return { createdPath: resolvedTarget, message };
}

export async function removeWorktree(
  repoRoot: string,
  targetPath: string,
  force: boolean,
  runGit: RunGitFn
): Promise<{ removedPath: string; message: string }> {
  const raw = (targetPath || "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error("请指定要移除的 Worktree 路径");
  }
  const targetKey = normalizePathKey(raw);
  const { worktrees } = await listWorktrees(repoRoot, runGit);
  const matched = worktrees.find((wt) => normalizePathKey(wt.path) === targetKey);
  if (!matched) {
    throw new Error(`目标路径不在当前仓库的 Worktree 列表中: ${raw}`);
  }
  if (matched.isMain) {
    throw new Error("不能移除主工作区");
  }
  if (matched.isCurrent) {
    throw new Error("不能移除当前正在查看的 Worktree，请先切换到主工作区或其他 Worktree");
  }

  const args = ["worktree", "remove", ...(force ? ["--force"] : []), "--", matched.path];
  await runGit(repoRoot, args);
  return {
    removedPath: matched.path,
    message: `已移除 Worktree：${matched.path}`
  };
}

export async function pruneWorktrees(repoRoot: string, runGit: RunGitFn): Promise<string> {
  const res = await runGit(repoRoot, ["worktree", "prune", "--verbose"], { allowFailure: true });
  const out = (res.stdout || res.stderr || "").trim();
  if (res.code !== 0) {
    throw new Error(out || "清理 Worktree 记录失败");
  }
  return out ? `已清理无效 Worktree 记录：\n${out}` : "没有需要清理的无效 Worktree 记录";
}
