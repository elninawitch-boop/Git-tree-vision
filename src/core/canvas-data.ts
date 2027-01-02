import {
  validateAuthorFilter,
  validateDateSpec,
  validateRepoRelativePath
} from "./commit-search";
import type {
  CanvasLinearSegment,
  CanvasWindowMeta,
  CanvasWindowOptions,
  EngineContext
} from "./types";

const ANCHOR_OID_RE = /^[0-9a-fA-F]{7,64}$/;
const LOG_FORMAT = "--format=%H%x09%P%x09%an%x09%ae%x09%aI%x09%cI%x09%s";

interface RawCanvasCommit {
  oid: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  committedAt: string;
  subject: string;
}

interface ParsedRefEntry {
  name: string;
  sha: string;
  committerTs: number;
  upstream?: string;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function parseLogCommits(stdout: string): RawCanvasCommit[] {
  if (!stdout) return [];
  return stdout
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
    .filter((c) => c.oid);
}

function parseBranchRefs(stdout: string, skipRemoteHead = false): ParsedRefEntry[] {
  if (!stdout) return [];
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, sha, tsRaw, upstream] = line.split("\t");
      return {
        name: name || "",
        sha: sha || "",
        committerTs: Number(tsRaw) || 0,
        ...(upstream ? { upstream } : {})
      };
    })
    .filter((r) => r.name && r.sha && (!skipRemoteHead || (!r.name.endsWith("/HEAD") && r.name.includes("/"))));
}

function parseTagRefs(stdout: string): Array<{ name: string; sha: string }> {
  if (!stdout) return [];
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, objectName, peeledSha] = line.split("\t");
      return { name: name || "", sha: peeledSha || objectName || "" };
    })
    .filter((r) => r.name && r.sha);
}

export function detectCollapsibleLinearSegments(
  commits: Array<{ oid: string; parents: string[]; hasHiddenAncestors?: boolean }>,
  pinnedShas: ReadonlySet<string>,
  minLength = 4
): CanvasLinearSegment[] {
  const byOid = new Map(commits.map((c) => [c.oid, c]));
  const childCount = new Map<string, number>();
  for (const c of commits) {
    for (const p of c.parents) {
      if (byOid.has(p)) {
        childCount.set(p, (childCount.get(p) ?? 0) + 1);
      }
    }
  }

  const isCollapsible = (c: { oid: string; parents: string[]; hasHiddenAncestors?: boolean }): boolean => {
    if (pinnedShas.has(c.oid)) return false;
    if (c.parents.length !== 1) return false;
    if (c.hasHiddenAncestors) return false;
    if ((childCount.get(c.oid) ?? 0) !== 1) return false;
    return byOid.has(c.parents[0]!);
  };

  const visited = new Set<string>();
  const segments: CanvasLinearSegment[] = [];

  for (const c of commits) {
    if (visited.has(c.oid) || !isCollapsible(c)) continue;
    // Start only at the newest node of a maximal collapsible run.
    let hasCollapsibleChild = false;
    for (const other of commits) {
      if (other.parents.includes(c.oid) && isCollapsible(other)) {
        hasCollapsibleChild = true;
        break;
      }
    }
    if (hasCollapsibleChild) continue;

    const oids: string[] = [];
    let cur: typeof c | undefined = c;
    while (cur && !visited.has(cur.oid) && isCollapsible(cur)) {
      visited.add(cur.oid);
      oids.push(cur.oid);
      cur = byOid.get(cur.parents[0]!);
    }
    if (oids.length >= minLength) {
      segments.push({
        headOid: oids[0]!,
        tailOid: oids[oids.length - 1]!,
        oids,
        count: oids.length
      });
    }
  }

  return segments;
}

