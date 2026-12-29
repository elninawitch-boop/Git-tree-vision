import type { GitGraphCommit } from "@web-git-graph/protocol";
import type { WebGitGraphElement } from "@web-git-graph/web";

import { cleanRefText } from "./graph-providers";
import { escapeHtml, shortSha } from "./render-github";
import { instrumentWebGitGraphShadow } from "./tactile";
import type { Transport } from "./transport";

export interface GraphContextMenuOptions {
  ctxMenu: HTMLElement;
  toastBar: HTMLElement;
  selectionFooter: HTMLElement;
  selSha: HTMLElement;
  selTitle: HTMLElement;
  btnSelContext: HTMLButtonElement;
  btnSelAsk: HTMLButtonElement;
  transport: Transport;
  getLocalState: () => any;
  getLocalSubView: () => "graph" | "canvas";
  getCanUpdateContext: () => boolean;
  getCanSendMessage: () => boolean;
  getCanOpenHostFile: () => boolean;
  closeBranchPicker: () => void;
  showToast: (msg: string, isError?: boolean) => void;
  populateRecentPaths: (paths: string[]) => void;
  renderLocalState: (local: any, mountGraphIfChanged?: boolean) => void;
  runLocalGitAction: (action: string, extra?: Record<string, unknown>) => Promise<void>;
  openNewBranchModal: (startPoint?: string) => void;
  openLocalRichDiffModal: (headOid: string, baseOid?: string) => Promise<void>;
  openRemoteDiffForCommit: (oid: string) => void;
  openBranchPairPreview: (sourceBranch: string, targetBranch: string) => void;
  setSelectedCommit: (commit: GitGraphCommit) => void;
  attachCommitToContext: (commit: GitGraphCommit, isLocal: boolean) => Promise<void>;
  askAiAboutCommit: (commit: GitGraphCommit, isLocal: boolean) => Promise<void>;
}

export interface GraphContextMenuController {
  hideContextMenu: () => void;
  openBranchContextMenu: (
    rawRefText: string,
    isRemote: boolean,
    isTag: boolean,
    clientX: number,
    clientY: number
  ) => void;
  bindRemoteBranchesButton: (btn: HTMLButtonElement) => void;
  bindGraphEvents: (graphEl: WebGitGraphElement, isLocal: boolean) => void;
}

