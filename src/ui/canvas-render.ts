import type { CanvasData, CanvasRef, PositionedNode, layoutCanvasGraph } from "./canvas-layout";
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

export interface CanvasScopeFilter {
  since?: string;
  until?: string;
  author?: string;
  filePath?: string;
}

export interface CanvasRenderViewState {
  zoom: number;
  isDark: boolean;
  selectedOid: string | null;
  pairMode: boolean;
  pairSource: { kind: "branch" | "commit"; sha: string; branchName?: string } | null;
  canAskAiConflict: boolean;
  filterQuery: string;
  overviewMode: boolean;
  minimapOpen: boolean;
  scopeFilter: CanvasScopeFilter;
}

export interface CanvasRefIndex {
  localRefsBySha: Map<string, CanvasRef[]>;
  remoteRefsBySha: Map<string, CanvasRef[]>;
}

export function buildCanvasRefIndex(data: CanvasData): CanvasRefIndex {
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
  return { localRefsBySha, remoteRefsBySha };
}

export function computeCanvasNodeSignature(
  node: PositionedNode,
  data: CanvasData,
  refIndex: CanvasRefIndex,
  view: Pick<CanvasRenderViewState, "isDark" | "pairSource">
): string {
  const oid = node.commit.oid;
  const isHead = !node.isWorktree && oid === data.headSha;
  const locals = node.isWorktree ? [] : refIndex.localRefsBySha.get(oid) ?? [];
  const remotes = node.isWorktree ? [] : refIndex.remoteRefsBySha.get(oid) ?? [];
  const pairBranch = view.pairSource?.kind === "branch" ? view.pairSource.branchName ?? "" : "";
  const pairSha = view.pairSource?.sha ?? "";
  return [
    oid,
    node.colourIdx,
    view.isDark ? 1 : 0,
    isHead ? 1 : 0,
    data.detachedHead ? 1 : 0,
    data.currentBranch,
    node.isWorktree ? 1 : 0,
    node.isForkedWorktree ? 1 : 0,
    node.commit.subject,
    node.commit.parents.length,
    node.commit.hasHiddenAncestors ? 1 : 0,
    node.commit.missingParents?.[0] ?? "",
    locals.map((b) => b.name).join("\x1f"),
    remotes.slice(0, 2).map((r) => r.name).join("\x1f"),
    pairBranch,
    pairSha
  ].join("\x1e");
}

export function renderCanvasNodeInnerHtml(
  node: PositionedNode,
  data: CanvasData,
  refIndex: CanvasRefIndex,
  view: Pick<CanvasRenderViewState, "isDark" | "pairSource">
): string {
  const color = paletteColor(node.colourIdx, view.isDark);
  const isHead = !node.isWorktree && node.commit.oid === data.headSha;
  const locals = node.isWorktree ? [] : refIndex.localRefsBySha.get(node.commit.oid) ?? [];
  const remotes = node.isWorktree ? [] : refIndex.remoteRefsBySha.get(node.commit.oid) ?? [];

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

  return `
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
    ${bottomStickiesHtml}`;
}

