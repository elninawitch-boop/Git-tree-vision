import { escapeHtml, shortSha } from "./render-github";
import { triggerForceFeedback } from "./tactile";
import type { Transport } from "./transport";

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

export interface CanvasActionPayload {
  action:
    | "checkout"
    | "create_branch"
    | "delete_branch"
    | "move_branch"
    | "merge"
    | "rebase"
    | "cherry_pick"
    | "abort_in_progress"
    | "continue_in_progress"
    | "undo_canvas_action"
    | "stash_push";
  target?: string;
  startPoint?: string;
  intoBranch?: string;
  noFf?: boolean;
  createTracking?: boolean;
}

export interface CanvasCallbacks {
  onSelectCommit: (commit: CanvasCommit) => void;
  onExecuteAction: (payload: CanvasActionPayload) => Promise<void>;
  onOpenNewBranchModal: (startPoint?: string) => void;
  onAskAiConflict: (inProgress: CanvasInProgress) => void;
  onShowBranchMenu: (branchName: string, clientX: number, clientY: number) => void;
  onOpenModal: (html: string, bind: (modalEl: HTMLElement, close: () => void) => void) => void;
  onShowToast: (msg: string, isError?: boolean) => void;
  onCompareCommits?: (baseSha: string, headSha: string) => void;
}

interface PositionedNode {
  commit: CanvasCommit;
  col: number;
  lane: number;
  x: number;
  y: number;
  colourIdx: number;
  isWorktree?: boolean;
}

interface PositionedEdge {
  from: PositionedNode;
  to: PositionedNode;
  colourIdx: number;
  isMergeEdge?: boolean;
  isDashed?: boolean;
}

const LIGHT_PALETTE = ["#2563eb", "#ea580c", "#16a34a", "#9333ea", "#0891b2", "#db2777", "#ca8a04"];
const DARK_PALETTE = ["#3b82f6", "#fb923c", "#22c55e", "#c084fc", "#22d3ee", "#f472b6", "#facc15"];

const COL_GAP = 164;
const LANE_GAP = 168;
const PAD_X = 96;
const PAD_TOP = 94;
const PAD_RIGHT = 156;
const PAD_BOTTOM = 132;

function paletteColor(idx: number, isDark: boolean): string {
  const pal = isDark ? DARK_PALETTE : LIGHT_PALETTE;
  return pal[((idx % pal.length) + pal.length) % pal.length]!;
}

/**
 * Computes a clean left-to-right (oldest -> newest) topological DAG layout.
 */