export function createGraphContextMenuController(
  opts: GraphContextMenuOptions
): GraphContextMenuController {
  const {
    ctxMenu,
    toastBar,
    selectionFooter,
    selSha,
    selTitle,
    btnSelContext,
    btnSelAsk,
    transport,
    getLocalState,
    getLocalSubView,
    getCanUpdateContext,
    getCanSendMessage,
    getCanOpenHostFile,
    closeBranchPicker,
    showToast,
    populateRecentPaths,
    renderLocalState,
    runLocalGitAction,
    openNewBranchModal,
    openLocalRichDiffModal,
    openRemoteDiffForCommit,
    openBranchPairPreview,
    setSelectedCommit,
    attachCommitToContext,
    askAiAboutCommit
  } = opts;

  function hideContextMenu(): void {
    ctxMenu.hidden = true;
    ctxMenu.innerHTML = "";
  }

  document.addEventListener("click", (e) => {
    if (!ctxMenu.hidden && !ctxMenu.contains(e.target as Node)) {
      hideContextMenu();
    }
  });

  function showPositionedMenu(x: number, y: number, html: string): void {
    closeBranchPicker();
    ctxMenu.innerHTML = html;
    ctxMenu.hidden = false;
    const rect = ctxMenu.getBoundingClientRect();
    const left = Math.max(6, Math.min(x, window.innerWidth - rect.width - 8));
    const top = Math.max(6, Math.min(y, window.innerHeight - rect.height - 8));
    ctxMenu.style.left = `${left}px`;
    ctxMenu.style.top = `${top}px`;
  }

  function bindRemoteBranchesButton(btnRemoteBranches: HTMLButtonElement): void {
    btnRemoteBranches.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!ctxMenu.hidden) {
        hideContextMenu();
        return;
      }
      const localState = getLocalState();
      const remBranches: Array<{ name: string; sha: string }> = localState?.remoteBranches || [];
      if (remBranches.length === 0) return;
      const box = btnRemoteBranches.getBoundingClientRect();
      showPositionedMenu(
        box.left,
        box.bottom + 4,
        `<div class="wb-ctx-header">点击检出远程分支为本地跟踪分支</div>` +
          remBranches
            .map(
              (rb) => `
            <button type="button" class="wb-ctx-item spring-btn" data-track-remote="${escapeHtml(rb.name)}">
              <span>${escapeHtml(rb.name)}</span>
              <code style="font-size:10px;color:var(--wb-muted);">${escapeHtml(rb.sha)}</code>
            </button>`
            )
            .join("")
      );
      ctxMenu.querySelectorAll<HTMLButtonElement>("[data-track-remote]").forEach((item) => {
        item.addEventListener("click", () => {
          const ref = item.dataset.trackRemote;
          hideContextMenu();
          if (ref) void runLocalGitAction("checkout", { target: ref, createTracking: true });
        });
      });
    });
  }

  function openBranchContextMenu(
    rawRefText: string,
    isRemote: boolean,
    isTag: boolean,
    clientX: number,
    clientY: number
  ): void {
    const refText = cleanRefText(rawRefText);
    if (!refText) return;
    const localState = getLocalState();
    const isSymbolicRemoteHead = isRemote && refText.endsWith("/HEAD");
    const canMergeIntoCurrent =
      !isRemote &&
      !isTag &&
      !localState?.detachedHead &&
      Boolean(localState?.currentBranch) &&
      refText !== localState.currentBranch &&
      refText !== "HEAD" &&
      getLocalSubView() === "canvas";

    showPositionedMenu(
      clientX,
      clientY,
      `<div class="wb-ctx-header">${isTag ? "标签 Tag" : isRemote ? "远程分支" : "本地分支"} · ${escapeHtml(refText)}</div>
       ${
         !isSymbolicRemoteHead
           ? `<button type="button" class="wb-ctx-item spring-btn" id="chip-checkout">
                <span>检出 ${escapeHtml(refText)}</span>
              </button>`
           : ""
       }
       ${
         canMergeIntoCurrent
           ? `<button type="button" class="wb-ctx-item spring-btn" id="chip-merge-preview">
                <span>🔀 合并 / 变基到 ${escapeHtml(localState.currentBranch)}…</span>
              </button>`
           : ""
       }
       <button type="button" class="wb-ctx-item spring-btn" id="chip-new-br">
         <span>＋ 基于 ${escapeHtml(refText)} 新建分支…</span>
       </button>
       ${
         !isRemote && !isTag && refText !== localState?.currentBranch && refText !== "HEAD"
           ? `<div class="wb-ctx-sep"></div>
              <button type="button" class="wb-ctx-item danger spring-btn" id="chip-del-br">
                <span>删除本地分支 ${escapeHtml(refText)}</span>
              </button>`
           : ""
       }`
    );
    ctxMenu.querySelector("#chip-checkout")?.addEventListener("click", () => {
      hideContextMenu();
      void runLocalGitAction("checkout", { target: refText, createTracking: isRemote });
    });
    ctxMenu.querySelector("#chip-merge-preview")?.addEventListener("click", () => {
      hideContextMenu();
      openBranchPairPreview(refText, localState.currentBranch);
    });
    ctxMenu.querySelector("#chip-new-br")?.addEventListener("click", () => {
      hideContextMenu();
      openNewBranchModal(refText);
    });
    ctxMenu.querySelector("#chip-del-br")?.addEventListener("click", () => {
      hideContextMenu();
      void runLocalGitAction("delete_branch", { target: refText });
    });
  }

  function bindGraphEvents(graphEl: WebGitGraphElement, isLocal: boolean): void {
    instrumentWebGitGraphShadow(
      graphEl,
      isLocal
        ? ({ refText, isRemote, isTag, clientX, clientY }) => {
            openBranchContextMenu(refText, isRemote, isTag, clientX, clientY);
          }
        : undefined
    );

    if (isLocal) {
      graphEl.addEventListener("gitgraph-refresh", () => {
        const targetPath = getLocalState()?.resolvedPath;
        if (!targetPath) return;
        void transport
          .invoke("app_select_local_repo", { path: targetPath })
          .then((res) => {
            if (res.recentPaths) populateRecentPaths(res.recentPaths);
            if (res.local) renderLocalState(res.local, false);
          })
          .catch(() => {
            // ignore silent header refresh errors
          });
      });
    }

    graphEl.addEventListener("gitgraph-commit-select", (ev) => {
      const commit = ev.detail.commit;
      setSelectedCommit(commit);
      if (commit.kind === "working-tree") {
        selectionFooter.hidden = true;
        return;
      }
      selSha.textContent = shortSha(commit.oid);
      selTitle.textContent = commit.message.split("\n")[0] || "(无提交说明)";
      btnSelContext.hidden = !getCanUpdateContext();
      btnSelAsk.hidden = !getCanSendMessage();
      selectionFooter.hidden = false;
    });

    // Open file in the host IDE editor on double-click / modifier or let inline diff work cleanly
    graphEl.addEventListener("gitgraph-file-open", (ev) => {
      const localState = getLocalState();
      if (!isLocal || !localState?.resolvedPath) return;
      const relPath = ev.detail.change.path;
      const fullWinPath = `${localState.resolvedPath.replace(/\\/g, "/")}/${relPath.replace(/^\/+/, "")}`;
      const fileUri = /^[a-zA-Z]:\//.test(fullWinPath) ? `file:///${fullWinPath}` : `file://${fullWinPath}`;
      toastBar.className = "wb-toast";
      toastBar.innerHTML = `
        <span>正在查看变更: <code>${escapeHtml(relPath)}</code></span>
        ${
          getCanOpenHostFile()
            ? `<button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="open-host-file">在编辑器打开文件 ↗</button>`
            : ""
        }
      `;
      toastBar.hidden = false;
      toastBar.querySelector("#open-host-file")?.addEventListener("click", async () => {
        try {
          await transport.openHostFile(fileUri);
        } catch {
          showToast("当前全屏视图无侧边栏，请在侧边面板中使用打开文件功能", true);
        }
      });
    });

    graphEl.addEventListener("gitgraph-context-menu", (ev) => {
      const { commit, clientX, clientY } = ev.detail;
      if (commit.kind === "working-tree") return;
      ev.preventDefault();
      setSelectedCommit(commit);
      const matchingRefs = (graphEl.data.refs || []).filter(
        (r) => r.target === commit.oid && (r.kind === "head" || r.kind === "remote")
      );

      showPositionedMenu(
        clientX,
        clientY,
        `<div class="wb-ctx-header">提交 ${escapeHtml(shortSha(commit.oid))}</div>
         ${
           isLocal
             ? matchingRefs
                 .map((r) => {
                   const shortName = r.name.replace(/^refs\/(heads|remotes)\//, "");
                   return `<button type="button" class="wb-ctx-item spring-btn" data-ctx-co="${escapeHtml(shortName)}" data-ctx-rem="${r.kind === "remote"}">
                     <span>切换到分支 ${escapeHtml(shortName)}</span>
                   </button>`;
                 })
                 .join("") +
               `<button type="button" class="wb-ctx-item spring-btn" id="ctx-co-sha">
                  <span>检出此提交 (Detached)</span>
                </button>
                <button type="button" class="wb-ctx-item spring-btn" id="ctx-new-br">
                  <span>＋ 从此提交新建分支…</span>
                </button>
                <div class="wb-ctx-sep"></div>`
             : ""
         }
         <button type="button" class="wb-ctx-item spring-btn" id="ctx-rich-diff">
           <span>打开详尽 Diff 视图</span>
         </button>
         ${
           getCanUpdateContext()
             ? `<button type="button" class="wb-ctx-item spring-btn" id="ctx-attach">
                  <span>附加此提交到对话上下文</span>
                </button>`
             : ""
         }
         ${
           getCanSendMessage()
             ? `<button type="button" class="wb-ctx-item spring-btn" id="ctx-ask">
                  <span>让 AI 分析此提交</span>
                </button>`
             : ""
         }
         <div class="wb-ctx-sep"></div>
         <button type="button" class="wb-ctx-item spring-btn" id="ctx-copy">
           <span>复制完整 SHA</span>
         </button>`
      );

      ctxMenu.querySelectorAll<HTMLButtonElement>("[data-ctx-co]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const br = btn.dataset.ctxCo!;
          const isRem = btn.dataset.ctxRem === "true";
          hideContextMenu();
          void runLocalGitAction("checkout", { target: br, createTracking: isRem });
        });
      });

      ctxMenu.querySelector("#ctx-co-sha")?.addEventListener("click", () => {
        hideContextMenu();
        void runLocalGitAction("checkout", { target: commit.oid });
      });

      ctxMenu.querySelector("#ctx-new-br")?.addEventListener("click", () => {
        hideContextMenu();
        openNewBranchModal(commit.oid);
      });

      ctxMenu.querySelector("#ctx-rich-diff")?.addEventListener("click", () => {
        hideContextMenu();
        if (isLocal) {
          void openLocalRichDiffModal(commit.oid);
        } else {
          openRemoteDiffForCommit(commit.oid);
        }
      });

      ctxMenu.querySelector("#ctx-attach")?.addEventListener("click", () => {
        hideContextMenu();
        void attachCommitToContext(commit, isLocal);
      });

      ctxMenu.querySelector("#ctx-ask")?.addEventListener("click", () => {
        hideContextMenu();
        void askAiAboutCommit(commit, isLocal);
      });

      ctxMenu.querySelector("#ctx-copy")?.addEventListener("click", () => {
        hideContextMenu();
        void navigator.clipboard?.writeText(commit.oid);
        showToast(`已复制 ${commit.oid}`);
      });
    });
  }

  return {
    hideContextMenu,
    openBranchContextMenu,
    bindRemoteBranchesButton,
    bindGraphEvents
  };
}
