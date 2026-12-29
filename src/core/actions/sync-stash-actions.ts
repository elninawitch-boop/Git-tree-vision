import { scrubSecrets } from "../token-store";
import type { GitActionArgs } from "../types";
import type { ActionContext, ActionOutcome } from "./action-context";

export type SyncStashActionName = "fetch" | "pull" | "push" | "stash_push" | "stash_pop";

export async function handleSyncStashAction(
  ctx: ActionContext,
  args: GitActionArgs & { action: SyncStashActionName }
): Promise<ActionOutcome> {
  const { repoRoot, prevBranch, prevDetached, inspectionBefore } = ctx;

  switch (args.action) {
    case "fetch": {
      const res = await ctx.runGit(repoRoot, ["fetch", "--all", "--prune"], { timeoutMs: 45_000 });
      return { message: (res.stdout || res.stderr).trim() || "已完成 git fetch --all --prune" };
    }
    case "pull": {
      const res = await ctx.runGit(repoRoot, ["pull", "--ff-only"], { timeoutMs: 45_000 });
      return { message: (res.stdout || res.stderr).trim() || "已完成 git pull --ff-only" };
    }
    case "stash_push": {
      const msg = (args.message || "").trim() || `Git Graph WIP (${new Date().toLocaleTimeString()})`;
      const res = await ctx.runGit(repoRoot, ["stash", "push", "-u", "-m", msg]);
      return { message: (res.stdout || res.stderr).trim() || "已暂存工作区改动 (Stash)" };
    }
    case "stash_pop": {
      const res = await ctx.runGit(repoRoot, ["stash", "pop"]);
      return { message: (res.stdout || res.stderr).trim() || "已恢复最近一次 Stash" };
    }
    case "push": {
      if (prevDetached) {
        throw new Error("当前处于游离 HEAD 状态，请先切换到本地分支再推送。");
      }
      const branchName = ctx.cleanRefArg(args.target) || prevBranch;
      const branchItem = inspectionBefore.localBranches?.find((b) => b.name === branchName);
      const remotes = inspectionBefore.remotes ?? [];
      let remoteName: string;
      let needsUpstream: boolean;
      if (branchItem?.upstream) {
        remoteName = args.remote?.trim() || branchItem.upstream.split("/")[0];
        needsUpstream = Boolean(args.setUpstream);
      } else {
        if (remotes.length === 0) {
          throw new Error("当前仓库尚未关联远程仓库，请先点击「终端」执行 git remote add origin <仓库URL>。");
        }
        remoteName =
          args.remote?.trim() ||
          (remotes.some((r) => r.name === "origin") ? "origin" : remotes[0].name);
        needsUpstream = true;
      }
      const remoteUrl = remotes.find((r) => r.name === remoteName)?.url || "";
      const pushArgs = needsUpstream
        ? ["push", "-u", remoteName, branchName]
        : ["push", remoteName, branchName];

      let usedToken: string | undefined;
      let usedBasicAuth: string | undefined;
      let res = await ctx.runGit(repoRoot, pushArgs, { allowFailure: true, timeoutMs: 60_000 });
      if (res.code !== 0) {
        const combined = `${res.stdout}\n${res.stderr}`;
        const isAuthErr =
          /authentication failed|could not read Username|terminal prompts disabled|403|Permission denied|Invalid username/i.test(
            combined
          );
        const isGitHubHttps = /^https:\/\/github\.com\//i.test(remoteUrl);
        const token = (await ctx.resolveToken()).token;
        if (isAuthErr && isGitHubHttps && token) {
          usedToken = token;
          usedBasicAuth = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
          // Pass the ephemeral auth header via env-injected git config instead of argv,
          // so the base64 credential never shows up in `ps` / /proc/<pid>/cmdline.
          const pushEnv: NodeJS.ProcessEnv = {
            ...process.env,
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_0: "core.quotepath",
            GIT_CONFIG_VALUE_0: "false",
            GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
            GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${usedBasicAuth}`
          };
          res = await ctx.runGit(repoRoot, pushArgs, { allowFailure: true, timeoutMs: 60_000, env: pushEnv });
        }
      }
      if (res.code !== 0) {
        const cleanErr = scrubSecrets((res.stderr || res.stdout || "").trim(), usedToken, usedBasicAuth);
        if (/non-fast-forward|fetch first|\[rejected\]/i.test(cleanErr)) {
          throw new Error("远端分支已有本地尚未同步的新提交（non-fast-forward），请先点击「Pull」合并后再推送。");
        }
        if (/could not read Username|terminal prompts disabled|Authentication failed|Permission denied|403/i.test(cleanErr)) {
          throw new Error(
            "Git 推送认证失败。可在「远程 GitHub → Token」配置具备 repo 权限的 GitHub Token，或点击「终端 → 系统终端」手动执行 git push 完成登录。"
          );
        }
        if (/Could not resolve host|unable to access|Failed to connect|timed out/i.test(cleanErr)) {
          throw new Error(`无法连接远程仓库，请检查网络或代理设置后重试。\n${cleanErr}`);
        }
        throw new Error(cleanErr || "Git Push 失败");
      }
      const combinedOut = scrubSecrets(`${res.stdout}\n${res.stderr}`, usedToken, usedBasicAuth);
      return {
        message: /Everything up-to-date/i.test(combinedOut)
          ? "远程分支已是最新（Everything up-to-date）"
          : needsUpstream
            ? `已推送分支 ${branchName} 到 ${remoteName} 并建立上游跟踪`
            : `已推送分支 ${branchName} 到 ${remoteName}`
      };
    }
  }
}