export async function buildLocalCanvasData(
  ctx: EngineContext,
  repoRoot: string,
  optionsOrLimit?: number | CanvasWindowOptions
): Promise<any> {
  const opts: CanvasWindowOptions =
    typeof optionsOrLimit === "number" ? { limit: optionsOrLimit } : (optionsOrLimit ?? {});

  const mainCount = clampInt(opts.mainCount ?? opts.limit ?? 40, 8, 80);
  const rawAnchor = opts.anchorOid?.trim() || "";
  const branchTips = clampInt(
    opts.branchTips !== undefined ? opts.branchTips : rawAnchor ? 4 : 8,
    0,
    20
  );
  const branchCommitDepth = clampInt(opts.branchCommitDepth ?? 6, 1, 12);

  const since = opts.since ? validateDateSpec(opts.since, "起始时间") : "";
  const until = opts.until ? validateDateSpec(opts.until, "截止时间") : "";
  const author = opts.author ? validateAuthorFilter(opts.author) : "";
  const filePath = opts.filePath ? validateRepoRelativePath(repoRoot, opts.filePath) : "";
  const hasScopeFilter = Boolean(since || until || author || filePath);
  const hasContentScopeFilter = Boolean(author || filePath);

  const buildLogArgs = (extra: string[], revisions: string[]): string[] => {
    const args: string[] = ["--no-optional-locks"];
    if (filePath) args.push("--literal-pathspecs");
    args.push("log", ...extra);
    if (author) {
      args.push("--regexp-ignore-case", "--fixed-strings", `--author=${author}`);
    }
    if (since) args.push(`--since=${since}`);
    if (until) args.push(`--until=${until}`);
    args.push(LOG_FORMAT, ...revisions, "--");
    if (filePath) args.push(filePath);
    return args;
  };

  const inspection = await ctx.inspectLocalPath(repoRoot);
  if (!inspection.isGitRepo || !inspection.repoId) {
    throw new Error(`目标目录不是 Git 仓库: ${repoRoot}`);
  }

  let resolvedAnchorOid = "";
  if (rawAnchor) {
    if (!ANCHOR_OID_RE.test(rawAnchor)) {
      throw new Error("无效的锚点提交 SHA");
    }
    const anchorRes = await ctx.runGit(
      repoRoot,
      ["--no-optional-locks", "rev-parse", "--verify", "--quiet", `${rawAnchor}^{commit}`],
      { allowFailure: true }
    );
    if (anchorRes.code !== 0 || !anchorRes.stdout.trim()) {
      throw new Error(`找不到指定的锚点提交: ${rawAnchor}`);
    }
    resolvedAnchorOid = anchorRes.stdout.trim();
  }

  const [inProgress, headsFullRes, remotesFullRes, tagsFullRes] = await Promise.all([
    ctx.detectInProgressGitOp(repoRoot),
    ctx.runGit(
      repoRoot,
      [
        "--no-optional-locks",
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)%09%(upstream:short)",
        "refs/heads"
      ],
      { allowFailure: true }
    ),
    ctx.runGit(
      repoRoot,
      [
        "--no-optional-locks",
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)",
        "refs/remotes"
      ],
      { allowFailure: true }
    ),
    ctx.runGit(
      repoRoot,
      [
        "--no-optional-locks",
        "for-each-ref",
        "--format=%(refname:short)%09%(objectname)%09%(*objectname)",
        "refs/tags"
      ],
      { allowFailure: true }
    )
  ]);

  const localRefs = parseBranchRefs(headsFullRes.stdout);
  const remoteRefs = parseBranchRefs(remotesFullRes.stdout, true);
  const tagRefs = parseTagRefs(tagsFullRes.stdout);

  const spineAnchor = resolvedAnchorOid || inspection.headSha || localRefs[0]?.sha || "";
  const commitMap = new Map<string, RawCanvasCommit>();
  let spineCommits: RawCanvasCommit[] = [];

  if (spineAnchor) {
    // Query 1 + Query 2a in parallel: fetch continuous spine and unmerged refs together
    // to eliminate an extra git subprocess round-trip on canvas load.
    const [spineRes, unmergedRes] = await Promise.all([
      ctx.runGit(
        repoRoot,
        buildLogArgs(
          hasContentScopeFilter
            ? ["--topo-order", `--max-count=${mainCount}`]
            : ["--first-parent", `--max-count=${mainCount}`],
          [spineAnchor]
        ),
        { allowFailure: true }
      ),
      branchTips > 0
        ? ctx.runGit(
            repoRoot,
            [
              "--no-optional-locks",
              "for-each-ref",
              "--no-merged",
              spineAnchor,
              "--format=%(refname:short)",
              "refs/heads",
              "refs/remotes"
            ],
            { allowFailure: true }
          )
        : Promise.resolve({ code: 0, stdout: "", stderr: "" })
    ]);
    if (spineRes.code === 0) {
      spineCommits = parseLogCommits(spineRes.stdout);
      for (const c of spineCommits) {
        if (!commitMap.has(c.oid)) commitMap.set(c.oid, c);
      }
    }

    // Query 1b: recover short merged side-branch arcs for in-window merge commits
    // so merged feature branches (e.g. `ui (add)`, `Intertaction`) remain visible as
    // separate lanes instead of being flattened out by `--first-parent` + `--no-merged`.
    if (!hasContentScopeFilter && branchTips > 0 && spineCommits.length > 0) {
      const MAX_MERGED_ARCS = 6;
      const MAX_MERGED_SIDE_COMMITS = 24;
      const mergeSideQueries: Array<{ sideParent: string; firstParent: string }> = [];
      let seenMerges = 0;
      for (const c of spineCommits) {
        if (seenMerges >= MAX_MERGED_ARCS) break;
        if (c.parents.length <= 1) continue;
        const firstParent = c.parents[0]!;
        if (!commitMap.has(firstParent)) continue;
        let hasMissingSide = false;
        for (const sideParent of c.parents.slice(1)) {
          if (!commitMap.has(sideParent)) {
            mergeSideQueries.push({ sideParent, firstParent });
            hasMissingSide = true;
          }
        }
        if (hasMissingSide) seenMerges += 1;
      }

      if (mergeSideQueries.length > 0) {
        const mergedResults = await Promise.all(
          mergeSideQueries.map(({ sideParent, firstParent }) =>
            ctx.runGit(
              repoRoot,
              buildLogArgs(
                ["--topo-order", `--max-count=${branchCommitDepth}`],
                [sideParent, "--not", firstParent]
              ),
              { allowFailure: true }
            )
          )
        );
        let addedMerged = 0;
        for (const res of mergedResults) {
          if (res.code !== 0 || addedMerged >= MAX_MERGED_SIDE_COMMITS) continue;
          for (const c of parseLogCommits(res.stdout)) {
            if (addedMerged >= MAX_MERGED_SIDE_COMMITS) break;
            if (!commitMap.has(c.oid)) {
              commitMap.set(c.oid, c);
              addedMerged += 1;
            }
          }
        }
      }
    }

    // Query 2b: unique history segments for top K active unmerged branches
    if (branchTips > 0) {
      const unmergedNames = new Set(
        unmergedRes.code === 0
          ? unmergedRes.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean)
          : []
      );

      interface RankedCandidate {
        tier: number;
        committerTs: number;
        name: string;
        sha: string;
      }

      const candidates: RankedCandidate[] = [];
      for (const b of localRefs) {
        if (commitMap.has(b.sha) || !unmergedNames.has(b.name)) continue;
        let tier = 3;
        if (!inspection.detachedHead && b.name === inspection.currentBranch) tier = 0;
        else if (b.name === "main" || b.name === "master") tier = 1;
        else if (b.upstream) tier = 2;
        candidates.push({ tier, committerTs: b.committerTs, name: b.name, sha: b.sha });
      }
      for (const r of remoteRefs) {
        if (commitMap.has(r.sha) || !unmergedNames.has(r.name)) continue;
        candidates.push({ tier: 4, committerTs: r.committerTs, name: r.name, sha: r.sha });
      }

      candidates.sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier;
        if (a.committerTs !== b.committerTs) return b.committerTs - a.committerTs;
        return a.name.localeCompare(b.name);
      });

      const seenShas = new Set<string>();
      const selectedTips: string[] = [];
      for (const cand of candidates) {
        if (seenShas.has(cand.sha)) continue;
        seenShas.add(cand.sha);
        selectedTips.push(cand.sha);
        if (selectedTips.length >= branchTips) break;
      }

      if (selectedTips.length > 0) {
        const sideResults = await Promise.all(
          selectedTips.map((tipSha) =>
            ctx.runGit(
              repoRoot,
              buildLogArgs(
                ["--topo-order", `--max-count=${branchCommitDepth}`],
                [tipSha, "--not", spineAnchor]
              ),
              { allowFailure: true }
            )
          )
        );
        for (const sideRes of sideResults) {
          if (sideRes.code !== 0) continue;
          for (const c of parseLogCommits(sideRes.stdout)) {
            if (!commitMap.has(c.oid)) commitMap.set(c.oid, c);
          }
        }
      }
    }
  }

  const oldestSpineOid = spineCommits.length > 0 ? spineCommits[spineCommits.length - 1]!.oid : "";
  const commits = [...commitMap.values()].map((c) => {
    const missingParents = c.parents.filter((p) => !commitMap.has(p));
    const hasHiddenAncestors = missingParents.length > 0;
    const oldestBoundary =
      hasHiddenAncestors && (c.oid === oldestSpineOid || missingParents.length === c.parents.length);
    return {
      ...c,
      hasHiddenAncestors,
      oldestBoundary,
      missingParents
    };
  });

  const localBranches = localRefs.map((b) => ({
    name: b.name,
    sha: b.sha,
    inWindow: commitMap.has(b.sha)
  }));
  const remoteBranches = remoteRefs.map((r) => ({
    name: r.name,
    sha: r.sha,
    inWindow: commitMap.has(r.sha)
  }));
  const tags = tagRefs
    .map((t) => ({
      name: t.name,
      sha: t.sha,
      inWindow: commitMap.has(t.sha)
    }))
    .sort((a, b) => Number(b.inWindow) - Number(a.inWindow) || a.name.localeCompare(b.name))
    .slice(0, 80);

  const pinnedShas = new Set<string>();
  if (inspection.headSha) pinnedShas.add(inspection.headSha);
  for (const b of localRefs) pinnedShas.add(b.sha);
  for (const r of remoteRefs) pinnedShas.add(r.sha);
  for (const t of tagRefs) pinnedShas.add(t.sha);

  const linearSegments = detectCollapsibleLinearSegments(commits, pinnedShas);

  const windowMeta: CanvasWindowMeta = {
    mode: "window",
    anchorOid: spineAnchor,
    isAnchored: Boolean(resolvedAnchorOid),
    mainCount,
    branchTips,
    loadedCount: commits.length,
    totalLocalBranches: localBranches.length,
    outOfWindowLocalCount: localBranches.filter((b) => !b.inWindow).length,
    outOfWindowRemoteCount: remoteBranches.filter((r) => !r.inWindow).length,
    ...(hasScopeFilter
      ? {
          filters: {
            ...(since ? { since } : {}),
            ...(until ? { until } : {}),
            ...(author ? { author } : {}),
            ...(filePath ? { filePath } : {})
          }
        }
      : {}),
    linearSegments
  };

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
    localBranches,
    remoteBranches,
    tags,
    inProgress,
    undoTop: undoStack[0] ? { id: undoStack[0].id, label: undoStack[0].label, action: undoStack[0].action } : null,
    windowMeta
  };
}
