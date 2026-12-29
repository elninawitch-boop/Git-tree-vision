import type { CanvasWindowMeta } from "../core/types";

export interface CanvasCommit {
  oid: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  committedAt: string;
  subject: string;
  hasHiddenAncestors?: boolean;
  oldestBoundary?: boolean;
  missingParents?: string[];
}

export interface CanvasRef {
  name: string;
  sha: string;
  inWindow?: boolean;
}

export interface CanvasInProgress {
  kind: "merge" | "rebase" | "cherry-pick" | null;
  conflictedFiles: string[];
}

export interface CanvasUndoTop {
  id: string;
  label: string;
  action: string;
}

export interface CanvasData {
  repoId: string;
  repoName: string;
  resolvedPath: string;
  currentBranch: string;
  detachedHead: boolean;
  headSha: string;
  workingTree?: { staged: number; modified: number; untracked: number; total: number; stashCount: number };
  commits: CanvasCommit[];
  localBranches: CanvasRef[];
  remoteBranches: CanvasRef[];
  tags: CanvasRef[];
  inProgress: CanvasInProgress;
  undoTop: CanvasUndoTop | null;
  windowMeta?: CanvasWindowMeta;
}

export interface PositionedNode {
  commit: CanvasCommit;
  col: number;
  lane: number;
  x: number;
  y: number;
  colourIdx: number;
  isWorktree?: boolean;
  isForkedWorktree?: boolean;
}

export interface PositionedEdge {
  from: PositionedNode;
  to: PositionedNode;
  colourIdx: number;
  isMergeEdge?: boolean;
  isDashed?: boolean;
}

export const COL_GAP = 164;
export const LANE_GAP = 168;
export const PAD_X = 96;
export const PAD_TOP = 94;
export const PAD_RIGHT = 156;
export const PAD_BOTTOM = 132;

/**
 * Computes a clean left-to-right (oldest -> newest) topological DAG layout.
 * Ensures newly branched-off child branches fork onto their own separated lane
 * instead of swallowing or continuing their parent branch's lane.
 */
