import type { CanvasData, CanvasRef, layoutCanvasGraph } from "./canvas-layout";
import { escapeHtml, shortSha } from "./render-github";

const LIGHT_PALETTE = ["#2563eb", "#ea580c", "#16a34a", "#9333ea", "#0891b2", "#db2777", "#ca8a04"];
const DARK_PALETTE = ["#3b82f6", "#fb923c", "#22c55e", "#c084fc", "#22d3ee", "#f472b6", "#facc15"];

export function paletteColor(idx: number, isDark: boolean): string {
  const pal = isDark ? DARK_PALETTE : LIGHT_PALETTE;
  return pal[((idx % pal.length) + pal.length) % pal.length]!;
}

export function cubicPath(x1: number, y1: number, x2: number, y2: number): string {
  if (y1 === y2) return `M ${x1} ${y1} L ${x2} ${y2}`;
  const dx = Math.max(36, (x2 - x1) * 0.52);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

export interface CanvasRenderViewState {
  zoom: number;
  isDark: boolean;
  selectedOid: string | null;
  pairMode: boolean;
  pairSource: { kind: "branch" | "commit"; sha: string; branchName?: string } | null;
  canAskAiConflict: boolean;
  filterQuery: string;
}

export function renderCanvasShellHtml(
  data: CanvasData,
  layout: ReturnType<typeof layoutCanvasGraph>,
  view: CanvasRenderViewState
): string {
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

  const outLocalCount = data.localBranches.filter((b) => b.inWindow === false).length;
  const outRemoteCount = data.remoteBranches.filter((r) => r.inWindow === false).length;
  const outCount = outLocalCount + outRemoteCount;

  return `
    <div class="ic-shell">
      <div class="ic-toolbar">
        <div class="ic-legend">
          <span class="ic-time-axis">时间顺序：旧提交 ──────→ 新提交</span>
          <span class="ic-tip">拖「便利贴」靠近边缘可自动滚屏 · 按住 Shift 或点「🔗 双选」可跨屏配对操作</span>
        </div>
        <div class="ic-controls">
          <div class="ic-filter-box">
            <input type="search" id="ic-filter-input" class="wb-input wb-input-sm ic-filter-input" placeholder="筛选提交/作者/分支…" value="${escapeHtml(view.filterQuery)}" aria-label="画布快速筛选" />
            <span class="ic-filter-count" id="ic-filter-count" hidden></span>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-filter-deep" title="在全仓库历史中按作者、文件路径或关键字深度搜索">全库搜</button>
          </div>
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn ${view.pairMode ? "active-util" : ""}" id="ic-pair-mode-btn"
            title="开启双选模式（也可随时按住 Shift 依次点击两个分支或提交）">
            🔗 双选操作
          </button>
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-undo-btn"
            ${data.undoTop ? "" : "disabled"}
            title="${data.undoTop ? escapeHtml(data.undoTop.label) : "暂无可撤销的画布操作"}">
            ↺ 撤销
          </button>
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-focus-head" title="定位到当前 HEAD">⌖ 定位 HEAD</button>
          ${
            outCount > 0
              ? `<button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-out-of-window-btn" title="查看未在当前画布窗口中的分支，点击即可以其尖端开窗定位">窗口外分支 (${outCount})</button>`
              : ""
          }
          ${
            data.windowMeta?.isAnchored
              ? `<button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="ic-reset-window-btn" title="返回默认 HEAD 窗口">回到 HEAD 窗口</button>`
              : ""
          }
          <div class="ic-zoom-group">
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-zoom-out" title="缩小">−</button>
            <span class="ic-zoom-val">${Math.round(view.zoom * 100)}%</span>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-zoom-in" title="放大">＋</button>
          </div>
        </div>
      </div>

      ${
        view.pairMode || view.pairSource
          ? `<div class="ic-pair-banner">
              <span>${
                view.pairSource
                  ? `① 已选起点：<strong>${escapeHtml(
                      view.pairSource.kind === "branch" && view.pairSource.branchName
                        ? `分支 ${view.pairSource.branchName}`
                        : `提交 ${shortSha(view.pairSource.sha)}`
                    )}</strong> → 请点击第 2 个目标「分支」或「提交」弹出操作面板`
                  : "🔗 双选模式：请点击第 1 个「分支便利贴」或「提交圆点」作为起点（按 Esc 退出）"
              }</span>
              <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-pair-cancel">${view.pairSource ? "取消" : "退出"}</button>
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
                ${
                  view.canAskAiConflict
                    ? `<button type="button" class="wb-btn wb-btn-xs spring-btn" id="ic-conflict-ai">让 AI 帮我解冲突</button>`
                    : ""
                }
              </div>
            </div>`
          : ""
      }

      <div class="ic-viewport" id="ic-viewport">
        <div class="ic-stage" id="ic-stage" style="width:${layout.width * view.zoom}px;height:${layout.height * view.zoom}px;">
          <div class="ic-zoom-layer" id="ic-zoom-layer" style="width:${layout.width}px;height:${layout.height}px;transform:scale(${view.zoom});">
            <svg class="ic-svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">
              ${layout.edges
                .map((edge) => {
                  const stroke = paletteColor(edge.colourIdx, view.isDark);
                  const d = cubicPath(edge.from.x, edge.from.y, edge.to.x, edge.to.y);
                  return `<path class="ic-edge ${edge.isDashed ? "dashed" : ""}" d="${d}" stroke="${stroke}" />`;
                })
                .join("")}
              <path id="ic-ghost-tether" class="ic-ghost-tether" d="" hidden />
            </svg>

            <div class="ic-overlay">
              ${layout.nodes
                .map((node) => {
                  const color = paletteColor(node.colourIdx, view.isDark);
                  const isHead = !node.isWorktree && node.commit.oid === data.headSha;
                  const isSelected = !node.isWorktree && node.commit.oid === view.selectedOid;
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
                             <div class="ic-sticky head-sticky ${view.pairSource?.kind === "branch" && view.pairSource.branchName === currentSticky.name ? "ic-pair-source" : ""}" draggable="false" data-drag-kind="branch" data-branch-name="${escapeHtml(currentSticky.name)}" data-origin-sha="${escapeHtml(node.commit.oid)}" data-is-current="true" title="点击或拖拽到其他分支/提交">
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
                               <div class="ic-sticky branch-sticky ${view.pairSource?.kind === "branch" && view.pairSource.branchName === b.name ? "ic-pair-source" : ""}" draggable="false" style="--st-color:${color};"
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
                    view.pairSource?.kind === "commit" &&
                    view.pairSource.sha === node.commit.oid;

                  return `
                    <div class="ic-node-anchor ${node.isWorktree ? "worktree" : ""} ${isHead ? "is-head" : ""} ${isSelected ? "is-selected" : ""} ${isPairCommitSource ? "ic-pair-source" : ""}"
                      data-node-oid="${escapeHtml(node.commit.oid)}"
                      style="left:${node.x}px;top:${node.y}px;--node-color:${color};">
                      ${topStickyHtml}
                      <div class="ic-circle-wrap">
                        ${
                          !node.isWorktree && node.commit.hasHiddenAncestors
                            ? (() => {
                                const expandOid = node.commit.missingParents?.[0] || node.commit.oid;
                                return `<button type="button" class="ic-node-handle expand-ancestors" draggable="false" data-expand-anchor="${escapeHtml(expandOid)}" data-expand-from="${escapeHtml(node.commit.oid)}" title="还有更早的历史提交，点击从 ${escapeHtml(shortSha(expandOid))} 展开">⋯</button>`;
                              })()
                            : ""
                        }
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
                        <code class="ic-sha">${node.isWorktree ? (node.isForkedWorktree && data.currentBranch ? `WORKTREE · ${escapeHtml(data.currentBranch)}` : "WORKTREE") : escapeHtml(shortSha(node.commit.oid))}</code>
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
}

export function renderOutOfWindowBranchesModalHtml(data: CanvasData): string {
  const outLocals = data.localBranches.filter((b) => b.inWindow === false);
  const outRemotes = data.remoteBranches.filter((r) => r.inWindow === false);
  const renderRow = (b: CanvasRef, kindLabel: string) => `
    <div class="ic-oow-row">
      <div class="ic-oow-meta">
        <span class="wb-badge">${escapeHtml(kindLabel)}</span>
        <strong class="ic-oow-name" title="${escapeHtml(b.name)}">${escapeHtml(b.name)}</strong>
        <code class="wb-sha-pill">${escapeHtml(shortSha(b.sha))}</code>
        <span class="wb-badge wb-badge-warn">未在当前视图</span>
      </div>
      <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" data-reanchor-sha="${escapeHtml(b.sha)}" data-reanchor-name="${escapeHtml(b.name)}">定位开窗</button>
    </div>`;

  return `
    <div class="wb-modal-header">
      <span>窗口外分支（${outLocals.length + outRemotes.length}）</span>
      <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="oow-close">✕</button>
    </div>
    <div class="wb-modal-body" style="display:grid;gap:10px;">
      <div style="font-size:12px;color:var(--wb-muted);">
        为保证大仓库画布流畅，以下分支尖端暂未纳入当前视图。点击「定位开窗」可以该分支尖端重新打开历史窗口。
      </div>
      <div class="ic-oow-list">
        ${
          outLocals.length === 0 && outRemotes.length === 0
            ? `<div style="padding:18px;text-align:center;color:var(--wb-muted);">所有分支均已在当前视图中。</div>`
            : [
                ...outLocals.map((b) => renderRow(b, "本地")),
                ...outRemotes.map((r) => renderRow(r, "远程"))
              ].join("")
        }
      </div>
    </div>
    <div class="wb-modal-footer">
      <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="oow-cancel">关闭</button>
    </div>`;
}
