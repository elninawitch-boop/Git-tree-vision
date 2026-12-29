import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { extractGitHubSlug } from "./github-client";
import { computeRepoVersion, resolveGitDirsSync } from "./repo-watcher";
import type {
  DirectoryEntry,
  DirectoryListing,
  EngineContext,
  InProgressGitOp,
  LocalBranchItem,
  RemoteBranchItem,
  RepoInspection,
  RunGitFn,
  WorkingTreeFileItem,
  WorkingTreeStatusSnapshot
} from "./types";

export function makeRepoId(repoRoot: string): string {
  const norm = process.platform === "win32" ? repoRoot.toLowerCase() : repoRoot;
  const hash = crypto.createHash("sha256").update(norm).digest("hex").slice(0, 12);
  return `repo_${hash}`;
}

export function pushRecentPathOrRemote(list: string[], item: string, max = 15): string[] {
  const normItem = process.platform === "win32" ? item.toLowerCase() : item;
  const filtered = list.filter((x) => (process.platform === "win32" ? x.toLowerCase() : x) !== normItem);
  return [item, ...filtered].slice(0, max);
}

export function tagsRefParse(stdout: string): Array<{ name: string; sha: string }> {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 60)
    .map((line) => {
      const [name, sha, peeledSha] = line.split("\t");
      return { name: name || "", sha: peeledSha || sha || "" };
    })
    .filter((t) => t.name);
}

