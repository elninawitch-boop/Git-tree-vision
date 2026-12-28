import type { EngineContext } from "./types";

export async function buildLocalCanvasData(
  ctx: EngineContext,
  repoRoot: string,
  limit = 26
): Promise<any> {
  const inspection = await ctx.inspectLocalPath(repoRoot);
  if (!inspection.isGitRepo || !inspection.repoId) {
    throw new Error(`目标目录不是 Git 仓库: ${repoRoot}`);
  }

  const maxCount = Math.max(8, Math.min(45, limit));
  const [logRes, inProgress] = await Promise.all([
    inspection.headSha || inspection.localBranches?.length || inspection.remoteBranches?.length
      ? ctx.runGit(
          repoRoot,
          [
            "log",
            "--topo-order",
            `--max-count=${maxCount}`,
            "--format=%H%x09%P%x09%an%x09%ae%x09%aI%x09%cI%x09%s",
            "--branches",
            "--remotes",
            "--tags",
            ...(inspection.headSha ? [inspection.headSha] : [])
          ],
          { allowFailure: false }
        )
      : Promise.resolve({ code: 0, stdout: "", stderr: "" }),
    ctx.detectInProgressGitOp(repoRoot)
  ]);

  const commits =
    logRes.code === 0
      ? logRes.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [oid, parentsRaw, authorName, authorEmail, authoredAt, committedAt, ...subjParts] =
              line.split("\t");
            return {
              oid: oid || "",
              parents: (parentsRaw || "").split(" ").filter(Boolean),
              authorName: authorName || "Unknown",
              authorEmail: authorEmail || "",
              authoredAt: authoredAt || "",
              committedAt: committedAt || "",
              subject: subjParts.join("\t") || "(无提交说明)"
            };
          })
          .filter((c) => c.oid)
      : [];

  const [headsFullRes, remotesFullRes, tagsFullRes] = await Promise.all([
    ctx.runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/heads"], {
      allowFailure: true
    }),
    ctx.runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/remotes"], {
      allowFailure: true
    }),
    ctx.runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)%09%(objectname)%09%(*objectname)", "refs/tags"], {
      allowFailure: true
    })
  ]);

  const parseFullRefs = (stdout: string, skipRemoteHead = false) =>
    stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, objectName, peeledSha] = line.split("\t");
        return { name: name || "", sha: peeledSha || objectName || "" };
      })
      .filter((r) => r.name && r.sha && (!skipRemoteHead || (!r.name.endsWith("/HEAD") && r.name.includes("/"))));

  const undoStack = ctx.getState().canvasUndoMap[inspection.repoId] ?? [];

  return {
    repoId: inspection.repoId,
    repoName: inspection.repoName,
    resolvedPath: inspection.resolvedPath,
    currentBranch: inspection.currentBranch,
    detachedHead: Boolean(inspection.detachedHead),
    headSha: inspection.headSha || "",
    workingTree: inspection.workingTree,
    commits,
    localBranches: parseFullRefs(headsFullRes.stdout),
    remoteBranches: parseFullRefs(remotesFullRes.stdout, true),
    tags: parseFullRefs(tagsFullRes.stdout).slice(0, 40),
    inProgress,
    undoTop: undoStack[0] ? { id: undoStack[0].id, label: undoStack[0].label, action: undoStack[0].action } : null
  };
}
