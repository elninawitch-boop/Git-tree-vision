export interface CanvasCommit {
  oid: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  committedAt: string;
  subject: string;
}

export interface CanvasRef {
  name: string;
  sha: string;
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

  // Primary spine (lane 0): prefer main/master, fallback to current HEAD first-parent chain
  const spineBranch =
    data.localBranches.find((b) => b.name === "main" || b.name === "master") ||
    data.localBranches.find((b) => b.name === data.currentBranch) ||
    data.localBranches[0];
  const primarySpine = new Set<string>();
  let cursorOid: string | undefined = spineBranch?.sha || data.headSha || ordered[ordered.length - 1]?.oid;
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
  const hasRemoteFor = (branchName: string): boolean =>
    data.remoteBranches.some((r) => r.name.endsWith(`/${branchName}`));

  // Track occupied (col) ranges per lane so non-overlapping short branches can share lanes cleanly
  const laneRanges = new Map<number, Array<{ minCol: number; maxCol: number }>>();
  laneRanges.set(
    0,
    ordered
      .filter((c) => primarySpine.has(c.oid))
      .map((c) => {
        const col = colMap.get(c.oid) ?? 0;
        return { minCol: col, maxCol: col };
      })
  );

  const isLaneFree = (lane: number, minCol: number, maxCol: number): boolean => {
    const spans = laneRanges.get(lane);
    if (!spans) return true;
    return !spans.some((s) => !(maxCol < s.minCol || minCol > s.maxCol));
  };

  const assignChain = (tip: string, isNamedBranchChain: boolean): void => {
    if (!tip || !byOid.has(tip) || laneMap.has(tip)) return;
    const chain: string[] = [];
    let cur: string | undefined = tip;
    while (cur && byOid.has(cur) && !laneMap.has(cur)) {
      if (cur !== tip && localBranchTipOids.has(cur)) break;
      chain.push(cur);
      cur = byOid.get(cur)?.parents[0];
    }
    if (chain.length === 0) return;

    const cols = chain.map((id) => colMap.get(id) ?? 0);
    const minCol = Math.min(...cols);
    const maxCol = Math.max(...cols);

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
    while (forbiddenLanes.has(chosen) || !isLaneFree(chosen, minCol, maxCol)) {
      chosen++;
    }

    const existing = laneRanges.get(chosen) ?? [];
    existing.push({ minCol, maxCol });
    laneRanges.set(chosen, existing);

    for (const id of chain) {
      laneMap.set(id, chosen);
      colourMap.set(id, chosen);
    }
  };

  // Order non-spine local branches ancestor-first so parent branches (e.g. fix) claim lanes
  // before child branches (e.g. vision).
  const orderedNonSpineBranches = data.localBranches
    .filter((b) => b.name !== spineBranch?.name && b.sha && byOid.has(b.sha))
    .slice()
    .sort((a, b) => {
      const colDiff = (colMap.get(a.sha) ?? 0) - (colMap.get(b.sha) ?? 0);
      if (colDiff !== 0) return colDiff;
      const aHasRemote = hasRemoteFor(a.name) ? 0 : 1;
      const bHasRemote = hasRemoteFor(b.name) ? 0 : 1;
      if (aHasRemote !== bHasRemote) return aHasRemote - bHasRemote;
      const aIsCurrent = a.name === data.currentBranch ? 1 : 0;
      const bIsCurrent = b.name === data.currentBranch ? 1 : 0;
      if (aIsCurrent !== bIsCurrent) return aIsCurrent - bIsCurrent;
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
      while (candidate === headNode.lane || !isLaneFree(candidate, wtCol, wtCol)) {
        candidate++;
      }
      wtLane = candidate;
      wtColourIdx = candidate;
      isForkedWorktree = true;
      const existing = laneRanges.get(wtLane) ?? [];
      existing.push({ minCol: wtCol, maxCol: wtCol });
      laneRanges.set(wtLane, existing);
    }

    while (occupiedGrid.has(`${wtCol}:${wtLane}`)) wtCol++;
    occupiedGrid.add(`${wtCol}:${wtLane}`);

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