export async function inspectLocalPathData(
  ctx: EngineContext,
  inputPath?: string
): Promise<RepoInspection> {
  const state = ctx.getState();
  const targetRaw = (inputPath && inputPath.trim()) || state.activePath || process.cwd();
  const resolved = path.resolve(targetRaw);

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolved);
  } catch {
    return {
      requestedPath: targetRaw,
      resolvedPath: resolved,
      exists: false,
      isGitRepo: false,
      error: `路径不存在或无法访问: ${resolved}`
    };
  }

  const dirPath = stat.isDirectory() ? resolved : path.dirname(resolved);
  const topRes = await ctx.runGit(dirPath, ["rev-parse", "--show-toplevel"], { allowFailure: true });

  if (topRes.code !== 0 || !topRes.stdout.trim()) {
    const bareRes = await ctx.runGit(dirPath, ["rev-parse", "--is-bare-repository"], { allowFailure: true });
    if (bareRes.code !== 0 || bareRes.stdout.trim() !== "true") {
      const childGitRepos: Array<{ name: string; path: string }> = [];
      try {
        const entries = await fsp.readdir(dirPath, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          const childFull = path.join(dirPath, entry.name);
          if (fs.existsSync(path.join(childFull, ".git"))) {
            childGitRepos.push({ name: entry.name, path: childFull });
          }
        }
      } catch {
        // ignore scan errors
      }
      state.activePath = dirPath;
      ctx.saveState();
      return {
        requestedPath: targetRaw,
        resolvedPath: dirPath,
        exists: true,
        isGitRepo: false,
        childGitRepos
      };
    }
  }

  const repoRoot = topRes.stdout.trim() ? path.resolve(topRes.stdout.trim()) : dirPath;
  const repoId = makeRepoId(repoRoot);
  state.repoIdMap[repoId] = repoRoot;
  state.activePath = repoRoot;
  state.recentPaths = pushRecentPathOrRemote(state.recentPaths, repoRoot);
  ctx.saveState();

  const [symHead, headRev, headsRes, remotesRefRes, tagsRes, remoteVRes, statusRes, stashRes, showRefRes] = await Promise.all([
    ctx.runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true }),
    ctx.runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], { allowFailure: true }),
    ctx.runGit(
      repoRoot,
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)%09%(objectname:short)%09%(upstream:short)%09%(upstream:track)",
        "refs/heads"
      ],
      { allowFailure: true }
    ),
    ctx.runGit(
      repoRoot,
      ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)%09%(objectname:short)", "refs/remotes"],
      { allowFailure: true }
    ),
    ctx.runGit(
      repoRoot,
      ["for-each-ref", "--sort=-creatordate", "--format=%(refname:short)%09%(objectname:short)%09%(*objectname:short)", "refs/tags"],
      { allowFailure: true }
    ),
    ctx.runGit(repoRoot, ["remote", "-v"], { allowFailure: true }),
    ctx.runGit(repoRoot, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], { allowFailure: true }),
    ctx.runGit(repoRoot, ["stash", "list"], { allowFailure: true }),
    ctx.runGit(repoRoot, ["show-ref", "--head"], { allowFailure: true })
  ]);

  const headSha = headRev.code === 0 ? headRev.stdout.trim() : undefined;
  const symName = symHead.code === 0 ? symHead.stdout.trim() : "";
  const detachedHead = !symName && Boolean(headSha);
  const currentBranch = symName || (headSha ? `DETACHED@${headSha.slice(0, 7)}` : "main");

  const localBranches: LocalBranchItem[] = headsRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, sha, upstream, track] = line.split("\t");
      const aheadMatch = track ? /ahead (\d+)/.exec(track) : null;
      const behindMatch = track ? /behind (\d+)/.exec(track) : null;
      const ahead = aheadMatch ? Number(aheadMatch[1]) : undefined;
      const behind = behindMatch ? Number(behindMatch[1]) : undefined;
      return {
        name: name || "",
        sha: sha || "",
        ...(upstream ? { upstream } : {}),
        ...(track ? { track } : {}),
        ...(ahead !== undefined ? { ahead } : {}),
        ...(behind !== undefined ? { behind } : {}),
        isCurrent: name === symName
      };
    })
    .filter((b) => b.name);

  const remoteBranches: RemoteBranchItem[] = remotesRefRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, sha, peeledSha] = line.split("\t");
      return { name: name || "", sha: peeledSha || sha || "" };
    })
    .filter((b) => b.name && !b.name.endsWith("/HEAD") && b.name.includes("/"));

  const tags = tagsRefParse(tagsRes.stdout);

  const remoteMap = new Map<string, string>();
  for (const line of remoteVRes.stdout.split("\n")) {
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line.trim());
    if (m) remoteMap.set(m[1], m[2]);
  }
  const remotes = [...remoteMap.entries()].map(([name, url]) => {
    const githubSlug = extractGitHubSlug(url);
    return { name, url, ...(githubSlug ? { githubSlug } : {}) };
  });

  for (const r of remotes) {
    if (r.githubSlug && !state.recentRemotes.includes(r.githubSlug)) {
      state.recentRemotes = pushRecentPathOrRemote(state.recentRemotes, r.githubSlug);
      ctx.saveState();
    }
  }

  let staged = 0;
  let modified = 0;
  let untracked = 0;
  const statusTokens = statusRes.stdout.split("\0");
  for (let i = 0; i < statusTokens.length; i++) {
    const entry = statusTokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    if (x === "?" && y === "?") {
      untracked++;
    } else {
      if (x !== " " && x !== "?") staged++;
      if (y !== " " && y !== "?") modified++;
    }
    if ((x === "R" || y === "R" || x === "C" || y === "C") && i + 1 < statusTokens.length) {
      i++;
    }
  }
  const stashCount = stashRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean).length;

  const versionSnap = await computeRepoVersion(repoRoot, {
    branch: headRev.code === 0 ? symName || "HEAD" : "HEAD",
    showRefOutput: showRefRes.code === 0 ? showRefRes.stdout : "",
    statusPorcelainZ: statusRes.code === 0 ? statusRes.stdout : ""
  });

  let worktreeCount = 1;
  try {
    const dirs = resolveGitDirsSync(repoRoot);
    if (dirs) {
      const wtDir = path.join(dirs.commonDir, "worktrees");
      if (fs.existsSync(wtDir)) {
        const entries = fs.readdirSync(wtDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const metaDir = path.join(wtDir, entry.name);
          const gitdirFile = path.join(metaDir, "gitdir");
          try {
            const raw = fs.readFileSync(gitdirFile, "utf8").trim();
            if (!raw) continue;
            const targetGitFile = path.isAbsolute(raw) ? raw : path.resolve(metaDir, raw);
            if (fs.existsSync(targetGitFile) && fs.existsSync(path.dirname(targetGitFile))) {
              worktreeCount += 1;
            }
          } catch {
            // Skip broken/prunable worktree metadata entries.
          }
        }
      }
    }
  } catch {
    worktreeCount = 1;
  }

  await ctx.ensureWatchingRepo(repoRoot, versionSnap?.version);

  return {
    requestedPath: targetRaw,
    resolvedPath: repoRoot,
    exists: true,
    isGitRepo: true,
    repoId,
    repoName: path.basename(repoRoot) || repoRoot,
    currentBranch,
    detachedHead,
    headSha,
    localBranches,
    remoteBranches,
    tags,
    remotes,
    workingTree: {
      staged,
      modified,
      untracked,
      total: staged + modified + untracked,
      stashCount
    },
    worktreeCount,
    ...(versionSnap ? { repoVersion: versionSnap.version } : {})
  };
}

