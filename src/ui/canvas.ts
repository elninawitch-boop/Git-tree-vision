import type { CanvasWindowOptions } from "../core/types";
import { escapeHtml, shortSha } from "./render-github";
import { triggerForceFeedback } from "./tactile";
import type { Transport } from "./transport";
import {
  layoutCanvasGraph,
  mergeCanvasWindowData,
  type CanvasCommit,
  type CanvasData,
  type CanvasInProgress,
  type CanvasRef,
  type CanvasUndoTop,
  type PositionedNode
} from "./canvas-layout";
import {
  isCommitReachableFrom,
  openCanvasActionPreviewModal,
  resolveBranchPairOptions,
  type CanvasPreviewConfig,
  type PreviewOperation,
  type PreviewOption
} from "./canvas-preview";
import {
  cubicPath,
  renderCanvasShellHtml,
  renderOutOfWindowBranchesModalHtml
} from "./canvas-render";

export {
  layoutCanvasGraph,
  type CanvasCommit,
  type CanvasData,
  type CanvasInProgress,
  type CanvasRef,
  type CanvasUndoTop
};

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
  canAskAiConflict?: () => boolean;
  onShowBranchMenu: (branchName: string, clientX: number, clientY: number) => void;
  onOpenModal: (html: string, bind: (modalEl: HTMLElement, close: () => void) => void) => void;
  onShowToast: (msg: string, isError?: boolean) => void;
  onCompareCommits?: (baseSha: string, headSha: string) => void;
  onOpenCommitSearch?: (initialText?: string) => void;
}