export function layoutCanvasGraph(data: CanvasData): {
  nodes: PositionedNode[];
  edges: PositionedEdge[];
  width: number;
  height: number;
  nodeMap: Map<string, PositionedNode>;
} {
  const rawCommits = data.commits || [];
  if (rawCommits.length === 0) {
    return { nodes: [], edges: [], width: 520, height: 280, nodeMap: new Map() };
  }

  const byOid = new Map(rawCommits.map((c) => [c.oid, c]));
  // Reverse to oldest-first topological order
  const ordered: CanvasCommit[] = [];
  const visited = new Set<string>();
  const visit = (c: CanvasCommit) => {
    if (visited.has(c.oid)) return;
    visited.add(c.oid);
    for (const pOid of c.parents) {
      const parent = byOid.get(pOid);
      if (parent) visit(parent);
    }
    ordered.push(c);
  };
  for (let i = rawCommits.length - 1; i >= 0; i--) {
    visit(rawCommits[i]!);
  }

  // Compute topological X column (strictly > all visible parents)
  const colMap = new Map<string, number>();
  for (const c of ordered) {
    let maxParentCol = -1;
    for (const pOid of c.parents) {
      const pc = colMap.get(pOid);
      if (pc !== undefined && pc > maxParentCol) maxParentCol = pc;
    }
    colMap.set(c.oid, maxParentCol + 1);
  }

  // Primary spine (lane 0): prefer anchored commit when explicitly re-anchored,
  // otherwise main/master -> current branch -> any in-window branch.
  const inWindowLocalBranches = data.localBranches.filter((b) => byOid.has(b.sha));
  const spineBranch =
    inWindowLocalBranches.find((b) => b.name === "main" || b.name === "master") ||
    inWindowLocalBranches.find((b) => b.name === data.currentBranch) ||
    inWindowLocalBranches[0];
  const primarySpine = new Set<string>();
  const anchoredStart =
    data.windowMeta?.isAnchored && data.windowMeta.anchorOid && byOid.has(data.windowMeta.anchorOid)
      ? data.windowMeta.anchorOid
      : undefined;
  let cursorOid: string | undefined =
    anchoredStart ||
    spineBranch?.sha ||
    (data.headSha && byOid.has(data.headSha) ? data.headSha : undefined) ||
    ordered[ordered.length - 1]?.oid;
  while (cursorOid && byOid.has(cursorOid) && !primarySpine.has(cursorOid)) {
    primarySpine.add(cursorOid);
    cursorOid = byOid.get(cursorOid)?.parents[0];
  }

  // Assign lanes: lane 0 for primary spine, separate lanes for branch forks
  const laneMap = new Map<string, number>();
  const colourMap = new Map<string, number>();
  for (const oid of primarySpine) {
    laneMap.set(oid, 0);
    colourMap.set(oid, 0);
  }

  const localBranchTipOids = new Set(data.localBranches.map((b) => b.sha).filter(Boolean));
  // Match the branch part after the remote name exactly so local "fix" does not match "origin/team/fix",
  // while local "team/fix" still matches "origin/team/fix".
  const hasRemoteFor = (branchName: string): boolean =>
    Boolean(branchName) &&
    data.remoteBranches.some((r) => {
      const slash = r.name.indexOf("/");
      return slash >= 0 && r.name.slice(slash + 1) === branchName;
    });

  // Track exact occupied columns per lane so merge-induced column gaps stay reusable.
  const laneCols = new Map<number, Set<number>>();
  laneCols.set(
    0,
    new Set(ordered.filter((c) => primarySpine.has(c.oid)).map((c) => colMap.get(c.oid) ?? 0))
  );

  const isLaneFree = (lane: number, cols: number[]): boolean => {
    const occupied = laneCols.get(lane);
    if (!occupied) return true;
    return !cols.some((col) => occupied.has(col));
  };

  const assignChain = (tip: string, isNamedBranchChain: boolean): void => {
    if (!tip || !byOid.has(tip) || laneMap.has(tip)) return;
    // Walk down to the first already-assigned commit (lane 0 spine or an earlier-priority branch).
    // Do NOT break at other local branch tips: a bookmark pointing mid-chain must not slice a
    // continuation branch's first-parent line and force it onto a new lane.
    const chain: string[] = [];
    let cur: string | undefined = tip;
    while (cur && byOid.has(cur) && !laneMap.has(cur)) {
      chain.push(cur);
      cur = byOid.get(cur)?.parents[0];
    }
    if (chain.length === 0) return;

    const cols = chain.map((id) => colMap.get(id) ?? 0);

    const oldestInChain = chain[chain.length - 1]!;
    const baseParentOid = byOid.get(oldestInChain)?.parents[0];
    const baseParentLane = baseParentOid ? laneMap.get(baseParentOid) : undefined;

    const forbiddenLanes = new Set<number>([0]);
    if (
      baseParentLane !== undefined &&
      baseParentLane > 0 &&
      (isNamedBranchChain || (baseParentOid !== undefined && localBranchTipOids.has(baseParentOid)))
    ) {
      forbiddenLanes.add(baseParentLane);
    }

    let chosen = 1;
    while (forbiddenLanes.has(chosen) || !isLaneFree(chosen, cols)) {
      chosen++;
    }

    const occupied = laneCols.get(chosen) ?? new Set<number>();
    for (const col of cols) occupied.add(col);
    laneCols.set(chosen, occupied);

    for (const id of chain) {
      laneMap.set(id, chosen);
      colourMap.set(id, chosen);
    }
  };

  // Claim lanes in priority order: branches with a matching remote counterpart first (stable base
  // branches like fix before unpushed feature branches), then the currently checked-out branch
  // before dormant branches, then ancestor-first by tip column, then name for determinism.
  const orderedNonSpineBranches = data.localBranches
    .filter((b) => b.name !== spineBranch?.name && b.sha && byOid.has(b.sha))
    .slice()
    .sort((a, b) => {
      const aHasRemote = hasRemoteFor(a.name) ? 0 : 1;
      const bHasRemote = hasRemoteFor(b.name) ? 0 : 1;
      if (aHasRemote !== bHasRemote) return aHasRemote - bHasRemote;
      const aIsCurrent = a.name === data.currentBranch ? 0 : 1;
      const bIsCurrent = b.name === data.currentBranch ? 0 : 1;
      if (aIsCurrent !== bIsCurrent) return aIsCurrent - bIsCurrent;
      const colDiff = (colMap.get(a.sha) ?? 0) - (colMap.get(b.sha) ?? 0);
      if (colDiff !== 0) return colDiff;
      return a.name.localeCompare(b.name);
    });

  for (const branch of orderedNonSpineBranches) {
    assignChain(branch.sha, true);
  }

  if (data.headSha) {
    assignChain(data.headSha, false);
  }

  for (const commit of rawCommits) {
    assignChain(commit.oid, false);
  }

  // Guard against any two commits landing on identical (col, lane)
  const occupiedGrid = new Set<string>();
  for (const c of ordered) {
    const col = colMap.get(c.oid) ?? 0;
    let lane = laneMap.get(c.oid) ?? 0;
    while (occupiedGrid.has(`${col}:${lane}`)) {
      lane++;
      if (!colourMap.has(c.oid)) colourMap.set(c.oid, lane);
    }
    occupiedGrid.add(`${col}:${lane}`);
    laneMap.set(c.oid, lane);
  }

  const nodeMap = new Map<string, PositionedNode>();
  const nodes: PositionedNode[] = ordered.map((c) => {
    const col = colMap.get(c.oid) ?? 0;
    const lane = laneMap.get(c.oid) ?? 0;
    const node: PositionedNode = {
      commit: c,
      col,
      lane,
      x: PAD_X + col * COL_GAP,
      y: PAD_TOP + lane * LANE_GAP,
      colourIdx: colourMap.get(c.oid) ?? lane
    };
    nodeMap.set(c.oid, node);
    return node;
  });

  // Add dashed WORKTREE ghost node attached to HEAD when dirty.
  // If HEAD is on a newly branched-off branch sharing a commit with another local branch,
  // fork WORKTREE onto its own lane so it reads as the new branch's track.
  if ((data.workingTree?.total || 0) > 0 && data.headSha && nodeMap.has(data.headSha)) {
    const headNode = nodeMap.get(data.headSha)!;
    const otherLocalsAtHead = !data.detachedHead
      ? data.localBranches.filter((b) => b.sha === data.headSha && b.name !== data.currentBranch)
      : [];
    const currentOwnsLane =
      data.currentBranch === spineBranch?.name ||
      (headNode.lane > 0 &&
        hasRemoteFor(data.currentBranch) &&
        otherLocalsAtHead.every((b) => !hasRemoteFor(b.name)));
    const shouldForkWorktree = !data.detachedHead && otherLocalsAtHead.length > 0 && !currentOwnsLane;

    let wtCol = headNode.col + 1;
    let wtLane = headNode.lane;
    let wtColourIdx = headNode.colourIdx;
    let isForkedWorktree = false;

    if (shouldForkWorktree) {
      let candidate = 1;
      while (candidate === headNode.lane || !isLaneFree(candidate, [wtCol])) {
        candidate++;
      }
      wtLane = candidate;
      wtColourIdx = candidate;
      isForkedWorktree = true;
    }

    while (occupiedGrid.has(`${wtCol}:${wtLane}`)) wtCol++;
    occupiedGrid.add(`${wtCol}:${wtLane}`);
    const wtOccupied = laneCols.get(wtLane) ?? new Set<number>();
    wtOccupied.add(wtCol);
    laneCols.set(wtLane, wtOccupied);

    const wtNode: PositionedNode = {
      commit: {
        oid: "__WORKTREE__",
        parents: [data.headSha],
        authorName: "",
        authorEmail: "",
        authoredAt: "",
        committedAt: "",
        subject: `未提交改动 (${data.workingTree!.total})`
      },
      col: wtCol,
      lane: wtLane,
      x: PAD_X + wtCol * COL_GAP,
      y: PAD_TOP + wtLane * LANE_GAP,
      colourIdx: wtColourIdx,
      isWorktree: true,
      isForkedWorktree
    };
    nodes.push(wtNode);
    nodeMap.set(wtNode.commit.oid, wtNode);
  }

  const edges: PositionedEdge[] = [];
  for (const node of nodes) {
    node.commit.parents.forEach((pOid, idx) => {
      const parentNode = nodeMap.get(pOid);
      if (!parentNode) return;
      edges.push({
        from: parentNode,
        to: node,
        colourIdx: idx === 0 ? node.colourIdx : parentNode.colourIdx,
        isMergeEdge: idx > 0,
        isDashed: Boolean(node.isWorktree)
      });
    });
  }

  const maxCol = nodes.reduce((m, n) => Math.max(m, n.col), 0);
  const maxLane = nodes.reduce((m, n) => Math.max(m, n.lane), 0);

  return {
    nodes,
    edges,
    width: Math.max(540, PAD_X + maxCol * COL_GAP + PAD_RIGHT),
    height: Math.max(300, PAD_TOP + maxLane * LANE_GAP + PAD_BOTTOM),
    nodeMap
  };
}