function layoutCanvasGraph(data: CanvasData): {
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

  // Walk newest-first along branch tips to assign coherent branch lanes
  let nextLane = 1;
  const branchTips = [
    ...data.localBranches.map((b) => b.sha),
    ...(data.headSha ? [data.headSha] : []),
    ...rawCommits.map((c) => c.oid)
  ];

  // Track occupied (col) ranges per lane so non-overlapping short branches can share lanes cleanly
  const laneRanges = new Map<number, Array<{ minCol: number; maxCol: number }>>();
  laneRanges.set(0, ordered.filter((c) => primarySpine.has(c.oid)).map((c) => {
    const col = colMap.get(c.oid) ?? 0;
    return { minCol: col, maxCol: col };
  }));

  const isLaneFree = (lane: number, minCol: number, maxCol: number): boolean => {
    const spans = laneRanges.get(lane);
    if (!spans) return true;
    return !spans.some((s) => !(maxCol < s.minCol || minCol > s.maxCol));
  };

  for (const tip of branchTips) {
    if (!tip || !byOid.has(tip) || laneMap.has(tip)) continue;
    const chain: string[] = [];
    let cur: string | undefined = tip;
    while (cur && byOid.has(cur) && !laneMap.has(cur)) {
      chain.push(cur);
      cur = byOid.get(cur)?.parents[0];
    }
    if (chain.length === 0) continue;
    const cols = chain.map((id) => colMap.get(id) ?? 0);
    const minCol = Math.min(...cols);
    const maxCol = Math.max(...cols);

    let chosen = 1;
    while (!isLaneFree(chosen, minCol, maxCol)) chosen++;
    if (chosen >= nextLane) nextLane = chosen + 1;
    const existing = laneRanges.get(chosen) ?? [];
    existing.push({ minCol, maxCol });
    laneRanges.set(chosen, existing);

    for (const id of chain) {
      laneMap.set(id, chosen);
      colourMap.set(id, chosen);
    }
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

  // Add dashed WORKTREE ghost node attached to HEAD when dirty
  if ((data.workingTree?.total || 0) > 0 && data.headSha && nodeMap.has(data.headSha)) {
    const headNode = nodeMap.get(data.headSha)!;
    let wtCol = headNode.col + 1;
    while (occupiedGrid.has(`${wtCol}:${headNode.lane}`)) wtCol++;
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
      lane: headNode.lane,
      x: PAD_X + wtCol * COL_GAP,
      y: headNode.y,
      colourIdx: headNode.colourIdx,
      isWorktree: true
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

function cubicPath(x1: number, y1: number, x2: number, y2: number): string {
  if (y1 === y2) return `M ${x1} ${y1} L ${x2} ${y2}`;
  const dx = Math.max(36, (x2 - x1) * 0.52);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function isCommitReachableFrom(
  ancestorOid: string,
  tipOid: string,
  byOid: Map<string, CanvasCommit>
): boolean {
  if (!ancestorOid || !tipOid) return false;
  if (ancestorOid === tipOid) return true;
  const seen = new Set<string>();
  const stack = [tipOid];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === ancestorOid) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const commit = byOid.get(cur);
    if (commit) {
      for (const p of commit.parents) stack.push(p);
    }
  }
  return false;
}

function previewBranchPillSvg(
  cx: number,
  cy: number,
  label: string,
  borderColor: string,
  isAccent = false
): string {
  const safe = escapeHtml(label);
  const approxWidth = Math.max(54, Math.min(136, label.length * 7.5 + 22));
  const x = cx - approxWidth / 2;
  const y = cy - 11;
  return `
    <g>
      <rect x="${x}" y="${y}" width="${approxWidth}" height="22" rx="11"
        fill="${isAccent ? borderColor : "var(--wb-bg)"}"
        stroke="${borderColor}" stroke-width="1.8" />
      <text x="${cx}" y="${cy + 4}" text-anchor="middle"
        class="ic-pv-pill" style="fill:${isAccent ? "#ffffff" : "var(--wb-text)"};">${safe}</text>
    </g>`;
}

type PreviewOperation = "merge" | "rebase" | "move_branch" | "checkout" | "cherry_pick";

interface PreviewOption {
  op: PreviewOperation;
  label: string;
  badge: string;
}

export class InteractiveGitCanvas {
  private zoom = 1;
  private selectedOid: string | null = null;
  private data: CanvasData | null = null;
  private lastLayout: ReturnType<typeof layoutCanvasGraph> | null = null;
  private pairMode = false;
  private pairSource: {
    kind: "branch" | "commit";
    sha: string;
    branchName?: string;
    isCurrent?: boolean;
  } | null = null;

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: CanvasCallbacks
  ) {}

  public setData(data: CanvasData): void {
    if (this.pairSource) {
      const repoChanged = this.data && this.data.repoId !== data.repoId;
      const missingSha = !data.commits.some((c) => c.oid === this.pairSource!.sha);
      if (repoChanged || missingSha) {
        this.pairSource = null;
      }
    }
    this.data = data;
    this.render();
  }

  public async loadFromTransport(
    transport: Pick<Transport, "invoke">,
    repositoryId: string,
    repoPath?: string,
    limit = 26
  ): Promise<CanvasData> {
    const res = await transport.invoke<{ data: CanvasData }>("app_local_graph_op", {
      op: "canvas_data",
      repositoryId,
      ...(repoPath ? { repoPath } : {}),
      limit
    });
    this.setData(res.data);
    return res.data;
  }

  public setThemeChanged(): void {
    if (this.data) this.render();
  }

  public openBranchPairPreview(srcBranch: string, dstBranch: string): void {
    const data = this.data;
    if (!data) return;
    const branchShaMap = new Map(data.localBranches.map((b) => [b.name, b.sha]));
    const srcSha = branchShaMap.get(srcBranch) || "";
    const dstSha = branchShaMap.get(dstBranch) || "";
    if (!srcSha || !dstSha) return;
    const byOid = new Map(data.commits.map((c) => [c.oid, c]));
    const resolved = this.resolveBranchPairOptions(
      srcBranch,
      srcSha,
      srcBranch === data.currentBranch && !data.detachedHead,
      dstBranch,
      dstSha,
      byOid
    );
    if (resolved) {
      this.openActionPreviewModal({ ...resolved, sourceSha: srcSha });
    }
  }

  private resolveBranchPairOptions(
    srcBranch: string,
    srcSha: string,
    isSrcCurrent: boolean,
    dstBranch: string,
    dstSha: string,
    byOid: Map<string, CanvasCommit>
  ): {
    title: string;
    options: PreviewOption[];
    sourceBranch: string;
    targetBranch?: string;
    targetSha: string;
    allowDirectionSwap: boolean;
  } | null {
    const data = this.data!;
    if (srcSha === dstSha) {
      if (isSrcCurrent && dstBranch !== data.currentBranch) {
        return {
          title: `切换当前分支：${srcBranch} → ${dstBranch}`,
          options: [{ op: "checkout", label: `切换到分支 ${dstBranch}`, badge: "Checkout" }],
          sourceBranch: srcBranch,
          targetBranch: dstBranch,
          targetSha: dstSha,
          allowDirectionSwap: false
        };
      }
      if (!isSrcCurrent && dstBranch === data.currentBranch) {
        return {
          title: `切换当前分支：${dstBranch} → ${srcBranch}`,
          options: [{ op: "checkout", label: `切换到分支 ${srcBranch}`, badge: "Checkout" }],
          sourceBranch: dstBranch,
          targetBranch: srcBranch,
          targetSha: srcSha,
          allowDirectionSwap: false
        };
      }
      this.callbacks.onShowToast(`「${srcBranch}」与「${dstBranch}」已在同一提交 (${shortSha(srcSha)}) 上，无需合并或变基`);
      return null;
    }

    const srcInDst = isCommitReachableFrom(srcSha, dstSha, byOid);
    const dstInSrc = isCommitReachableFrom(dstSha, srcSha, byOid);

    if (srcInDst) {
      return {
        title: `快进同步：${srcBranch} → ${dstBranch}`,
        options: [
          { op: "move_branch", label: `快进同步（把 ${srcBranch} 推进到 ${dstBranch}）`, badge: "Fast-Forward" }
        ],
        sourceBranch: srcBranch,
        targetBranch: dstBranch,
        targetSha: dstSha,
        allowDirectionSwap: false
      };
    }

    if (dstInSrc) {
      return {
        title: `合并分支：${srcBranch} → ${dstBranch}`,
        options: [
          { op: "merge", label: `Merge 合并 (${srcBranch} → ${dstBranch})`, badge: "同步到目标分支" },
          { op: "move_branch", label: `移动指针 (把 ${srcBranch} 退回到 ${dstBranch})`, badge: "回退指针" }
        ],
        sourceBranch: srcBranch,
        targetBranch: dstBranch,
        targetSha: dstSha,
        allowDirectionSwap: false
      };
    }

    return {
      title: `分支操作：${srcBranch} ⇄ ${dstBranch}`,
      options: [
        { op: "merge", label: `Merge 汇合 (${srcBranch} → ${dstBranch})`, badge: "保留双线汇合" },
        { op: "rebase", label: `Rebase 变基 (${srcBranch} 接到 ${dstBranch} 后)`, badge: "变基为直线" },
        { op: "move_branch", label: `移动指针 (把 ${srcBranch} 移到 ${dstBranch})`, badge: "git branch -f" }
      ],
      sourceBranch: srcBranch,
      targetBranch: dstBranch,
      targetSha: dstSha,
      allowDirectionSwap: true
    };
  }

  public focusHead(): void {
    const scroller = this.container.querySelector<HTMLElement>(".ic-viewport");
    if (!scroller || !this.data || !this.lastLayout) return;
    const headNode = this.lastLayout.nodeMap.get(this.data.headSha);
    if (!headNode) return;
    const targetLeft = Math.max(0, headNode.x * this.zoom - scroller.clientWidth * 0.6);
    const targetTop = Math.max(0, headNode.y * this.zoom - scroller.clientHeight * 0.45);
    scroller.scrollTo({ left: targetLeft, top: targetTop, behavior: "smooth" });
  }

  public render(): void {
    const data = this.data;
    if (!data) {
      this.container.innerHTML = `<div class="ic-empty">正在准备交互画布…</div>`;
      return;
    }

    const isDark = document.body.classList.contains("dark");
    const layout = layoutCanvasGraph(data);
    this.lastLayout = layout;

    if (layout.nodes.length === 0) {
      this.container.innerHTML = `
        <div class="ic-empty">
          <div style="font-weight:600;margin-bottom:6px;">当前仓库还没有提交记录</div>
          <div style="color:var(--wb-muted);">创建首个 Commit 后，即可在此画布上拖拽管理分支与合并。</div>
        </div>`;
      return;
    }

    const prevViewport = this.container.querySelector<HTMLElement>(".ic-viewport");
    const prevScrollLeft = prevViewport?.scrollLeft ?? Math.max(0, layout.width * this.zoom - 520);
    const prevScrollTop = prevViewport?.scrollTop ?? 0;

    // Group refs by commit SHA
    const localRefsBySha = new Map<string, CanvasRef[]>();
    for (const b of data.localBranches) {
      const list = localRefsBySha.get(b.sha) ?? [];
      list.push(b);
      localRefsBySha.set(b.sha, list);
    }
    const remoteRefsBySha = new Map<string, CanvasRef[]>();
    for (const r of data.remoteBranches) {
      const list = remoteRefsBySha.get(r.sha) ?? [];
      list.push(r);
      remoteRefsBySha.set(r.sha, list);
    }

    const conflictKindLabel =
      data.inProgress.kind === "rebase"
        ? "Rebase 变基冲突"
        : data.inProgress.kind === "merge"
          ? "Merge 合并冲突"
          : data.inProgress.kind === "cherry-pick"
            ? "Cherry-pick 摘取冲突"
            : "";

    this.container.innerHTML = `
      <div class="ic-shell">
        <div class="ic-toolbar">
          <div class="ic-legend">
            <span class="ic-time-axis">时间顺序：旧提交 ──────→ 新提交</span>
            <span class="ic-tip">拖「便利贴」靠近边缘可自动滚屏 · 按住 Shift 或点「🔗 双选」可跨屏配对操作</span>
          </div>
          <div class="ic-controls">
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn ${this.pairMode ? "active-util" : ""}" id="ic-pair-mode-btn"
              title="开启双选模式（也可随时按住 Shift 依次点击两个分支或提交）">
              🔗 双选操作
            </button>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-undo-btn"
              ${data.undoTop ? "" : "disabled"}
              title="${data.undoTop ? escapeHtml(data.undoTop.label) : "暂无可撤销的画布操作"}">
              ↺ 撤销${data.undoTop ? "" : ""}
            </button>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-focus-head" title="定位到当前 HEAD">⌖ 定位 HEAD</button>
            <div class="ic-zoom-group">
              <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-zoom-out" title="缩小">−</button>
              <span class="ic-zoom-val">${Math.round(this.zoom * 100)}%</span>
              <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-zoom-in" title="放大">＋</button>
            </div>
          </div>
        </div>

        ${
          this.pairMode || this.pairSource
            ? `<div class="ic-pair-banner">
                <span>${
                  this.pairSource
                    ? `① 已选起点：<strong>${escapeHtml(
                        this.pairSource.kind === "branch" && this.pairSource.branchName
                          ? `分支 ${this.pairSource.branchName}`
                          : `提交 ${shortSha(this.pairSource.sha)}`
                      )}</strong> → 请点击第 2 个目标「分支」或「提交」弹出操作面板`
                    : "🔗 双选模式：请点击第 1 个「分支便利贴」或「提交圆点」作为起点（按 Esc 退出）"
                }</span>
                <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-pair-cancel">${this.pairSource ? "取消" : "退出"}</button>
              </div>`
            : ""
        }

        ${
          data.inProgress.kind
            ? `<div class="ic-conflict-bar">
                <div class="ic-conflict-info">
                  <strong>⚠ ${escapeHtml(conflictKindLabel)}</strong>
                  <span>${
                    data.inProgress.conflictedFiles.length > 0
                      ? `冲突文件 (${data.inProgress.conflictedFiles.length}): ${data.inProgress.conflictedFiles.slice(0, 3).map(escapeHtml).join(", ")}${data.inProgress.conflictedFiles.length > 3 ? "…" : ""}`
                      : "工作区存在进行中的状态，冲突已处理可直接点「继续完成」"
                  }</span>
                </div>
                <div class="ic-conflict-actions">
                  <button type="button" class="wb-btn wb-btn-danger wb-btn-xs spring-btn" id="ic-conflict-abort">中止恢复 (--abort)</button>
                  <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="ic-conflict-continue">继续完成 (--continue)</button>
                  <button type="button" class="wb-btn wb-btn-xs spring-btn" id="ic-conflict-ai">让 AI 帮我解冲突</button>
                </div>
              </div>`
            : ""
        }

        <div class="ic-viewport" id="ic-viewport">
          <div class="ic-stage" id="ic-stage" style="width:${layout.width * this.zoom}px;height:${layout.height * this.zoom}px;">
            <div class="ic-zoom-layer" id="ic-zoom-layer" style="width:${layout.width}px;height:${layout.height}px;transform:scale(${this.zoom});">
              <svg class="ic-svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">
                ${layout.edges
                  .map((edge) => {
                    const stroke = paletteColor(edge.colourIdx, isDark);
                    const d = cubicPath(edge.from.x, edge.from.y, edge.to.x, edge.to.y);
                    return `<path class="ic-edge ${edge.isDashed ? "dashed" : ""}" d="${d}" stroke="${stroke}" />`;
                  })
                  .join("")}
                <path id="ic-ghost-tether" class="ic-ghost-tether" d="" hidden />
              </svg>

              <div class="ic-overlay">
                ${layout.nodes
                  .map((node) => {
                    const color = paletteColor(node.colourIdx, isDark);
                    const isHead = !node.isWorktree && node.commit.oid === data.headSha;
                    const isSelected = !node.isWorktree && node.commit.oid === this.selectedOid;
                    const locals = node.isWorktree ? [] : localRefsBySha.get(node.commit.oid) ?? [];
                    const remotes = node.isWorktree ? [] : remoteRefsBySha.get(node.commit.oid) ?? [];

                    const currentSticky =
                      isHead && !data.detachedHead
                        ? locals.find((b) => b.name === data.currentBranch)
                        : null;
                    const otherLocals = locals.filter((b) => b.name !== currentSticky?.name);

                    const topStickyHtml =
                      isHead && data.detachedHead
                        ? `<div class="ic-sticky-stack top">
                             <div class="ic-sticky head-sticky" draggable="false" data-drag-kind="head" data-origin-sha="${escapeHtml(node.commit.oid)}" title="按住拖拽切换 HEAD 位置">
                               <span>HEAD (游离)</span>
                             </div>
                             <div class="ic-stem" style="background:var(--wb-accent);"></div>
                           </div>`
                        : currentSticky
                          ? `<div class="ic-sticky-stack top">
                               <div class="ic-sticky head-sticky ${this.pairSource?.kind === "branch" && this.pairSource.branchName === currentSticky.name ? "ic-pair-source" : ""}" draggable="false" data-drag-kind="branch" data-branch-name="${escapeHtml(currentSticky.name)}" data-origin-sha="${escapeHtml(node.commit.oid)}" data-is-current="true" title="点击或拖拽到其他分支/提交">
                                 <span>HEAD → ${escapeHtml(currentSticky.name)}</span>
                               </div>
                               <div class="ic-stem" style="background:var(--wb-accent);"></div>
                             </div>`
                          : "";

                    const bottomStickiesHtml =
                      otherLocals.length > 0 || remotes.length > 0
                        ? `<div class="ic-sticky-stack bottom">
                             <div class="ic-stem" style="background:${color};"></div>
                             <div class="ic-sticky-row">
                               ${otherLocals
                                 .map(
                                   (b) => `
                                 <div class="ic-sticky branch-sticky ${this.pairSource?.kind === "branch" && this.pairSource.branchName === b.name ? "ic-pair-source" : ""}" draggable="false" style="--st-color:${color};"
                                   data-drag-kind="branch" data-branch-name="${escapeHtml(b.name)}"
                                   data-origin-sha="${escapeHtml(node.commit.oid)}" data-is-current="false"
                                   title="点击菜单，或拖拽到目标分支/圆点（Merge / Rebase / 移动指针）">
                                   <span>${escapeHtml(b.name)}</span>
                                 </div>`
                                 )
                                 .join("")}
                               ${remotes
                                 .slice(0, 2)
                                 .map(
                                   (r) => `
                                 <div class="ic-remote-chip" title="远端分支同步位置: ${escapeHtml(r.name)}">
                                   <span>↗ ${escapeHtml(r.name)}</span>
                                 </div>`
                                 )
                                 .join("")}
                             </div>
                           </div>`
                        : "";

                    const isPairCommitSource =
                      !node.isWorktree &&
                      this.pairSource?.kind === "commit" &&
                      this.pairSource.sha === node.commit.oid;

                    return `
                      <div class="ic-node-anchor ${node.isWorktree ? "worktree" : ""} ${isHead ? "is-head" : ""} ${isSelected ? "is-selected" : ""} ${isPairCommitSource ? "ic-pair-source" : ""}"
                        data-node-oid="${escapeHtml(node.commit.oid)}"
                        style="left:${node.x}px;top:${node.y}px;--node-color:${color};">
                        ${topStickyHtml}
                        <div class="ic-circle-wrap">
                          <button type="button" class="ic-circle ${node.commit.parents.length > 1 ? "is-merge" : ""}"
                            draggable="false"
                            data-circle-oid="${escapeHtml(node.commit.oid)}"
                            ${!node.isWorktree ? `data-drag-kind="commit" data-origin-sha="${escapeHtml(node.commit.oid)}"` : ""}
                            title="${escapeHtml(node.commit.subject)} (${escapeHtml(shortSha(node.commit.oid))})">
                            <span class="ic-circle-dot"></span>
                          </button>
                          ${
                            !node.isWorktree
                              ? `<button type="button" class="ic-node-handle fork" draggable="false" data-drag-kind="fork" data-origin-sha="${escapeHtml(node.commit.oid)}" title="点击或拖出新建分支">＋</button>
                                 <button type="button" class="ic-node-handle pick" draggable="false" data-drag-kind="commit" data-origin-sha="${escapeHtml(node.commit.oid)}" title="将此提交单独摘取到其他分叉分支 (Cherry-pick)">⇢</button>`
                              : ""
                          }
                        </div>
                        <div class="ic-caption">
                          <code class="ic-sha">${node.isWorktree ? "WORKTREE" : escapeHtml(shortSha(node.commit.oid))}</code>
                          <span class="ic-subj" title="${escapeHtml(node.commit.subject)}">${escapeHtml(node.commit.subject)}</span>
                        </div>
                        ${bottomStickiesHtml}
                      </div>`;
                  })
                  .join("")}
              </div>
            </div>
          </div>
        </div>
      </div>`;

    const viewport = this.container.querySelector<HTMLElement>("#ic-viewport")!;
    if (!prevViewport) {
      this.focusHead();
    } else {
      viewport.scrollLeft = prevScrollLeft;
      viewport.scrollTop = prevScrollTop;
    }

    this.bindInteractions(viewport, layout);
  }

  private bindInteractions(viewport: HTMLElement, layout: ReturnType<typeof layoutCanvasGraph>): void {
    const data = this.data!;
    const zoomLayer = this.container.querySelector<HTMLElement>("#ic-zoom-layer")!;
    const ghostTether = this.container.querySelector<SVGPathElement>("#ic-ghost-tether")!;

    // Toolbar controls
    this.container.querySelector("#ic-pair-mode-btn")?.addEventListener("click", () => {
      triggerForceFeedback("press");
      this.pairMode = !this.pairMode;
      if (!this.pairMode) {
        this.pairSource = null;
      }
      this.render();
    });

    this.container.querySelector("#ic-pair-cancel")?.addEventListener("click", () => {
      this.pairMode = false;
      this.pairSource = null;
      this.render();
    });

    this.container.querySelector("#ic-undo-btn")?.addEventListener("click", () => {
      if (!data.undoTop) return;
      void this.callbacks.onExecuteAction({ action: "undo_canvas_action" });
    });

    this.container.querySelector("#ic-focus-head")?.addEventListener("click", () => {
      triggerForceFeedback("press");
      this.focusHead();
    });

    this.container.querySelector("#ic-zoom-out")?.addEventListener("click", () => {
      this.zoom = Math.max(0.6, +(this.zoom - 0.15).toFixed(2));
      this.render();
    });
    this.container.querySelector("#ic-zoom-in")?.addEventListener("click", () => {
      this.zoom = Math.min(1.45, +(this.zoom + 0.15).toFixed(2));
      this.render();
    });

    this.container.querySelector("#ic-conflict-abort")?.addEventListener("click", () => {
      void this.callbacks.onExecuteAction({ action: "abort_in_progress" });
    });
    this.container.querySelector("#ic-conflict-continue")?.addEventListener("click", () => {
      void this.callbacks.onExecuteAction({ action: "continue_in_progress" });
    });
    this.container.querySelector("#ic-conflict-ai")?.addEventListener("click", () => {
      this.callbacks.onAskAiConflict(data.inProgress);
    });

    const byOid = new Map(data.commits.map((c) => [c.oid, c]));
    const branchShaMap = new Map(data.localBranches.map((b) => [b.name, b.sha]));

    const openCommitToBranchPreview = (originSha: string, destBranch: string, fallbackDestSha?: string) => {
      const destSha = branchShaMap.get(destBranch) || fallbackDestSha || "";
      if (isCommitReachableFrom(originSha, destSha, byOid)) {
        this.callbacks.onShowToast(`分支「${destBranch}」已经包含提交 ${shortSha(originSha)}，无需重复合并或摘取`);
        return;
      }
      const originTipBranch = data.localBranches.find(
        (b) => b.sha === originSha && b.name !== destBranch
      );
      if (originTipBranch) {
        const pair = this.resolveBranchPairOptions(
          originTipBranch.name,
          originSha,
          originTipBranch.name === data.currentBranch && !data.detachedHead,
          destBranch,
          destSha,
          byOid
        );
        if (pair) {
          this.openActionPreviewModal({
            ...pair,
            options: [
              ...pair.options,
              { op: "cherry_pick", label: `仅摘取此提交 (${shortSha(originSha)})`, badge: "Cherry-pick" }
            ],
            sourceOriginBranch: originTipBranch.name,
            sourceSha: originSha
          });
          return;
        }
      }
      const originBranch = data.localBranches.find(
        (b) => b.name !== destBranch && isCommitReachableFrom(originSha, b.sha, byOid)
      )?.name;
      this.openActionPreviewModal({
        title: `摘取提交 ${shortSha(originSha)} → ${destBranch}`,
        options: [{ op: "cherry_pick", label: `Cherry-pick 到 ${destBranch}`, badge: "Cherry-pick" }],
        sourceBranch: shortSha(originSha),
        sourceOriginBranch: originBranch,
        targetBranch: destBranch,
        sourceSha: originSha,
        targetSha: destSha,
        allowDirectionSwap: false
      });
    };

    const openTwoCommitQuickModal = (firstSha: string, secondSha: string) => {
      const firstIsAncestor = isCommitReachableFrom(firstSha, secondSha, byOid);
      const secondIsAncestor = isCommitReachableFrom(secondSha, firstSha, byOid);
      const baseSha = secondIsAncestor && !firstIsAncestor ? secondSha : firstSha;
      const headSha = secondIsAncestor && !firstIsAncestor ? firstSha : secondSha;
      const firstShort = shortSha(firstSha);
      const secondShort = shortSha(secondSha);
      const secondTipBranch = data.localBranches.find((b) => b.sha === secondSha);
      const canCherryPick = Boolean(secondTipBranch && !isCommitReachableFrom(firstSha, secondSha, byOid));
      const firstTipBranch = data.localBranches.find((b) => b.sha === firstSha);
      const canMoveFirstBranch = Boolean(firstTipBranch && firstSha !== secondSha);

      this.callbacks.onOpenModal(
        `<div class="wb-modal-header">
           <span>双提交操作：${escapeHtml(firstShort)} ⇄ ${escapeHtml(secondShort)}</span>
           <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="pc-close">✕</button>
         </div>
         <div class="wb-modal-body">
           <div class="ic-pv-explain">已配对两个提交 <code>${escapeHtml(firstShort)}</code> 与 <code>${escapeHtml(secondShort)}</code>，请选择要执行的操作：</div>
           <div class="ic-pair-commit-actions">
             <button type="button" class="wb-btn spring-btn" id="pc-diff">🔍 对比这两个提交的代码差异 (Rich Diff: ${escapeHtml(shortSha(baseSha))} → ${escapeHtml(shortSha(headSha))})</button>
             ${
               canCherryPick
                 ? `<button type="button" class="wb-btn wb-btn-secondary spring-btn" id="pc-pick">⇢ 摘取/合并 ${escapeHtml(firstShort)} 到分支 ${escapeHtml(secondTipBranch!.name)}</button>`
                 : ""
             }
             ${
               canMoveFirstBranch
                 ? `<button type="button" class="wb-btn wb-btn-secondary spring-btn" id="pc-move">⇄ 移动分支 ${escapeHtml(firstTipBranch!.name)} 指针到 ${escapeHtml(secondShort)}</button>`
                 : ""
             }
             <button type="button" class="wb-btn wb-btn-secondary spring-btn" id="pc-checkout">⚡ 检出目标提交 ${escapeHtml(secondShort)}</button>
             <button type="button" class="wb-btn wb-btn-secondary spring-btn" id="pc-branch">＋ 基于目标提交 ${escapeHtml(secondShort)} 新建分支</button>
           </div>
         </div>
         <div class="wb-modal-footer">
           <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="pc-cancel">取消</button>
         </div>`,
        (modalEl, close) => {
          modalEl.querySelector("#pc-close")?.addEventListener("click", close);
          modalEl.querySelector("#pc-cancel")?.addEventListener("click", close);
          modalEl.querySelector("#pc-diff")?.addEventListener("click", () => {
            close();
            if (this.callbacks.onCompareCommits) {
              this.callbacks.onCompareCommits(baseSha, headSha);
            } else {
              this.callbacks.onShowToast("当前视图未启用提交对比回调");
            }
          });
          modalEl.querySelector("#pc-pick")?.addEventListener("click", () => {
            close();
            if (secondTipBranch) {
              openCommitToBranchPreview(firstSha, secondTipBranch.name, secondSha);
            }
          });
          modalEl.querySelector("#pc-move")?.addEventListener("click", () => {
            close();
            if (firstTipBranch) {
              this.openActionPreviewModal({
                title: `移动分支 ${firstTipBranch.name} → ${secondShort}`,
                options: [
                  { op: "move_branch", label: `把 ${firstTipBranch.name} 指针移动到 ${secondShort}`, badge: "移动便利贴" }
                ],
                sourceBranch: firstTipBranch.name,
                targetBranch: secondShort,
                sourceSha: firstSha,
                targetSha: secondSha,
                allowDirectionSwap: false
              });
            }
          });
          modalEl.querySelector("#pc-checkout")?.addEventListener("click", () => {
            close();
            this.openActionPreviewModal({
              title: `检出提交 ${secondShort}`,
              options: [{ op: "checkout", label: `检出历史提交 ${secondShort}`, badge: "Detached HEAD" }],
              sourceBranch: data.detachedHead ? shortSha(data.headSha) : data.currentBranch,
              targetSha: secondSha
            });
          });
          modalEl.querySelector("#pc-branch")?.addEventListener("click", () => {
            close();
            this.callbacks.onOpenNewBranchModal(secondSha);
          });
        }
      );
    };

    const handlePairPick = (picked: {
      kind: "branch" | "commit";
      sha: string;
      branchName?: string;
      isCurrent?: boolean;
    }) => {
      triggerForceFeedback("press");
      if (!this.pairSource) {
        this.pairSource = picked;
        this.render();
        return;
      }
      if (
        picked.kind === this.pairSource.kind &&
        picked.sha === this.pairSource.sha &&
        picked.branchName === this.pairSource.branchName
      ) {
        this.pairSource = null;
        this.render();
        return;
      }

      const first = this.pairSource;
      this.pairSource = null;
      this.pairMode = false;
      this.render();

      if (first.kind === "branch" && picked.kind === "branch" && first.branchName && picked.branchName) {
        const resolved = this.resolveBranchPairOptions(
          first.branchName,
          first.sha,
          Boolean(first.isCurrent),
          picked.branchName,
          picked.sha,
          byOid
        );
        if (resolved) {
          this.openActionPreviewModal({ ...resolved, sourceSha: first.sha });
        }
        return;
      }

      if (first.kind === "branch" && picked.kind === "commit" && first.branchName) {
        const matchingBranch =
          data.localBranches.find((b) => b.sha === picked.sha && b.name === data.currentBranch && b.name !== first.branchName) ||
          data.localBranches.find((b) => b.sha === picked.sha && b.name !== first.branchName);
        if (matchingBranch) {
          const resolved = this.resolveBranchPairOptions(
            first.branchName,
            first.sha,
            Boolean(first.isCurrent),
            matchingBranch.name,
            picked.sha,
            byOid
          );
          if (resolved) {
            this.openActionPreviewModal({ ...resolved, sourceSha: first.sha });
          }
        } else if (picked.sha !== first.sha) {
          this.openActionPreviewModal({
            title: `移动分支 ${first.branchName} → ${shortSha(picked.sha)}`,
            options: [
              { op: "move_branch", label: `把 ${first.branchName} 指针移动到 ${shortSha(picked.sha)}`, badge: "移动便利贴" }
            ],
            sourceBranch: first.branchName,
            targetBranch: shortSha(picked.sha),
            sourceSha: first.sha,
            targetSha: picked.sha,
            allowDirectionSwap: false
          });
        }
        return;
      }

      if (first.kind === "commit" && picked.kind === "branch" && picked.branchName) {
        openCommitToBranchPreview(first.sha, picked.branchName, picked.sha);
        return;
      }

      if (first.kind === "commit" && picked.kind === "commit") {
        const tipBranch =
          data.localBranches.find((b) => b.sha === picked.sha && b.name === data.currentBranch) ||
          data.localBranches.find((b) => b.sha === picked.sha);
        if (tipBranch && !isCommitReachableFrom(first.sha, picked.sha, byOid)) {
          openCommitToBranchPreview(first.sha, tipBranch.name, picked.sha);
          return;
        }
        openTwoCommitQuickModal(first.sha, picked.sha);
      }
    };

    // Prevent native HTML5 drag-and-drop on the canvas viewport
    const onDragStart = (e: DragEvent) => e.preventDefault();
    viewport.addEventListener("dragstart", onDragStart);

    // Pan empty viewport background on drag
    let panning = false;
    let panStartX = 0;
    let panStartY = 0;
    let panScrollLeft = 0;
    let panScrollTop = 0;

    viewport.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-drag-kind], .ic-circle, button")) return;
      panning = true;
      panStartX = e.clientX;
      panStartY = e.clientY;
      panScrollLeft = viewport.scrollLeft;
      panScrollTop = viewport.scrollTop;
      viewport.classList.add("is-panning");
    });

    // Drag & Drop state for stickies, HEAD, fork-handle, commit circles, and commit-handle
    type DragKind = "branch" | "head" | "fork" | "commit";
    interface DragSession {
      kind: DragKind;
      el: HTMLElement;
      pointerId: number;
      originSha: string;
      branchName?: string;
      isCurrent?: boolean;
      startX: number;
      startY: number;
      moved: boolean;
      startCanvasX: number;
      startCanvasY: number;
      hoverTargetOid?: string;
      hoverTargetBranch?: string;
    }

    let drag: DragSession | null = null;
    let lastClientX = 0;
    let lastClientY = 0;
    let smoothDx = 0;
    let smoothDy = 0;
    let autoScrollRaf: number | null = null;

    const toCanvasCoords = (clientX: number, clientY: number) => {
      const rect = zoomLayer.getBoundingClientRect();
      return {
        x: (clientX - rect.left) / this.zoom,
        y: (clientY - rect.top) / this.zoom
      };
    };

    const clearDropHighlights = () => {
      this.container.querySelectorAll(".drop-target").forEach((el) => el.classList.remove("drop-target"));
    };

    const clearAutoScrollClasses = () => {
      viewport.classList.remove("autoscroll-left", "autoscroll-right", "autoscroll-top", "autoscroll-bottom");
    };

    const stopAutoScroll = () => {
      if (autoScrollRaf !== null) {
        cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
      }
      clearAutoScrollClasses();
    };

    const releaseDragCapture = (session: DragSession) => {
      try {
        session.el.releasePointerCapture(session.pointerId);
      } catch {
        // Ignore if capture was already released or unsupported
      }
    };

    const updateDragTargetAndTether = (clientX: number, clientY: number) => {
      if (!drag || !drag.moved) return;
      const vpRect = viewport.getBoundingClientRect();
      const clampedX = Math.min(vpRect.right - 2, Math.max(vpRect.left + 2, clientX));
      const clampedY = Math.min(vpRect.bottom - 2, Math.max(vpRect.top + 2, clientY));
      const cursorPt = toCanvasCoords(clampedX, clampedY);
      clearDropHighlights();
      drag.hoverTargetOid = undefined;
      drag.hoverTargetBranch = undefined;

      // Hit-test sticky targets first (branch-on-branch drop), then commit circles
      const elUnder = document.elementFromPoint(clampedX, clampedY) as HTMLElement | null;
      const targetSticky = elUnder?.closest<HTMLElement>(".ic-sticky[data-branch-name]");
      if (targetSticky && targetSticky !== drag.el && targetSticky.dataset.branchName !== drag.branchName) {
        const tBranch = targetSticky.dataset.branchName || "";
        const tOid = targetSticky.dataset.originSha || "";
        const invalidCommitPick =
          drag.kind === "commit" && isCommitReachableFrom(drag.originSha, tOid, byOid);
        const invalidSameCommitNonCurrent =
          drag.kind === "branch" &&
          drag.originSha === tOid &&
          !drag.isCurrent &&
          tBranch !== data.currentBranch;
        if (!invalidCommitPick && !invalidSameCommitNonCurrent) {
          targetSticky.classList.add("drop-target");
        }
        drag.hoverTargetBranch = tBranch;
        drag.hoverTargetOid = tOid;
      } else {
        // Magnetic snap to closest commit node within 38px
        let bestNode: PositionedNode | null = null;
        let bestDist = 38;
        for (const node of layout.nodes) {
          if (node.isWorktree) continue;
          const d = Math.hypot(cursorPt.x - node.x, cursorPt.y - node.y);
          if (d < bestDist) {
            bestDist = d;
            bestNode = node;
          }
        }
        if (bestNode && (drag.kind === "fork" || bestNode.commit.oid !== drag.originSha)) {
          const tipBranch = data.localBranches.find((b) => b.sha === bestNode!.commit.oid);
          const validCommitTarget =
            drag.kind !== "commit" ||
            (Boolean(tipBranch) && !isCommitReachableFrom(drag.originSha, bestNode.commit.oid, byOid));
          if (validCommitTarget) {
            const anchor = this.container.querySelector<HTMLElement>(
              `.ic-node-anchor[data-node-oid="${CSS.escape(bestNode.commit.oid)}"]`
            );
            anchor?.classList.add("drop-target");
          }
          drag.hoverTargetOid = bestNode.commit.oid;
        }
      }

      const endX =
        drag.hoverTargetOid && layout.nodeMap.has(drag.hoverTargetOid)
          ? layout.nodeMap.get(drag.hoverTargetOid)!.x
          : cursorPt.x;
      const endY =
        drag.hoverTargetOid && layout.nodeMap.has(drag.hoverTargetOid)
          ? layout.nodeMap.get(drag.hoverTargetOid)!.y
          : cursorPt.y;

      ghostTether.setAttribute("d", cubicPath(drag.startCanvasX, drag.startCanvasY, endX, endY));
      ghostTether.removeAttribute("hidden");
    };

    const autoScrollStep = () => {
      if (!drag || !drag.moved || !viewport.isConnected) {
        stopAutoScroll();
        return;
      }

      const rect = viewport.getBoundingClientRect();
      const edgeX = Math.min(96, Math.max(56, Math.round(viewport.clientWidth * 0.18)));
      const edgeY = Math.min(72, Math.max(44, Math.round(viewport.clientHeight * 0.16)));

      let vx = 0;
      let vy = 0;

      const distRight = rect.right - lastClientX;
      const distLeft = lastClientX - rect.left;
      const distBottom = rect.bottom - lastClientY;
      const distTop = lastClientY - rect.top;

      if (
        distRight <= edgeX &&
        (smoothDx > -4 || distRight <= 36) &&
        viewport.scrollLeft + viewport.clientWidth < viewport.scrollWidth - 1
      ) {
        const intensity = Math.min(1.35, Math.max(0, (edgeX - Math.max(-24, distRight)) / edgeX));
        vx = Math.round(5 + intensity * intensity * 18);
      } else if (distLeft <= edgeX && (smoothDx < 4 || distLeft <= 36) && viewport.scrollLeft > 1) {
        const intensity = Math.min(1.35, Math.max(0, (edgeX - Math.max(-24, distLeft)) / edgeX));
        vx = -Math.round(5 + intensity * intensity * 18);
      }

      if (
        distBottom <= edgeY &&
        (smoothDy > -4 || distBottom <= 28) &&
        viewport.scrollTop + viewport.clientHeight < viewport.scrollHeight - 1
      ) {
        const intensity = Math.min(1.35, Math.max(0, (edgeY - Math.max(-24, distBottom)) / edgeY));
        vy = Math.round(5 + intensity * intensity * 18);
      } else if (distTop <= edgeY && (smoothDy < 4 || distTop <= 28) && viewport.scrollTop > 1) {
        const intensity = Math.min(1.35, Math.max(0, (edgeY - Math.max(-24, distTop)) / edgeY));
        vy = -Math.round(5 + intensity * intensity * 18);
      }

      viewport.classList.toggle("autoscroll-right", vx > 0);
      viewport.classList.toggle("autoscroll-left", vx < 0);
      viewport.classList.toggle("autoscroll-bottom", vy > 0);
      viewport.classList.toggle("autoscroll-top", vy < 0);

      if (vx !== 0 || vy !== 0) {
        const prevLeft = viewport.scrollLeft;
        const prevTop = viewport.scrollTop;
        viewport.scrollLeft += vx;
        viewport.scrollTop += vy;
        if (Math.abs(viewport.scrollLeft - prevLeft) > 0.1 || Math.abs(viewport.scrollTop - prevTop) > 0.1) {
          updateDragTargetAndTether(lastClientX, lastClientY);
        }
      }

      smoothDx *= 0.85;
      smoothDy *= 0.85;
      autoScrollRaf = requestAnimationFrame(autoScrollStep);
    };

    const ensureAutoScrollLoop = () => {
      if (autoScrollRaf === null) {
        autoScrollRaf = requestAnimationFrame(autoScrollStep);
      }
    };

    this.container.querySelectorAll<HTMLElement>("[data-drag-kind]").forEach((el) => {
      el.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if pointer capture is unsupported
        }

        const kind = el.dataset.dragKind as DragKind;
        const originSha = el.dataset.originSha || "";
        const originNode = layout.nodeMap.get(originSha);
        const pt = originNode ? { x: originNode.x, y: originNode.y } : toCanvasCoords(e.clientX, e.clientY);

        lastClientX = e.clientX;
        lastClientY = e.clientY;
        smoothDx = 0;
        smoothDy = 0;

        drag = {
          kind,
          el,
          pointerId: e.pointerId,
          originSha,
          branchName: el.dataset.branchName,
          isCurrent: el.dataset.isCurrent === "true",
          startX: e.clientX,
          startY: e.clientY,
          moved: false,
          startCanvasX: pt.x,
          startCanvasY: pt.y
        };
      });
    });

    const onPointerMove = (e: PointerEvent) => {
      if (panning) {
        viewport.scrollLeft = panScrollLeft - (e.clientX - panStartX);
        viewport.scrollTop = panScrollTop - (e.clientY - panStartY);
        return;
      }
      if (!drag) return;
      const dx = e.clientX - lastClientX;
      const dy = e.clientY - lastClientY;
      smoothDx = smoothDx * 0.6 + dx * 0.4;
      smoothDy = smoothDy * 0.6 + dy * 0.4;
      lastClientX = e.clientX;
      lastClientY = e.clientY;

      const dist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
      if (!drag.moved && dist < 7) return;
      if (!drag.moved) {
        drag.moved = true;
        drag.el.classList.add("is-dragging");
        triggerForceFeedback("press");
      }

      updateDragTargetAndTether(e.clientX, e.clientY);
      ensureAutoScrollLoop();
    };

    const cleanupDragSession = (): DragSession | null => {
      if (panning) {
        panning = false;
        viewport.classList.remove("is-panning");
      }
      stopAutoScroll();
      if (!drag) return null;
      const session = drag;
      drag = null;
      releaseDragCapture(session);
      session.el.classList.remove("is-dragging");
      clearDropHighlights();
      ghostTether.setAttribute("hidden", "");
      return session;
    };

    const onPointerCancel = (e: Event) => {
      const pe = e as PointerEvent;
      if (drag && typeof pe.pointerId === "number" && pe.pointerId !== drag.pointerId) return;
      cleanupDragSession();
    };

    const onPointerUp = (e: PointerEvent) => {
      const session = cleanupDragSession();
      if (!session) return;

      if (!session.moved) {
        if (session.kind === "commit" && session.el.classList.contains("ic-circle")) {
          const oid = session.el.dataset.circleOid || session.originSha;
          if (!oid || oid === "__WORKTREE__") return;
          this.selectedOid = oid;
          const node = layout.nodeMap.get(oid);
          if (node) this.callbacks.onSelectCommit(node.commit);
          this.container.querySelectorAll<HTMLElement>(".ic-node-anchor").forEach((el) => {
            el.classList.toggle("is-selected", el.dataset.nodeOid === oid);
          });
          if (this.pairMode || e.shiftKey || Boolean(this.pairSource)) {
            handlePairPick({ kind: "commit", sha: oid });
          }
        } else if (session.kind === "branch" && session.branchName) {
          if (this.pairMode || e.shiftKey || Boolean(this.pairSource)) {
            handlePairPick({
              kind: "branch",
              sha: session.originSha,
              branchName: session.branchName,
              isCurrent: session.isCurrent
            });
          } else {
            this.callbacks.onShowBranchMenu(session.branchName, e.clientX, e.clientY);
          }
        } else if (session.kind === "fork") {
          this.callbacks.onOpenNewBranchModal(session.originSha);
        }
        return;
      }

      triggerForceFeedback("release");

      if (session.kind === "fork") {
        // Dragging "+" out creates a branch starting at originSha
        this.callbacks.onOpenNewBranchModal(session.originSha);
        return;
      }

      if (session.kind === "head") {
        if (session.hoverTargetBranch) {
          this.openActionPreviewModal({
            title: `切换 HEAD 到分支 ${session.hoverTargetBranch}`,
            options: [{ op: "checkout", label: `检出分支 ${session.hoverTargetBranch}`, badge: "Checkout" }],
            sourceBranch: data.detachedHead ? shortSha(data.headSha) : data.currentBranch,
            targetBranch: session.hoverTargetBranch,
            targetSha: session.hoverTargetOid || ""
          });
        } else if (session.hoverTargetOid) {
          this.openActionPreviewModal({
            title: `检出提交 ${shortSha(session.hoverTargetOid)}`,
            options: [{ op: "checkout", label: `检出历史提交 ${shortSha(session.hoverTargetOid)}`, badge: "Detached HEAD" }],
            sourceBranch: data.detachedHead ? shortSha(data.headSha) : data.currentBranch,
            targetSha: session.hoverTargetOid
          });
        }
        return;
      }

      if (session.kind === "commit") {
        if (!session.hoverTargetOid && !session.hoverTargetBranch) return;
        const tipBr =
          !session.hoverTargetBranch && session.hoverTargetOid
            ? data.localBranches.find((b) => b.sha === session.hoverTargetOid && b.name === data.currentBranch) ||
              data.localBranches.find((b) => b.sha === session.hoverTargetOid)
            : undefined;
        const destBranch = session.hoverTargetBranch || tipBr?.name;
        if (!destBranch) {
          this.callbacks.onShowToast("请将「⇢」拖到目标分支的便利贴或末端节点上");
          return;
        }
        openCommitToBranchPreview(session.originSha, destBranch, session.hoverTargetOid);
        return;
      }

      if (session.kind === "branch" && session.branchName) {
        const srcBranch = session.branchName;
        const srcSha = session.originSha;

        if (session.hoverTargetBranch) {
          const dstBranch = session.hoverTargetBranch;
          const dstSha = session.hoverTargetOid || branchShaMap.get(dstBranch) || "";
          const resolved = this.resolveBranchPairOptions(
            srcBranch,
            srcSha,
            Boolean(session.isCurrent),
            dstBranch,
            dstSha,
            byOid
          );
          if (resolved) {
            this.openActionPreviewModal({ ...resolved, sourceSha: srcSha });
          }
        } else if (session.hoverTargetOid) {
          const dstSha = session.hoverTargetOid;
          if (dstSha === srcSha) return;
          const matchingBranch =
            data.localBranches.find((b) => b.sha === dstSha && b.name === data.currentBranch && b.name !== srcBranch) ||
            data.localBranches.find((b) => b.sha === dstSha && b.name !== srcBranch);
          if (matchingBranch) {
            const resolved = this.resolveBranchPairOptions(
              srcBranch,
              srcSha,
              Boolean(session.isCurrent),
              matchingBranch.name,
              dstSha,
              byOid
            );
            if (resolved) {
              this.openActionPreviewModal({ ...resolved, sourceSha: srcSha });
            }
          } else {
            this.openActionPreviewModal({
              title: `移动分支 ${srcBranch} → ${shortSha(dstSha)}`,
              options: [
                { op: "move_branch", label: `把 ${srcBranch} 指针移动到 ${shortSha(dstSha)}`, badge: "移动便利贴" }
              ],
              sourceBranch: srcBranch,
              targetBranch: shortSha(dstSha),
              sourceSha: srcSha,
              targetSha: dstSha,
              allowDirectionSwap: false
            });
          }
        }
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && (this.pairMode || this.pairSource)) {
        this.pairMode = false;
        this.pairSource = null;
        this.render();
      }
    };

    viewport.addEventListener("lostpointercapture", onPointerCancel);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp, { once: false });
    window.addEventListener("pointercancel", onPointerCancel, { once: false });
    window.addEventListener("lostpointercapture", onPointerCancel, { once: false });
    window.addEventListener("keydown", onKeyDown);

    // Clean up window listeners when canvas is re-rendered
    const observer = new MutationObserver(() => {
      if (!viewport.isConnected) {
        cleanupDragSession();
        viewport.removeEventListener("dragstart", onDragStart);
        viewport.removeEventListener("lostpointercapture", onPointerCancel);
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerCancel);
        window.removeEventListener("lostpointercapture", onPointerCancel);
        window.removeEventListener("keydown", onKeyDown);
        observer.disconnect();
      }
    });
    observer.observe(this.container, { childList: true });
  }

  private openActionPreviewModal(config: {
    title: string;
    options: PreviewOption[];
    sourceBranch: string;
    sourceOriginBranch?: string;
    targetBranch?: string;
    sourceSha?: string;
    targetSha: string;
    allowDirectionSwap?: boolean;
  }): void {
    const data = this.data!;
    let activeOp: PreviewOperation = config.options[0]!.op;
    let useNoFf = true;
    let mergeIntoTarget = true; // true: source -> target; false: target -> source

    const isDirty = (data.workingTree?.total || 0) > 0;
    const isDark = document.body.classList.contains("dark");
    const cBlue = isDark ? "#3b82f6" : "#2563eb";
    const cOrange = isDark ? "#fb923c" : "#ea580c";
    const cGreen = isDark ? "#22c55e" : "#16a34a";

    const buildPreviewSvgAndCopy = () => {
      const src = mergeIntoTarget ? config.sourceBranch : (config.targetBranch || config.sourceBranch);
      const dst = mergeIntoTarget ? (config.targetBranch || shortSha(config.targetSha)) : config.sourceBranch;

      if (activeOp === "merge") {
        const cmd = `git checkout ${dst} && git merge ${useNoFf ? "--no-ff " : ""}${src}`;
        const explain = useNoFf
          ? `把「${src}」的改动合并进「${dst}」，并在图上生成一个新的汇合提交圆点（保留两条分叉历史）。`
          : `把「${src}」合并进「${dst}」（若可快进则直接把「${dst}」指针往前拉齐）。`;
        const svg = `
          <svg class="ic-preview-svg" viewBox="0 0 420 172">
            <path d="M 54 44 L 204 44" stroke="${cBlue}" stroke-width="3" fill="none" />
            <path d="M 54 44 C 108 44, 108 112, 174 112" stroke="${cOrange}" stroke-width="3" fill="none" />
            <path class="ic-anim-flow" d="M 204 44 L 336 44" stroke="${cGreen}" stroke-width="3" stroke-dasharray="6 5" fill="none" />
            <path class="ic-anim-flow" d="M 174 112 C 242 112, 268 44, 336 44" stroke="${cGreen}" stroke-width="3" stroke-dasharray="6 5" fill="none" />

            <circle cx="54" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
            <circle cx="204" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
            <circle cx="174" cy="112" r="10" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="3" />
            <circle class="ic-anim-pulse" cx="336" cy="44" r="12" fill="${cGreen}" stroke="#fff" stroke-width="2" />

            <text x="54" y="74" text-anchor="middle" class="ic-pv-txt">共同祖先</text>
            ${previewBranchPillSvg(204, 78, dst, cBlue)}
            ${previewBranchPillSvg(174, 146, src, cOrange)}
            ${previewBranchPillSvg(336, 78, `合并到 ${dst}`, cGreen, true)}
          </svg>`;
        return { cmd, explain, svg, needsClean: true };
      }

      if (activeOp === "rebase") {
        const cmd = `git checkout ${src} && git rebase ${dst}`;
        const explain = `把「${src}」独有的提交按顺序“搬家”接到「${dst}」最新提交后面，形成一条干净直线（会改写 ${src} 的提交编号）。`;
        const svg = `
          <svg class="ic-preview-svg" viewBox="0 0 420 172">
            <path d="M 54 44 L 200 44" stroke="${cBlue}" stroke-width="3" fill="none" />
            <path d="M 54 44 C 102 44, 102 112, 168 112" stroke="${cOrange}" stroke-width="2.5" stroke-dasharray="4 4" opacity="0.45" fill="none" />
            <path class="ic-anim-flow" d="M 200 44 L 336 44" stroke="${cOrange}" stroke-width="3" stroke-dasharray="6 5" fill="none" />
            <path class="ic-anim-flow" d="M 168 102 C 218 70, 268 70, 328 54" stroke="${cGreen}" stroke-width="2" stroke-dasharray="4 4" fill="none" />

            <circle cx="54" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
            <circle cx="200" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
            <circle cx="168" cy="112" r="10" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="2.5" stroke-dasharray="3 3" opacity="0.5" />
            <circle class="ic-anim-pulse" cx="336" cy="44" r="11" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="3.5" />

            <text x="54" y="74" text-anchor="middle" class="ic-pv-txt">共同祖先</text>
            ${previewBranchPillSvg(200, 78, dst, cBlue)}
            ${previewBranchPillSvg(168, 146, `${src} (原位)`, cOrange)}
            ${previewBranchPillSvg(336, 78, `${src} (新位)`, cGreen, true)}
          </svg>`;
        return { cmd, explain, svg, needsClean: true };
      }

      if (activeOp === "cherry_pick") {
        const commitLabel = config.sourceSha ? shortSha(config.sourceSha) : config.sourceBranch;
        const targetB = config.targetBranch || data.currentBranch;
        const srcTag = config.sourceOriginBranch ? `${config.sourceOriginBranch} · ${commitLabel}` : commitLabel;
        const cmd = `git checkout ${targetB} && git cherry-pick ${commitLabel}`;
        const explain = `单独把提交「${commitLabel}」的修改内容复制一份，应用到「${targetB}」末端，原分支提交保持不变。`;
        const svg = `
          <svg class="ic-preview-svg" viewBox="0 0 420 172">
            <path d="M 54 44 L 196 44" stroke="${cBlue}" stroke-width="3" fill="none" />
            <path d="M 54 44 C 102 44, 102 112, 170 112" stroke="${cOrange}" stroke-width="3" fill="none" />
            <path class="ic-anim-flow" d="M 196 44 L 336 44" stroke="${cGreen}" stroke-width="3" stroke-dasharray="6 5" fill="none" />
            <path class="ic-anim-flow" d="M 170 112 C 245 112, 268 62, 326 50" stroke="${cGreen}" stroke-width="2" stroke-dasharray="4 4" fill="none" />

            <circle cx="54" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
            <circle cx="196" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
            <circle cx="170" cy="112" r="10" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="3" />
            <circle class="ic-anim-pulse" cx="336" cy="44" r="11" fill="var(--wb-bg)" stroke="${cGreen}" stroke-width="3.5" />

            <text x="54" y="74" text-anchor="middle" class="ic-pv-txt">共同祖先</text>
            ${previewBranchPillSvg(196, 78, targetB, cBlue)}
            ${previewBranchPillSvg(170, 146, srcTag, cOrange)}
            ${previewBranchPillSvg(336, 78, `新复制到 ${targetB}`, cGreen, true)}
          </svg>`;
        return { cmd, explain, svg, needsClean: true };
      }

      if (activeOp === "checkout") {
        const targetRef = config.targetBranch || shortSha(config.targetSha);
        const cmd = `git checkout ${targetRef}`;
        const explain = config.targetBranch
          ? `把当前工作指针「HEAD」切换到分支「${config.targetBranch}」（工作区代码会切换成该分支版本）。`
          : `把「HEAD」直接检出到历史提交「${shortSha(config.targetSha)}」（只读查看游离状态，之后可随时切回主分支）。`;
        const svg = `
          <svg class="ic-preview-svg" viewBox="0 0 420 144">
            <path d="M 86 62 L 330 62" stroke="${cBlue}" stroke-width="3" fill="none" />
            <path class="ic-anim-flow" d="M 120 34 C 185 12, 235 12, 300 34" stroke="${cGreen}" stroke-width="2.5" stroke-dasharray="5 4" fill="none" />
            <circle cx="120" cy="62" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" opacity="0.55" />
            <circle class="ic-anim-pulse" cx="300" cy="62" r="12" fill="var(--wb-bg)" stroke="${cGreen}" stroke-width="3.5" />
            ${previewBranchPillSvg(120, 98, config.sourceBranch, cBlue)}
            ${previewBranchPillSvg(300, 98, `HEAD → ${targetRef}`, cGreen, true)}
          </svg>`;
        return { cmd, explain, svg, needsClean: false };
      }

      // move_branch
      const targetDisplay = config.targetBranch || shortSha(config.targetSha);
      const isCurMoved = config.sourceBranch === data.currentBranch && !data.detachedHead;
      const cmd = isCurMoved
        ? `git reset --hard ${shortSha(config.targetSha)}`
        : `git branch -f ${config.sourceBranch} ${shortSha(config.targetSha)}`;
      const explain = isCurMoved
        ? `把当前所在分支「${config.sourceBranch}」的便利贴和代码直接移动到提交「${targetDisplay}」（支持随时点击上方「↺ 撤销」复原）。`
        : `把「${config.sourceBranch}」分支便利贴挪到提交「${targetDisplay}」上，不会影响你当前所在的分支和工作区代码。`;
      const svg = `
        <svg class="ic-preview-svg" viewBox="0 0 420 144">
          <path d="M 86 62 L 330 62" stroke="${cBlue}" stroke-width="3" fill="none" />
          <path class="ic-anim-flow" d="M 120 34 C 185 12, 235 12, 300 34" stroke="${cOrange}" stroke-width="2.5" stroke-dasharray="5 4" fill="none" />
          <circle cx="120" cy="62" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
          <circle class="ic-anim-pulse" cx="300" cy="62" r="12" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="3.5" />
          ${previewBranchPillSvg(120, 98, `${config.sourceBranch} (原)`, cBlue)}
          ${previewBranchPillSvg(300, 98, `${config.sourceBranch} → ${targetDisplay}`, cGreen, true)}
        </svg>`;
      return { cmd, explain, svg, needsClean: isCurMoved };
    };

    this.callbacks.onOpenModal(
      `<div class="wb-modal-header">
        <span>${escapeHtml(config.title)}</span>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-pv-close">✕</button>
      </div>
      <div class="wb-modal-body" id="ic-pv-body"></div>
      <div class="wb-modal-footer">
        <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="ic-pv-cancel">取消</button>
        <button type="button" class="wb-btn spring-btn" id="ic-pv-confirm">确认执行</button>
      </div>`,
      (modalEl, close) => {
        const bodyEl = modalEl.querySelector<HTMLElement>("#ic-pv-body")!;
        const confirmBtn = modalEl.querySelector<HTMLButtonElement>("#ic-pv-confirm")!;

        const renderBody = () => {
          const { cmd, explain, svg, needsClean } = buildPreviewSvgAndCopy();
          const showDirectionToggle =
            config.allowDirectionSwap === true &&
            (activeOp === "merge" || activeOp === "rebase") &&
            Boolean(config.targetBranch);
          const blockedByDirty = needsClean && isDirty;

          bodyEl.innerHTML = `
            ${
              config.options.length > 1
                ? `<div class="ic-pv-tabs">
                    ${config.options
                      .map(
                        (opt) => `
                      <button type="button" class="wb-subtab spring-btn ${opt.op === activeOp ? "active" : ""}" data-pv-op="${opt.op}">
                        <span>${escapeHtml(opt.label)}</span>
                      </button>`
                      )
                      .join("")}
                  </div>`
                : ""
            }
            <div class="ic-pv-stage">${svg}</div>
            <p class="ic-pv-explain">${escapeHtml(explain)}</p>
            <div class="ic-pv-cmd-row">
              <code>${escapeHtml(cmd)}</code>
            </div>
            <div class="ic-pv-extra">
              ${
                showDirectionToggle
                  ? `<button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="ic-pv-swap">⇄ 互换方向</button>`
                  : ""
              }
              ${
                activeOp === "merge"
                  ? `<label class="ic-pv-check">
                      <input type="checkbox" id="ic-pv-noff" ${useNoFf ? "checked" : ""} />
                      <span>生成独立汇合节点 (--no-ff，推荐新手更清晰)</span>
                    </label>`
                  : ""
              }
            </div>
            ${
              blockedByDirty
                ? `<div class="ic-pv-warn">
                    <span>⚠ 当前工作区有 ${data.workingTree?.total} 个未提交改动，执行该操作前建议先「暂存」以免冲突。</span>
                    <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="ic-pv-stash">先一键暂存 (Stash)</button>
                  </div>`
                : ""
            }
          `;

          confirmBtn.disabled = blockedByDirty;

          bodyEl.querySelectorAll<HTMLButtonElement>("[data-pv-op]").forEach((btn) => {
            btn.addEventListener("click", () => {
              activeOp = btn.dataset.pvOp as PreviewOperation;
              renderBody();
            });
          });

          bodyEl.querySelector("#ic-pv-swap")?.addEventListener("click", () => {
            mergeIntoTarget = !mergeIntoTarget;
            renderBody();
          });

          bodyEl.querySelector<HTMLInputElement>("#ic-pv-noff")?.addEventListener("change", (ev) => {
            useNoFf = (ev.target as HTMLInputElement).checked;
            renderBody();
          });

          bodyEl.querySelector("#ic-pv-stash")?.addEventListener("click", () => {
            close();
            void this.callbacks.onExecuteAction({ action: "stash_push" });
          });
        };

        renderBody();

        modalEl.querySelector("#ic-pv-close")?.addEventListener("click", close);
        modalEl.querySelector("#ic-pv-cancel")?.addEventListener("click", close);
        confirmBtn.addEventListener("click", () => {
          close();
          const src = mergeIntoTarget ? config.sourceBranch : (config.targetBranch || config.sourceBranch);
          const dst = mergeIntoTarget ? (config.targetBranch || shortSha(config.targetSha)) : config.sourceBranch;

          if (activeOp === "checkout") {
            void this.callbacks.onExecuteAction({
              action: "checkout",
              target: config.targetBranch || config.targetSha
            });
          } else if (activeOp === "move_branch") {
            void this.callbacks.onExecuteAction({
              action: "move_branch",
              target: config.sourceBranch,
              startPoint: config.targetSha
            });
          } else if (activeOp === "merge") {
            void this.callbacks.onExecuteAction({
              action: "merge",
              target: src,
              intoBranch: dst,
              noFf: useNoFf
            });
          } else if (activeOp === "rebase") {
            void this.callbacks.onExecuteAction({
              action: "rebase",
              target: src,
              startPoint: dst
            });
          } else if (activeOp === "cherry_pick") {
            void this.callbacks.onExecuteAction({
              action: "cherry_pick",
              target: config.sourceSha || config.sourceBranch,
              intoBranch: config.targetBranch || data.currentBranch
            });
          }
        });
      }
    );
  }
}