export async function browseDirectories(targetPath?: string): Promise<DirectoryListing> {
  if (!targetPath || targetPath === "__DRIVES__") {
    const entries: DirectoryEntry[] = [];
    const shortcuts = [
      { name: `当前工作区 (${process.cwd()})`, path: process.cwd() },
      { name: `用户主目录 (${os.homedir()})`, path: os.homedir() },
      { name: "Desktop (桌面)", path: path.join(os.homedir(), "Desktop") },
      { name: "Documents (文档)", path: path.join(os.homedir(), "Documents") },
      { name: "Downloads (下载)", path: path.join(os.homedir(), "Downloads") }
    ];
    for (const sc of shortcuts) {
      if (fs.existsSync(sc.path)) {
        entries.push({
          name: sc.name,
          path: sc.path,
          isGitRepo: fs.existsSync(path.join(sc.path, ".git")),
          kind: "shortcut"
        });
      }
    }
    if (process.platform === "win32") {
      for (let code = 65; code <= 90; code++) {
        const drive = `${String.fromCharCode(code)}:\\`;
        if (fs.existsSync(drive)) {
          entries.push({ name: `本地磁盘 (${drive})`, path: drive, isGitRepo: false, kind: "drive" });
        }
      }
    } else {
      entries.push({ name: "Root (/)", path: "/", isGitRepo: false, kind: "drive" });
    }
    return {
      isDrivesView: true,
      currentPath: "",
      parentPath: null,
      currentIsGitRepo: false,
      entries
    };
  }

  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const isDriveRoot = resolved === parsed.root;
  const parentPath = isDriveRoot ? "__DRIVES__" : path.dirname(resolved);
  const currentIsGitRepo = fs.existsSync(path.join(resolved, ".git"));

  const SKIP_DIRS = new Set(["$recycle.bin", "system volume information", "node_modules", ".git"]);
  const rawEntries = await fsp.readdir(resolved, { withFileTypes: true });
  const dirs: DirectoryEntry[] = [];

  for (const d of rawEntries) {
    if (!d.isDirectory()) continue;
    if (SKIP_DIRS.has(d.name.toLowerCase())) continue;
    const full = path.join(resolved, d.name);
    let isGit = false;
    try {
      isGit = fs.existsSync(path.join(full, ".git"));
    } catch {
      // ignore permission error on subfolders
    }
    dirs.push({ name: d.name, path: full, isGitRepo: isGit, kind: "dir" });
  }

  dirs.sort((a, b) => {
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return {
    isDrivesView: false,
    currentPath: resolved,
    parentPath,
    currentIsGitRepo,
    entries: dirs.slice(0, 300)
  };
}

export async function detectInProgressGitOp(repoRoot: string, runGit: RunGitFn): Promise<InProgressGitOp> {
  const [mergePath, rebaseMergePath, rebaseApplyPath, cherryPath, unmergedRes] = await Promise.all([
    runGit(repoRoot, ["rev-parse", "--git-path", "MERGE_HEAD"], { allowFailure: true }),
    runGit(repoRoot, ["rev-parse", "--git-path", "rebase-merge"], { allowFailure: true }),
    runGit(repoRoot, ["rev-parse", "--git-path", "rebase-apply"], { allowFailure: true }),
    runGit(repoRoot, ["rev-parse", "--git-path", "CHERRY_PICK_HEAD"], { allowFailure: true }),
    runGit(repoRoot, ["diff", "--name-only", "--diff-filter=U"], { allowFailure: true })
  ]);

  const checkExists = (p: string) => {
    const trimmed = p.trim();
    if (!trimmed) return false;
    const full = path.isAbsolute(trimmed) ? trimmed : path.resolve(repoRoot, trimmed);
    return fs.existsSync(full);
  };

  let kind: "merge" | "rebase" | "cherry-pick" | null = null;
  if (checkExists(rebaseMergePath.stdout) || checkExists(rebaseApplyPath.stdout)) kind = "rebase";
  else if (checkExists(mergePath.stdout)) kind = "merge";
  else if (checkExists(cherryPath.stdout)) kind = "cherry-pick";

  const conflictedFiles = unmergedRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  return { kind, conflictedFiles };
}

export async function buildLocalRichDiff(
  repoPath: string,
  runGit: RunGitFn,
  base?: string,
  head?: string
): Promise<any> {
  const resolvedHead = head?.trim() || "HEAD";
  const headInfo = await runGit(repoPath, [
    "log",
    "-1",
    "--format=%H%x09%P%x09%an%x09%ae%x09%aI%x09%s",
    resolvedHead
  ]);
  const [headSha, parentsRaw, headAuthor, headEmail, headDate, headSubject] = headInfo.stdout.trim().split("\t");
  const firstParent = (parentsRaw || "").split(" ").filter(Boolean)[0];
  const resolvedBase = base?.trim() || firstParent;

  let baseMeta = {
    sha: resolvedBase || "EMPTY_TREE",
    commit: {
      message: resolvedBase ? "" : "(Initial root tree)",
      author: { name: "", date: "" }
    }
  };

  if (resolvedBase) {
    const baseInfo = await runGit(
      repoPath,
      ["log", "-1", "--format=%H%x09%an%x09%aI%x09%s", resolvedBase],
      { allowFailure: true }
    );
    if (baseInfo.code === 0 && baseInfo.stdout.trim()) {
      const [bSha, bAuthor, bDate, bSubj] = baseInfo.stdout.trim().split("\t");
      baseMeta = {
        sha: bSha,
        commit: { message: bSubj || "", author: { name: bAuthor || "", date: bDate || "" } }
      };
    }
  }

  const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const diffRange = [resolvedBase || emptyTree, headSha];

  const [nameStatusRes, numstatRes] = await Promise.all([
    runGit(repoPath, ["diff", "--no-ext-diff", "--name-status", "-M", ...diffRange]),
    runGit(repoPath, ["diff", "--no-ext-diff", "--numstat", "-M", ...diffRange])
  ]);

  const statsMap = new Map<string, { additions: number; deletions: number }>();
  for (const line of numstatRes.stdout.split("\n").filter(Boolean)) {
    const [a, d, ...rest] = line.split("\t");
    const filePath = rest.join("\t");
    statsMap.set(filePath, {
      additions: a === "-" ? 0 : Number(a) || 0,
      deletions: d === "-" ? 0 : Number(d) || 0
    });
  }

  const rawLines = nameStatusRes.stdout.split("\n").filter(Boolean).slice(0, 60);
  const results: Array<any | undefined> = new Array(rawLines.length);
  const concurrency = Math.min(4, rawLines.length);
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < rawLines.length) {
      const index = nextIdx++;
      const line = rawLines[index];
      const parts = line.split("\t");
      const code = parts[0] || "M";
      const isRename = code.startsWith("R");
      const prevName = isRename ? parts[1] : undefined;
      const filename = isRename ? parts[2] : parts[1];
      if (!filename) continue;
      const patchRes = await runGit(
        repoPath,
        ["diff", "--no-ext-diff", "--no-color", "--unified=3", ...diffRange, "--", filename],
        { allowFailure: true }
      );
      const rawPatch = patchRes.stdout || "";
      const hunkIdx = rawPatch.indexOf("\n@@");
      const cleanPatch = hunkIdx >= 0 ? rawPatch.slice(hunkIdx + 1) : rawPatch.startsWith("@@") ? rawPatch : "";
      const st = statsMap.get(filename) || { additions: 0, deletions: 0 };
      const status = code.startsWith("A")
        ? "added"
        : code.startsWith("D")
          ? "removed"
          : isRename
            ? "renamed"
            : "modified";
      results[index] = {
        filename,
        ...(prevName ? { previous_filename: prevName } : {}),
        status,
        additions: st.additions,
        deletions: st.deletions,
        changes: st.additions + st.deletions,
        patch: cleanPatch.slice(0, 40_000)
      };
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const files = results.filter(Boolean);

  return {
    source: "local",
    repoName: path.basename(repoPath),
    base_commit: baseMeta,
    commits: [
      {
        sha: headSha,
        commit: {
          message: headSubject || "",
          author: { name: headAuthor || "Unknown", email: headEmail || "", date: headDate || "" }
        }
      }
    ],
    total_commits: 1,
    files
  };
}

export async function buildWorkingTreeStatus(
  ctx: EngineContext,
  repoRoot: string
): Promise<WorkingTreeStatusSnapshot> {
  const inspection = await ctx.inspectLocalPath(repoRoot);
  if (!inspection.isGitRepo || !inspection.repoId) {
    throw new Error(`目标目录不是 Git 仓库: ${repoRoot}`);
  }
  const statusRes = await ctx.runGit(
    inspection.resolvedPath,
    ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall"],
    { allowFailure: true }
  );
  const tokens = statusRes.stdout.split("\0");
  const files: WorkingTreeFileItem[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const X = entry[0];
    const Y = entry[1];
    const filePath = entry.slice(3);
    let origPath: string | undefined;
    if (X === "R" || Y === "R" || X === "C" || Y === "C") {
      if (i + 1 < tokens.length) {
        origPath = tokens[i + 1];
        i++;
      }
    }
    const untracked = X === "?" && Y === "?";
    const staged = !untracked && X !== " ";
    const unstaged = !untracked && Y !== " ";
    const isConflict =
      X === "U" || Y === "U" || (X === "A" && Y === "A") || (X === "D" && Y === "D");
    let statusLabel = "修改";
    if (isConflict) statusLabel = "冲突";
    else if (untracked) statusLabel = "未跟踪";
    else if (X === "R" || Y === "R") statusLabel = "重命名";
    else if (X === "D" || Y === "D") statusLabel = "删除";
    else if (X === "A" || Y === "A") statusLabel = "新增";

    files.push({
      path: filePath,
      ...(origPath ? { origPath } : {}),
      indexStatus: X,
      worktreeStatus: Y,
      staged,
      unstaged,
      untracked,
      statusLabel
    });
  }

  const activeBranch = inspection.localBranches?.find((b) => b.isCurrent);
  return {
    repoRoot: inspection.resolvedPath,
    currentBranch: inspection.currentBranch || "main",
    detachedHead: Boolean(inspection.detachedHead),
    ...(activeBranch?.upstream ? { upstream: activeBranch.upstream } : {}),
    ahead: activeBranch?.ahead ?? 0,
    behind: activeBranch?.behind ?? 0,
    remotes: inspection.remotes ?? [],
    hasGithubToken: ctx.hasConfiguredToken(),
    files
  };
}