/**
 * Pure OID-deduplicated merge of an expanded ancestor window into the current canvas window.
 * Recomputes boundary metadata (`hasHiddenAncestors`, `oldestBoundary`, `missingParents`),
 * ref `inWindow` flags, and `windowMeta` counts.
 */
export function mergeCanvasWindowData(existing: CanvasData, incoming: CanvasData): CanvasData {
  const mergedMap = new Map<string, CanvasCommit>();
  for (const c of existing.commits || []) {
    if (c.oid && !mergedMap.has(c.oid)) mergedMap.set(c.oid, c);
  }
  for (const c of incoming.commits || []) {
    if (c.oid && !mergedMap.has(c.oid)) mergedMap.set(c.oid, c);
  }

  const commits: CanvasCommit[] = [...mergedMap.values()].map((c) => {
    const missingParents = c.parents.filter((p) => !mergedMap.has(p));
    const hasHiddenAncestors = missingParents.length > 0;
    const oldestBoundary = hasHiddenAncestors && missingParents.length === c.parents.length;
    return {
      ...c,
      hasHiddenAncestors,
      oldestBoundary,
      missingParents
    };
  });

  const annotateRefs = (refs: CanvasRef[] | undefined): CanvasRef[] =>
    (refs || []).map((r) => ({ ...r, inWindow: mergedMap.has(r.sha) }));

  const localBranches = annotateRefs(incoming.localBranches ?? existing.localBranches);
  const remoteBranches = annotateRefs(incoming.remoteBranches ?? existing.remoteBranches);
  const tags = annotateRefs(incoming.tags ?? existing.tags);

  const baseMeta = existing.windowMeta ?? incoming.windowMeta;
  const windowMeta: CanvasWindowMeta | undefined = baseMeta
    ? {
        ...baseMeta,
        mode: "window",
        loadedCount: commits.length,
        totalLocalBranches: localBranches.length,
        outOfWindowLocalCount: localBranches.filter((b) => !b.inWindow).length,
        outOfWindowRemoteCount: remoteBranches.filter((r) => !r.inWindow).length
      }
    : undefined;

  return {
    ...existing,
    localBranches,
    remoteBranches,
    tags,
    commits,
    inProgress: incoming.inProgress ?? existing.inProgress,
    undoTop: incoming.undoTop ?? existing.undoTop,
    ...(windowMeta ? { windowMeta } : {})
  };
}