export class InteractiveGitCanvas {
  private zoom = 1;
  private selectedOid: string | null = null;
  private data: CanvasData | null = null;
  private lastLayout: ReturnType<typeof layoutCanvasGraph> | null = null;
  private filterQuery = "";
  private pairMode = false;
  private lastTransport: Pick<Transport, "invoke"> | null = null;
  private lastRepoId: string | null = null;
  private lastRepoPath?: string;
  private windowLoading = false;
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
    options?: number | CanvasWindowOptions
  ): Promise<CanvasData> {
    this.lastTransport = transport;
    this.lastRepoId = repositoryId;
    this.lastRepoPath = repoPath;
    const res = await transport.invoke<{ data: CanvasData }>("app_local_graph_op", {
      op: "canvas_data",
      repositoryId,
      ...(repoPath ? { repoPath } : {}),
      ...(typeof options === "number"
        ? { limit: options }
        : options
          ? { window: options }
          : {})
    });
    this.setData(res.data);
    return res.data;
  }

  public async expandFromAnchor(anchorOid: string, fromNodeOid?: string): Promise<void> {
    if (!this.lastTransport || !this.lastRepoId || !this.data || this.windowLoading) return;
    this.windowLoading = true;
    const beforeX = fromNodeOid ? this.lastLayout?.nodeMap.get(fromNodeOid)?.x : undefined;
    try {
      const res = await this.lastTransport.invoke<{ data: CanvasData }>("app_local_graph_op", {
        op: "canvas_data",
        repositoryId: this.lastRepoId,
        ...(this.lastRepoPath ? { repoPath: this.lastRepoPath } : {}),
        window: {
          mode: "window",
          anchorOid,
          mainCount: 30,
          branchTips: 0
        }
      });
      if (!this.data) return;
      const merged = mergeCanvasWindowData(this.data, res.data);
      const added = merged.commits.length - this.data.commits.length;
      this.setData(merged);
      if (beforeX !== undefined && fromNodeOid) {
        const afterX = this.lastLayout?.nodeMap.get(fromNodeOid)?.x;
        const viewport = this.container.querySelector<HTMLElement>(".ic-viewport");
        if (viewport && afterX !== undefined) {
          viewport.scrollLeft += (afterX - beforeX) * this.zoom;
        }
      }
      if (added > 0) {
        this.callbacks.onShowToast(`已向左展开 ${added} 个更早提交`);
      } else {
        this.callbacks.onShowToast("已没有更多可展开的历史提交");
      }
    } catch (err: any) {
      this.callbacks.onShowToast(err?.message || String(err), true);
    } finally {
      this.windowLoading = false;
    }
  }

  public async reanchorAt(anchorOid: string, label?: string): Promise<void> {
    if (!this.lastTransport || !this.lastRepoId || this.windowLoading) return;
    this.windowLoading = true;
    try {
      const res = await this.lastTransport.invoke<{ data: CanvasData }>("app_local_graph_op", {
        op: "canvas_data",
        repositoryId: this.lastRepoId,
        ...(this.lastRepoPath ? { repoPath: this.lastRepoPath } : {}),
        window: {
          mode: "window",
          anchorOid,
          mainCount: 40,
          branchTips: 4
        }
      });
      this.selectedOid = anchorOid;
      this.setData(res.data);
      this.focusCommit(anchorOid, "smooth");
      this.callbacks.onShowToast(
        label ? `已定位到分支 ${label}` : `已定位到提交 ${shortSha(anchorOid)}`
      );
    } catch (err: any) {
      this.callbacks.onShowToast(err?.message || String(err), true);
    } finally {
      this.windowLoading = false;
    }
  }

  public async resetToHeadWindow(): Promise<void> {
    if (!this.lastTransport || !this.lastRepoId || this.windowLoading) return;
    this.windowLoading = true;
    try {
      await this.loadFromTransport(this.lastTransport, this.lastRepoId, this.lastRepoPath);
      this.focusHead();
    } catch (err: any) {
      this.callbacks.onShowToast(err?.message || String(err), true);
    } finally {
      this.windowLoading = false;
    }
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
    return resolveBranchPairOptions(
      this.data!,
      srcBranch,
      srcSha,
      isSrcCurrent,
      dstBranch,
      dstSha,
      byOid,
      (msg, isError) => this.callbacks.onShowToast(msg, isError)
    );
  }

  public focusCommit(oid: string, behavior: ScrollBehavior = "smooth"): void {
    const scroller = this.container.querySelector<HTMLElement>(".ic-viewport");
    if (!scroller || !this.lastLayout) return;
    const node = this.lastLayout.nodeMap.get(oid);
    if (!node) return;
    const targetLeft = Math.max(0, node.x * this.zoom - scroller.clientWidth * 0.6);
    const targetTop = Math.max(0, node.y * this.zoom - scroller.clientHeight * 0.45);
    scroller.scrollTo({ left: targetLeft, top: targetTop, behavior });
  }

  public focusHead(): void {
    if (!this.data) return;
    this.focusCommit(this.data.headSha, "smooth");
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

    this.container.innerHTML = renderCanvasShellHtml(data, layout, {
      zoom: this.zoom,
      isDark,
      selectedOid: this.selectedOid,
      pairMode: this.pairMode,
      pairSource: this.pairSource,
      canAskAiConflict: !this.callbacks.canAskAiConflict || this.callbacks.canAskAiConflict(),
      filterQuery: this.filterQuery
    });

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
    const filterInput = this.container.querySelector<HTMLInputElement>("#ic-filter-input");
    const filterCount = this.container.querySelector<HTMLElement>("#ic-filter-count");
    const applyCanvasFilter = () => {
      const q = this.filterQuery.trim().toLowerCase();
      const anchors = this.container.querySelectorAll<HTMLElement>(".ic-node-anchor");
      if (!q) {
        anchors.forEach((a) => {
          a.classList.remove("is-filter-dim", "is-filter-match");
        });
        if (filterCount) filterCount.hidden = true;
        return;
      }
      const commitMap = new Map(data.commits.map((c) => [c.oid, c]));
      const refsBySha = new Map<string, string[]>();
      const addRef = (sha: string, name: string) => {
        const list = refsBySha.get(sha) ?? [];
        list.push(name);
        refsBySha.set(sha, list);
      };
      for (const b of data.localBranches) addRef(b.sha, b.name);
      for (const r of data.remoteBranches) addRef(r.sha, r.name);
      for (const t of data.tags) addRef(t.sha, t.name);

      let matched = 0;
      let total = 0;
      anchors.forEach((a) => {
        const oid = a.dataset.nodeOid || "";
        if (oid === "__WORKTREE__") {
          a.classList.add("is-filter-dim");
          a.classList.remove("is-filter-match");
          return;
        }
        total += 1;
        const c = commitMap.get(oid);
        const refs = refsBySha.get(oid) ?? [];
        const hay = [
          oid,
          c?.subject || "",
          c?.authorName || "",
          c?.authorEmail || "",
          ...refs
        ]
          .join("\n")
          .toLowerCase();
        const isHit = hay.includes(q);
        a.classList.toggle("is-filter-match", isHit);
        a.classList.toggle("is-filter-dim", !isHit);
        if (isHit) matched += 1;
      });
      if (filterCount) {
        filterCount.textContent = `${matched}/${total}`;
        filterCount.hidden = false;
      }
    };
    filterInput?.addEventListener("input", () => {
      this.filterQuery = filterInput.value;
      applyCanvasFilter();
    });
    this.container.querySelector("#ic-filter-deep")?.addEventListener("click", () => {
      this.callbacks.onOpenCommitSearch?.(this.filterQuery.trim());
    });
    applyCanvasFilter();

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

    this.container.querySelector("#ic-out-of-window-btn")?.addEventListener("click", () => {
      triggerForceFeedback("press");
      this.callbacks.onOpenModal(renderOutOfWindowBranchesModalHtml(data), (modalEl, close) => {
        modalEl.querySelector("#oow-close")?.addEventListener("click", close);
        modalEl.querySelector("#oow-cancel")?.addEventListener("click", close);
        modalEl.querySelectorAll<HTMLButtonElement>("[data-reanchor-sha]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const sha = btn.dataset.reanchorSha;
            const name = btn.dataset.reanchorName;
            close();
            if (sha) void this.reanchorAt(sha, name);
          });
        });
      });
    });

    this.container.querySelector("#ic-reset-window-btn")?.addEventListener("click", () => {
      triggerForceFeedback("press");
      void this.resetToHeadWindow();
    });

    this.container.querySelectorAll<HTMLButtonElement>("[data-expand-anchor]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const anchorOid = btn.dataset.expandAnchor;
        const fromOid = btn.dataset.expandFrom;
        if (anchorOid) {
          triggerForceFeedback("press");
          void this.expandFromAnchor(anchorOid, fromOid);
        }
      });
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
             <button type="button" class="wb-btn wb-btn-secondary spring-btn" id="pc-checkout">检出目标提交 ${escapeHtml(secondShort)}</button>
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

  private openActionPreviewModal(config: CanvasPreviewConfig): void {
    openCanvasActionPreviewModal(
      this.data!,
      config,
      this.callbacks.onOpenModal,
      this.callbacks.onExecuteAction
    );
  }
}