export function renderCanvasShellHtml(
  data: CanvasData,
  layout: ReturnType<typeof layoutCanvasGraph>,
  view: CanvasRenderViewState
): string {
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

  const sf = view.scopeFilter || {};
  const timePresets = [
    { value: "", label: "全部窗口" },
    { value: "1 month ago", label: "最近 1 个月" },
    { value: "3 months ago", label: "最近 3 个月" },
    { value: "6 months ago", label: "最近 6 个月" }
  ];
  const curSince = sf.since || "";
  const isCustomSince = Boolean(curSince && !timePresets.some((p) => p.value === curSince));
  const hasAdvancedScope = Boolean(sf.filePath || sf.author || sf.until || isCustomSince);
  const hasAnyScope = Boolean(sf.since || sf.until || sf.author || sf.filePath);

  const scopeBadges: string[] = [];
  if (sf.since) scopeBadges.push(`起始: ${escapeHtml(sf.since)}`);
  if (sf.until) scopeBadges.push(`截止: ${escapeHtml(sf.until)}`);
  if (sf.author) scopeBadges.push(`作者: ${escapeHtml(sf.author)}`);
  if (sf.filePath) scopeBadges.push(`路径: ${escapeHtml(sf.filePath)}`);

  return `
    <div class="ic-shell">
      <div class="ic-toolbar">
        <div class="ic-legend">
          <span class="ic-time-axis">时间顺序：旧提交 ──────→ 新提交</span>
          <span class="ic-tip">拖「便利贴」靠近边缘可自动滚屏 · 按住 Alt 拖拽可随时框选放大 · 按住 Shift 或点「🔗 双选」可跨屏配对</span>
        </div>
        <div class="ic-controls">
          <div class="ic-filter-box">
            <input type="search" id="ic-filter-input" class="wb-input wb-input-sm ic-filter-input" placeholder="筛选当前窗口…" title="仅筛选当前已加载窗口节点；全库匹配请点「全库搜」" value="${escapeHtml(view.filterQuery)}" aria-label="画布快速筛选" />
            <span class="ic-filter-count" id="ic-filter-count" hidden></span>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-filter-deep" title="全库匹配请点全库搜（支持按作者、文件路径、引用搜索并在画布中定位）">全库搜</button>
          </div>
          <select id="ic-scope-time" class="wb-select ic-scope-select" aria-label="时间范围过滤" title="切换画布时间窗口粒度">
            ${timePresets
              .map(
                (p) =>
                  `<option value="${escapeHtml(p.value)}" ${curSince === p.value ? "selected" : ""}>${escapeHtml(p.label)}</option>`
              )
              .join("")}
            ${
              isCustomSince
                ? `<option value="${escapeHtml(curSince)}" selected>${escapeHtml(curSince)}</option>`
                : ""
            }
          </select>
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn ${hasAdvancedScope ? "active-util" : ""}" id="ic-scope-filter-btn" title="按相对路径、作者或时间范围过滤画布">范围/路径</button>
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
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn ${view.overviewMode ? "active-util" : ""}" id="ic-overview-btn" title="切换整棵树鸟瞰总览（点击或拖拽框选可自动放大定位）">${view.overviewMode ? "← 返回细节" : "🗺 鸟瞰总览"}</button>
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn ${view.minimapOpen && !view.overviewMode ? "active-util" : ""}" id="ic-minimap-toggle" ${view.overviewMode ? "hidden" : ""} title="显示或折叠右下角缩略图">${view.minimapOpen ? "收起缩略图" : "缩略图"}</button>
          <div class="ic-zoom-group">
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-zoom-out" title="缩小">−</button>
            <button type="button" class="ic-zoom-val" id="ic-zoom-reset" title="点击重置为 100% 缩放">${Math.round(view.zoom * 100)}%</button>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-zoom-in" title="放大">＋</button>
          </div>
        </div>
      </div>

      ${
        hasAnyScope
          ? `<div class="ic-scope-banner" id="ic-scope-banner">
              <div class="ic-scope-badges">
                <strong>当前范围过滤：</strong>
                ${scopeBadges.map((b) => `<span class="wb-badge wb-badge-accent">${b}</span>`).join("")}
              </div>
              <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-scope-clear">清除范围</button>
            </div>`
          : ""
      }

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

      <div class="ic-canvas-body" id="ic-canvas-body">
        <div class="ic-viewport" id="ic-viewport">
          <div class="ic-stage" id="ic-stage" style="width:${layout.width * view.zoom}px;height:${layout.height * view.zoom}px;">
            <div class="ic-zoom-layer" id="ic-zoom-layer" style="width:${layout.width}px;height:${layout.height}px;transform:scale(${view.zoom});">
              <svg class="ic-svg" id="ic-svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">
                <g id="ic-edges-layer"></g>
                <path id="ic-ghost-tether" class="ic-ghost-tether" d="" hidden />
              </svg>

              <div class="ic-overlay" id="ic-overlay"></div>
            </div>
          </div>
        </div>

        <div class="ic-box-zoom-rect" id="ic-box-zoom-rect" hidden></div>

        <div class="ic-overview-layer" id="ic-overview-layer" ${view.overviewMode ? "" : "hidden"}>
          <canvas class="ic-overview-canvas" id="ic-overview-canvas"></canvas>
          <div class="ic-overview-banner">
            <span>鸟瞰总览 · 点击任意位置放大到 100% · 拖拽（或按住 Alt 拖拽）框选放大 · Esc 退出</span>
            <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="ic-overview-exit">返回细节</button>
          </div>
        </div>

        <div class="ic-minimap-wrap" id="ic-minimap-wrap" ${view.overviewMode ? "hidden" : ""}>
          <div class="ic-minimap-card" id="ic-minimap-card" ${view.minimapOpen ? "" : "hidden"}>
            <canvas class="ic-minimap-canvas" id="ic-minimap-canvas"></canvas>
            <button type="button" class="ic-minimap-close" id="ic-minimap-collapse" title="折叠缩略图">✕</button>
            <span class="ic-minimap-hint">拖蓝框漫游 · Alt+拖框选放大</span>
          </div>
          <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn ic-minimap-pill" id="ic-minimap-expand" ${view.minimapOpen ? "hidden" : ""} title="展开画布缩略图">🗺 缩略图</button>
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

export function renderScopeFilterModalHtml(current: CanvasScopeFilter): string {
  return `
    <div class="wb-modal-header">
      <span>画布范围过滤（时间 / 作者 / 路径）</span>
      <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="sf-close">✕</button>
    </div>
    <div class="wb-modal-body" style="display:grid;gap:10px;">
      <label style="display:grid;gap:4px;">
        <span style="font-size:12px;font-weight:600;">只看路径（仓库相对路径）</span>
        <input id="sf-file" class="wb-input" type="text" placeholder="如 src/ui/canvas.ts 或 src/core" value="${escapeHtml(current.filePath || "")}" spellcheck="false" />
      </label>
      <label style="display:grid;gap:4px;">
        <span style="font-size:12px;font-weight:600;">作者名或邮箱</span>
        <input id="sf-author" class="wb-input" type="text" placeholder="如 Alice 或 alice@example.com" value="${escapeHtml(current.author || "")}" />
      </label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <label style="display:grid;gap:4px;">
          <span style="font-size:12px;font-weight:600;">起始时间 (--since)</span>
          <input id="sf-since" class="wb-input" type="text" placeholder="如 1 month ago 或 2026-01-01" value="${escapeHtml(current.since || "")}" />
        </label>
        <label style="display:grid;gap:4px;">
          <span style="font-size:12px;font-weight:600;">截止时间 (--until)</span>
          <input id="sf-until" class="wb-input" type="text" placeholder="如 2026-12-31" value="${escapeHtml(current.until || "")}" />
        </label>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <span style="font-size:11px;color:var(--wb-muted);">快捷时间：</span>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" data-sf-preset="1 month ago">最近 1 个月</button>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" data-sf-preset="3 months ago">最近 3 个月</button>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" data-sf-preset="1 year ago">最近 1 年</button>
      </div>
    </div>
    <div class="wb-modal-footer">
      <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="sf-clear">清除过滤</button>
      <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="sf-cancel">取消</button>
      <button type="button" class="wb-btn spring-btn" id="sf-apply">应用过滤</button>
    </div>`;
}
