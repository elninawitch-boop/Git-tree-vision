import type { WorkingTreeFileDiff } from "../core/types";
import { cleanRefText } from "./graph-providers";
import { escapeHtml, renderRichCommitDiff } from "./render-github";
import { triggerStageRecoil } from "./tactile";
import type { Transport } from "./transport";
import { renderWorkingTreeDiffHtml } from "./worktree-diff-ui";

export interface WorkingTreeFileItem {
  path: string;
  origPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  statusLabel: string;
}

export interface WorkingTreeStatusSnapshot {
  repoRoot: string;
  currentBranch: string;
  detachedHead: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  remotes: Array<{ name: string; url: string; githubSlug?: string }>;
  hasGithubToken: boolean;
  files: WorkingTreeFileItem[];
}

export interface ModalContext {
  transport: Transport;
  modalBackdrop: HTMLElement;
  modalBox: HTMLElement;
  wbStage: HTMLElement;
  btnGitCommit: HTMLButtonElement;
  btnStashPush: HTMLButtonElement;
  btnGitPull: HTMLButtonElement;
  btnGitPush: HTMLButtonElement;
  getLocalState: () => any;
  getCurrentLocalRepoId: () => string | undefined;
  getActiveMode: () => "local" | "remote";
  showToast: (msg: string, isError?: boolean) => void;
  closeModal: () => void;
  selectLocalPath: (targetPath: string, withRecoil?: boolean) => Promise<void>;
  runLocalGitAction: (action: string, extra?: Record<string, unknown>) => Promise<void>;
  populateRecentPaths: (paths: string[]) => void;
  renderLocalState: (local: any, mountGraphIfChanged?: boolean) => void;
  openSystemTerminal: (copyCommand?: string) => Promise<void>;
  loadRemoteView: (forceRefresh?: boolean) => Promise<void>;
}

export function getStatusTagClass(file: WorkingTreeFileItem): string {
  const x = file.indexStatus;
  const y = file.worktreeStatus;
  if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) return "conflict";
  if (file.untracked) return "untracked";
  if (x === "R" || y === "R" || x === "C" || y === "C") return "renamed";
  if (x === "D" || y === "D") return "deleted";
  if (x === "A" || y === "A") return "added";
  return "modified";
}

export function getPushTargetInfo(local: any): {
  error?: string;
  branchName: string;
  remoteName: string;
  upstream?: string;
  ahead: number;
  behind: number;
  needsUpstream: boolean;
  pushCmd: string;
} {
  if (!local?.isGitRepo) {
    return {
      error: "当前目录不是有效的 Git 仓库。",
      branchName: "",
      remoteName: "",
      ahead: 0,
      behind: 0,
      needsUpstream: false,
      pushCmd: "git push"
    };
  }
  if (local.detachedHead) {
    return {
      error: "当前处于游离 HEAD 状态，请先切换到本地分支后再推送。",
      branchName: "",
      remoteName: "",
      ahead: 0,
      behind: 0,
      needsUpstream: false,
      pushCmd: "git push"
    };
  }
  const remotes: Array<{ name: string; url: string }> = local.remotes || [];
  if (remotes.length === 0) {
    return {
      error: "当前仓库尚未关联远程仓库，请先点击「终端」执行 git remote add origin <仓库URL>。",
      branchName: local.currentBranch || "",
      remoteName: "",
      ahead: 0,
      behind: 0,
      needsUpstream: true,
      pushCmd: "git remote -v"
    };
  }
  const branchName = local.currentBranch || "main";
  const branches: Array<{ name: string; upstream?: string; ahead?: number; behind?: number; isCurrent?: boolean }> =
    local.localBranches || [];
  const branchItem = branches.find((b) => b.isCurrent || b.name === branchName);
  const upstream = branchItem?.upstream;
  const ahead = branchItem?.ahead ?? 0;
  const behind = branchItem?.behind ?? 0;
  const remoteName = upstream
    ? upstream.split("/")[0]
    : remotes.find((r) => r.name === "origin")?.name || remotes[0].name;
  const needsUpstream = !upstream;
  const pushCmd = needsUpstream ? `git push -u ${remoteName} ${branchName}` : `git push ${remoteName} ${branchName}`;
  return { branchName, remoteName, upstream, ahead, behind, needsUpstream, pushCmd };
}

export function createWorkbenchModals(ctx: ModalContext) {
  const {
    transport,
    modalBackdrop,
    modalBox,
    wbStage,
    btnGitCommit,
    btnStashPush,
    btnGitPull,
    btnGitPush,
    showToast,
    closeModal
  } = ctx;

  async function openFolderBrowserModal(startPath?: string): Promise<void> {
    modalBackdrop.hidden = false;
    modalBox.className = "wb-modal";

    const renderDir = async (dirPath?: string) => {
      const existingBody = modalBox.querySelector<HTMLElement>(".wb-modal-body");
      if (existingBody) {
        existingBody.style.opacity = "0.55";
        existingBody.style.pointerEvents = "none";
      } else {
        modalBox.innerHTML = `
          <div class="wb-modal-header">
            <span>选择本地仓库或项目目录</span>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="mdl-close">✕</button>
          </div>
          <div class="wb-modal-body">
            <div style="padding:16px;color:var(--wb-muted);text-align:center;">正在读取目录…</div>
          </div>`;
        modalBox.querySelector("#mdl-close")?.addEventListener("click", closeModal);
      }

      try {
        const data = await transport.invoke("app_browse_dirs", { path: dirPath });
        modalBox.innerHTML = `
          <div class="wb-modal-header">
            <span>浏览本地目录</span>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="mdl-close">✕</button>
          </div>
          <div class="wb-modal-body wb-fade-in-200">
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;">
              ${
                !data.isDrivesView
                  ? `<button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="mdl-up">⬆ 上级目录</button>`
                  : ""
              }
              <code style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:4px 8px;background:var(--wb-raised);border-radius:5px;">
                ${escapeHtml(data.isDrivesView ? "计算机磁盘与常用目录" : data.currentPath)}
              </code>
              ${
                data.currentIsGitRepo
                  ? `<span class="wb-git-tag">当前为 GIT 仓库</span>`
                  : ""
              }
            </div>
            <div class="wb-dir-list">
              ${
                data.entries.length === 0
                  ? `<div style="padding:16px;text-align:center;color:var(--wb-muted);">此目录下没有子文件夹</div>`
                  : data.entries
                      .map(
                        (e: any) => `
                      <div class="wb-dir-row spring-btn" data-nav-dir="${escapeHtml(e.path)}">
                        <div style="display:flex;align-items:center;gap:8px;min-width:0;">
                          <span>${e.kind === "drive" ? "💽" : e.kind === "shortcut" ? "⭐" : "📁"}</span>
                          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:${e.isGitRepo ? "600" : "400"};">${escapeHtml(e.name)}</span>
                        </div>
                        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                          ${e.isGitRepo ? `<span class="wb-git-tag">GIT</span>` : ""}
                          <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" data-pick-dir="${escapeHtml(e.path)}">打开</button>
                        </div>
                      </div>`
                      )
                      .join("")
              }
            </div>
          </div>
          <div class="wb-modal-footer">
            <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="mdl-cancel">取消</button>
            ${
              !data.isDrivesView && data.currentPath
                ? `<button type="button" class="wb-btn spring-btn" id="mdl-select-cur">选择当前目录 (${escapeHtml(data.currentPath.split(/[\\/]/).filter(Boolean).pop() || data.currentPath)})</button>`
                : ""
            }
          </div>
        `;

        modalBox.querySelector("#mdl-close")?.addEventListener("click", closeModal);
        modalBox.querySelector("#mdl-cancel")?.addEventListener("click", closeModal);
        modalBox.querySelector("#mdl-up")?.addEventListener("click", () => {
          void renderDir(data.parentPath || "__DRIVES__");
        });
        modalBox.querySelector("#mdl-select-cur")?.addEventListener("click", () => {
          closeModal();
          void ctx.selectLocalPath(data.currentPath);
        });

        modalBox.querySelectorAll<HTMLElement>("[data-pick-dir]").forEach((btn) => {
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const p = btn.dataset.pickDir;
            if (p) {
              closeModal();
              void ctx.selectLocalPath(p);
            }
          });
        });

        modalBox.querySelectorAll<HTMLElement>("[data-nav-dir]").forEach((row) => {
          row.addEventListener("click", () => {
            const p = row.dataset.navDir;
            if (p) void renderDir(p);
          });
        });
      } catch (err: any) {
        showToast(err?.message || String(err), true);
        closeModal();
      }
    };

    await renderDir(startPath || "__DRIVES__");
  }

  function openNewBranchModal(startPoint?: string): void {
    const cleanStart = cleanRefText(startPoint);
    const localState = ctx.getLocalState();
    modalBackdrop.hidden = false;
    modalBox.className = "wb-modal";
    modalBox.innerHTML = `
      <div class="wb-modal-header">
        <span>新建并切换分支 (git checkout -b)</span>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="nb-close">✕</button>
      </div>
      <div class="wb-modal-body" style="display:grid;gap:10px;">
        <label style="display:grid;gap:4px;">
          <span style="font-weight:600;">新分支名称</span>
          <input id="nb-name" class="wb-input" type="text" placeholder="例如 feat/spring-ui 或 fix/login-bug" />
        </label>
        <label style="display:grid;gap:4px;">
          <span style="font-weight:600;">起点提交 / 分支 (可选，默认当前 HEAD)</span>
          <input id="nb-start" class="wb-input" type="text" value="${escapeHtml(cleanStart)}" placeholder="默认当前 HEAD (${escapeHtml(localState?.currentBranch || "")})" />
        </label>
      </div>
      <div class="wb-modal-footer">
        <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="nb-cancel">取消</button>
        <button type="button" class="wb-btn spring-btn" id="nb-submit">创建并切换</button>
      </div>
    `;

    const nameInput = modalBox.querySelector<HTMLInputElement>("#nb-name")!;
    const startInput = modalBox.querySelector<HTMLInputElement>("#nb-start")!;
    setTimeout(() => nameInput.focus(), 30);

    const submit = () => {
      const target = cleanRefText(nameInput.value);
      if (!target) {
        showToast("请输入分支名称", true);
        return;
      }
      const sp = cleanRefText(startInput.value);
      closeModal();
      void ctx.runLocalGitAction("create_branch", { target, ...(sp ? { startPoint: sp } : {}) });
    };

    modalBox.querySelector("#nb-close")?.addEventListener("click", closeModal);
    modalBox.querySelector("#nb-cancel")?.addEventListener("click", closeModal);
    modalBox.querySelector("#nb-submit")?.addEventListener("click", submit);
    nameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
  }

  async function openLocalRichDiffModal(headOid: string, baseOid?: string): Promise<void> {
    const currentLocalRepoId = ctx.getCurrentLocalRepoId();
    const localState = ctx.getLocalState();
    if (!currentLocalRepoId) return;
    modalBackdrop.hidden = false;
    modalBox.className = "wb-modal wide";
    modalBox.innerHTML = `
      <div class="wb-modal-header">
        <span>详尽代码对比视图 (Rich Diff)</span>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="rd-close">✕</button>
      </div>
      <div class="wb-modal-body" id="rd-body" style="padding:0;">
        <div style="padding:28px;text-align:center;color:var(--wb-muted);">正在解析提交差异…</div>
      </div>
    `;
    modalBox.querySelector("#rd-close")?.addEventListener("click", closeModal);

    try {
      const res = await transport.invoke("app_local_graph_op", {
        op: "rich_diff",
        repositoryId: currentLocalRepoId,
        ...(localState?.resolvedPath ? { repoPath: localState.resolvedPath } : {}),
        base: baseOid,
        head: headOid
      });
      const bodyEl = modalBox.querySelector<HTMLElement>("#rd-body");
      if (bodyEl) renderRichCommitDiff(bodyEl, res.data);
    } catch (err: any) {
      showToast(err?.message || String(err), true);
      closeModal();
    }
  }

  async function openCommitModal(): Promise<void> {
    const localState = ctx.getLocalState();
    if (!localState?.isGitRepo || !localState?.resolvedPath) return;

    modalBackdrop.hidden = false;
    modalBox.className = "wb-modal wide";

    const renderLoading = () => {
      modalBox.innerHTML = `
        <div class="wb-modal-header">
          <span>提交改动 (git commit)</span>
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="cm-close">✕</button>
        </div>
        <div class="wb-modal-body">
          <div style="padding:20px;text-align:center;color:var(--wb-muted);">正在扫描工作区文件变更…</div>
        </div>`;
      modalBox.querySelector("#cm-close")?.addEventListener("click", closeModal);
    };

    let draftSummary = "";
    let draftDesc = "";
    let activeFilePath = "";
    let activeDiffTab: "unstaged" | "staged" | "untracked" = "unstaged";
    let diffLoadSeq = 0;
    let hunkActionBusy = false;
    const setDiffActionsDisabled = (disabled: boolean) => {
      modalBox
        .querySelectorAll<HTMLButtonElement>(
          "[data-hunk-action], [data-whole-file-action], [data-quick-stage-idx]"
        )
        .forEach((b) => {
          b.disabled = disabled;
        });
    };

    const loadAndRender = async () => {
      renderLoading();
      try {
        const res = await transport.invoke<{ data: WorkingTreeStatusSnapshot }>("app_local_graph_op", {
          op: "status_files",
          repositoryId: localState.repoId,
          repoPath: localState.resolvedPath
        });
        const snapshot = res.data;
        const files = snapshot.files || [];
        const stagedCount = files.filter((f) => f.staged).length;

        // Keep top-bar commit/stash/push indicators synced with the fresh status_files snapshot
        if (localState?.isGitRepo) {
          const wt = localState.workingTree || { staged: 0, modified: 0, untracked: 0, total: 0, stashCount: 0 };
          wt.total = files.length;
          wt.staged = stagedCount;
          localState.workingTree = wt;
          btnGitCommit.textContent = files.length > 0 ? `提交 (${files.length})` : "提交";
          btnGitCommit.classList.toggle("wb-btn-commit-dirty", files.length > 0);
          btnStashPush.hidden = files.length === 0;
          btnGitPull.textContent = snapshot.behind > 0 ? `Pull ↓${snapshot.behind}` : "Pull";
          if (snapshot.ahead > 0) {
            btnGitPush.textContent = `Push ↑${snapshot.ahead}`;
            btnGitPush.classList.add("wb-btn-push-ready");
          } else if (!snapshot.upstream && (snapshot.remotes || []).length > 0 && localState.headSha) {
            btnGitPush.textContent = "Push (首次)";
            btnGitPush.classList.add("wb-btn-push-ready");
          } else {
            btnGitPush.textContent = "Push";
            btnGitPush.classList.remove("wb-btn-push-ready");
          }
        }

        // Preserve active file selection across hunk stage/unstage refreshes
        let activeFile = files.find((f) => f.path === activeFilePath);
        if (!activeFile && files.length > 0) {
          activeFile = files[0];
          activeFilePath = activeFile.path;
        } else if (!activeFile) {
          activeFilePath = "";
        }

        if (activeFile) {
          if (activeFile.untracked) activeDiffTab = "untracked";
          else if (activeDiffTab === "untracked") activeDiffTab = activeFile.unstaged ? "unstaged" : "staged";
          else if (activeDiffTab === "unstaged" && !activeFile.unstaged && activeFile.staged) activeDiffTab = "staged";
          else if (activeDiffTab === "staged" && !activeFile.staged && activeFile.unstaged) activeDiffTab = "unstaged";
        }

        const selected = new Set<number>(files.map((_, idx) => idx));
        const canPushAfter = !snapshot.detachedHead && (snapshot.remotes || []).length > 0;

        modalBox.innerHTML = `
          <div class="wb-modal-header">
            <span>提交改动 · ${escapeHtml(snapshot.detachedHead ? "游离 HEAD" : snapshot.currentBranch || "main")}</span>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="cm-close">✕</button>
          </div>
          <div class="wb-modal-body wb-commit-modal-body">
            <div class="wb-commit-split">
              <div class="wb-commit-left">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                  <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-weight:600;font-size:12px;">
                    <input type="checkbox" id="cm-toggle-all" ${files.length > 0 ? "checked" : "disabled"} />
                    <span id="cm-count-label">已选 ${files.length} / ${files.length} 个变更文件</span>
                  </label>
                  <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="cm-refresh">刷新列表</button>
                </div>
                <div class="wb-commit-files" id="cm-files-list">
                  ${
                    files.length === 0
                      ? `<div style="padding:18px;text-align:center;color:var(--wb-muted);">工作区干净，没有可提交的文件改动。</div>`
                      : files
                          .map((f, idx) => {
                            const cls = getStatusTagClass(f);
                            const displayPath = f.origPath ? `${f.origPath} → ${f.path}` : f.path;
                            const isActive = f.path === activeFilePath;
                            const quickAction = f.staged && !f.unstaged ? "unstage_file" : "stage_file";
                            const quickLabel = quickAction === "unstage_file" ? "−" : "+";
                            const quickTitle = quickAction === "unstage_file" ? "取消暂存整个文件" : "暂存整个文件";
                            return `
                              <div class="wb-commit-file-row ${isActive ? "is-active" : ""}" data-row-path="${escapeHtml(f.path)}">
                                <input type="checkbox" data-file-idx="${idx}" checked />
                                <span class="wb-commit-status-tag ${cls}">${escapeHtml(f.statusLabel)}</span>
                                ${f.staged ? `<span class="wb-staged-pill" title="已包含在暂存区">已暂存</span>` : ""}
                                <button type="button" class="wb-commit-file-btn" data-preview-file-idx="${idx}" title="${escapeHtml(displayPath)}">${escapeHtml(displayPath)}</button>
                                <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs wb-file-stage-btn" data-quick-stage-idx="${idx}" data-quick-action="${quickAction}" title="${quickTitle}">${quickLabel}</button>
                              </div>`;
                          })
                          .join("")
                  }
                </div>
                <label style="display:grid;gap:4px;">
                  <span style="font-weight:600;font-size:12px;">提交摘要 (Summary) <span style="color:var(--wb-danger);">*</span></span>
                  <input id="cm-summary" class="wb-input" type="text" placeholder="简要说明本次改动，如 feat: add push modal" value="${escapeHtml(draftSummary)}" />
                </label>
                <label style="display:grid;gap:4px;flex:1;min-height:0;">
                  <span style="font-weight:600;font-size:12px;">详细描述 (Description，可选)</span>
                  <textarea id="cm-desc" class="wb-textarea" placeholder="补充改动背景或细节…">${escapeHtml(draftDesc)}</textarea>
                </label>
                <div style="font-size:11px;color:var(--wb-muted);">提示：点击文件名可右侧预览 Diff 与按块暂存；按 <code>Ctrl+Enter</code> 可快速提交。</div>
              </div>
              <div class="wb-commit-right" id="cm-diff-pane">
                <div class="wb-diff-empty">${files.length === 0 ? "暂无文件改动可预览。" : "正在读取文件差异…"}</div>
              </div>
            </div>
          </div>
          <div class="wb-modal-footer">
            <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="cm-cancel">取消</button>
            ${
              stagedCount > 0
                ? `<button type="button" class="wb-btn wb-btn-secondary spring-btn" id="cm-commit-staged" title="仅提交当前暂存区内容（保留未暂存改动）">仅提交已暂存 (${stagedCount})</button>`
                : ""
            }
            <button type="button" class="wb-btn wb-btn-secondary spring-btn" id="cm-commit-only" ${files.length === 0 ? "disabled" : ""}>仅提交 (Commit)</button>
            <button type="button" class="wb-btn spring-btn" id="cm-commit-push" ${files.length === 0 || !canPushAfter ? "disabled" : ""} title="${canPushAfter ? "先执行本地提交，再自动推送到远程仓库" : "需处于本地分支且已关联远程仓库"}">提交并推送 (Commit &amp; Push)</button>
          </div>
        `;

        const toggleAllEl = modalBox.querySelector<HTMLInputElement>("#cm-toggle-all")!;
        const countLabelEl = modalBox.querySelector<HTMLElement>("#cm-count-label")!;
        const summaryInput = modalBox.querySelector<HTMLInputElement>("#cm-summary")!;
        const descInput = modalBox.querySelector<HTMLTextAreaElement>("#cm-desc")!;
        const diffPane = modalBox.querySelector<HTMLElement>("#cm-diff-pane")!;
        const btnStagedOnly = modalBox.querySelector<HTMLButtonElement>("#cm-commit-staged");
        const btnOnly = modalBox.querySelector<HTMLButtonElement>("#cm-commit-only")!;
        const btnPush = modalBox.querySelector<HTMLButtonElement>("#cm-commit-push")!;

        const loadFileDiff = async (file: WorkingTreeFileItem | undefined, mode: "unstaged" | "staged" | "untracked") => {
          if (!file) {
            diffPane.innerHTML = `<div class="wb-diff-empty">请选择左侧文件查看 Diff 与代码块暂存。</div>`;
            return;
          }
          const mySeq = ++diffLoadSeq;
          const flags = {
            staged: file.staged,
            unstaged: file.unstaged,
            untracked: file.untracked
          };
          diffPane.innerHTML = renderWorkingTreeDiffHtml(null, mode, file.path, flags, true);
          try {
            const diffRes = await transport.invoke<{ data: WorkingTreeFileDiff }>("app_local_graph_op", {
              op: "worktree_diff",
              repositoryId: localState.repoId,
              repoPath: localState.resolvedPath,
              path: file.path,
              diffMode: mode
            });
            if (mySeq !== diffLoadSeq) return;
            diffPane.innerHTML = renderWorkingTreeDiffHtml(diffRes.data, mode, file.path, flags, false);

            diffPane.querySelectorAll<HTMLButtonElement>("[data-diff-tab]").forEach((tabBtn) => {
              tabBtn.addEventListener("click", () => {
                const nextTab = tabBtn.dataset.diffTab as "unstaged" | "staged" | undefined;
                if (!nextTab || nextTab === activeDiffTab) return;
                activeDiffTab = nextTab;
                void loadFileDiff(file, activeDiffTab);
              });
            });

            diffPane.querySelector<HTMLButtonElement>("[data-whole-file-action]")?.addEventListener("click", async (ev) => {
              if (hunkActionBusy) return;
              const btn = ev.currentTarget as HTMLButtonElement;
              const action = btn.dataset.wholeFileAction as "stage_file" | "unstage_file";
              hunkActionBusy = true;
              setDiffActionsDisabled(true);
              draftSummary = summaryInput.value;
              draftDesc = descInput.value;
              try {
                const actRes = await transport.invoke("app_git_action", {
                  path: localState.resolvedPath,
                  action,
                  filePath: file.path
                });
                if (actRes.local) ctx.renderLocalState(actRes.local, false);
                showToast(actRes.message || "已更新暂存区");
                await loadAndRender();
              } catch (err: any) {
                showToast(err?.message || String(err), true);
              } finally {
                hunkActionBusy = false;
                setDiffActionsDisabled(false);
              }
            });

            diffPane.querySelectorAll<HTMLButtonElement>("[data-hunk-action]").forEach((hBtn) => {
              hBtn.addEventListener("click", async () => {
                if (hunkActionBusy) return;
                const dir = hBtn.dataset.hunkAction as "stage" | "unstage";
                const hunkIndex = Number(hBtn.dataset.hunkIdx);
                hunkActionBusy = true;
                setDiffActionsDisabled(true);
                draftSummary = summaryInput.value;
                draftDesc = descInput.value;
                try {
                  const actRes = await transport.invoke("app_git_action", {
                    path: localState.resolvedPath,
                    action: dir === "stage" ? "stage_hunk" : "unstage_hunk",
                    filePath: file.path,
                    hunkIndex,
                    ...(diffRes.data.diffHash ? { diffHash: diffRes.data.diffHash } : {}),
                    ...(diffRes.data.hunks[hunkIndex]?.header
                      ? { expectedHeader: diffRes.data.hunks[hunkIndex].header }
                      : {})
                  });
                  if (actRes.local) ctx.renderLocalState(actRes.local, false);
                  showToast(actRes.message || "已更新代码块暂存状态");
                  await loadAndRender();
                } catch (err: any) {
                  showToast(err?.message || String(err), true);
                } finally {
                  hunkActionBusy = false;
                  setDiffActionsDisabled(false);
                }
              });
            });
          } catch (err: any) {
            if (mySeq !== diffLoadSeq) return;
            diffPane.innerHTML = `<div class="wb-diff-empty" style="color:var(--wb-danger);">读取 Diff 失败：${escapeHtml(err?.message || String(err))}</div>`;
          }
        };

        const syncSelectionUi = () => {
          countLabelEl.textContent = `已选 ${selected.size} / ${files.length} 个变更文件`;
          toggleAllEl.checked = files.length > 0 && selected.size === files.length;
          toggleAllEl.indeterminate = selected.size > 0 && selected.size < files.length;
        };

        summaryInput.addEventListener("input", () => {
          draftSummary = summaryInput.value;
        });
        descInput.addEventListener("input", () => {
          draftDesc = descInput.value;
        });

        toggleAllEl.addEventListener("change", () => {
          const checked = toggleAllEl.checked;
          selected.clear();
          modalBox.querySelectorAll<HTMLInputElement>("[data-file-idx]").forEach((cb) => {
            cb.checked = checked;
            if (checked) selected.add(Number(cb.dataset.fileIdx));
          });
          syncSelectionUi();
        });

        modalBox.querySelectorAll<HTMLInputElement>("[data-file-idx]").forEach((cb) => {
          cb.addEventListener("change", () => {
            const idx = Number(cb.dataset.fileIdx);
            if (cb.checked) selected.add(idx);
            else selected.delete(idx);
            syncSelectionUi();
          });
        });

        modalBox.querySelectorAll<HTMLButtonElement>("[data-preview-file-idx]").forEach((pBtn) => {
          pBtn.addEventListener("click", () => {
            const file = files[Number(pBtn.dataset.previewFileIdx)];
            if (!file) return;
            activeFilePath = file.path;
            activeDiffTab = file.untracked ? "untracked" : file.unstaged ? "unstaged" : "staged";
            modalBox.querySelectorAll(".wb-commit-file-row").forEach((row) => {
              row.classList.toggle("is-active", (row as HTMLElement).dataset.rowPath === file.path);
            });
            void loadFileDiff(file, activeDiffTab);
          });
        });

        modalBox.querySelectorAll<HTMLButtonElement>("[data-quick-stage-idx]").forEach((qBtn) => {
          qBtn.addEventListener("click", async () => {
            if (hunkActionBusy) return;
            const file = files[Number(qBtn.dataset.quickStageIdx)];
            const action = qBtn.dataset.quickAction as "stage_file" | "unstage_file";
            if (!file) return;
            hunkActionBusy = true;
            setDiffActionsDisabled(true);
            draftSummary = summaryInput.value;
            draftDesc = descInput.value;
            try {
              const actRes = await transport.invoke("app_git_action", {
                path: localState.resolvedPath,
                action,
                filePath: file.path
              });
              if (actRes.local) ctx.renderLocalState(actRes.local, false);
              showToast(actRes.message || "已更新暂存区");
              await loadAndRender();
            } catch (err: any) {
              showToast(err?.message || String(err), true);
            } finally {
              hunkActionBusy = false;
              setDiffActionsDisabled(false);
            }
          });
        });

        const executeCommit = async (andPush: boolean, stagedOnly = false) => {
          const summary = summaryInput.value.trim();
          const description = descInput.value.trim();
          if (!summary) {
            showToast("请输入提交摘要（Summary）", true);
            summaryInput.focus();
            return;
          }
          if (!stagedOnly && selected.size === 0) {
            showToast("请至少勾选一个要提交的文件", true);
            return;
          }

          const stageAll = !stagedOnly && selected.size === files.length;
          const selectedFiles: string[] = [];
          if (!stagedOnly && !stageAll) {
            const seen = new Set<string>();
            for (const idx of selected) {
              const f = files[idx];
              if (!f) continue;
              if (f.origPath && !seen.has(f.origPath)) {
                seen.add(f.origPath);
                selectedFiles.push(f.origPath);
              }
              if (!seen.has(f.path)) {
                seen.add(f.path);
                selectedFiles.push(f.path);
              }
            }
          }

          btnOnly.disabled = true;
          btnPush.disabled = true;
          if (btnStagedOnly) btnStagedOnly.disabled = true;
          if (andPush) btnPush.textContent = "提交中…";
          else if (stagedOnly && btnStagedOnly) btnStagedOnly.textContent = "提交中…";
          else btnOnly.textContent = "提交中…";

          const repoPath = localState.resolvedPath;
          let commitRes: any;
          try {
            commitRes = await transport.invoke("app_git_action", {
              path: repoPath,
              action: "commit",
              message: summary,
              ...(description ? { description } : {}),
              ...(stagedOnly ? { stagedOnly: true } : stageAll ? { stageAll: true } : { files: selectedFiles })
            });
            if (commitRes.recentPaths) ctx.populateRecentPaths(commitRes.recentPaths);
            if (commitRes.local) ctx.renderLocalState(commitRes.local, true);
            triggerStageRecoil(wbStage);
          } catch (err: any) {
            showToast(err?.message || String(err), true);
            btnOnly.disabled = false;
            btnPush.disabled = !canPushAfter;
            if (btnStagedOnly) {
              btnStagedOnly.disabled = false;
              btnStagedOnly.textContent = `仅提交已暂存 (${stagedCount})`;
            }
            btnOnly.textContent = "仅提交 (Commit)";
            btnPush.textContent = "提交并推送 (Commit & Push)";
            return;
          }

          if (!andPush) {
            closeModal();
            showToast(
              commitRes.commitSha
                ? `已提交 ${commitRes.commitSha}: ${summary}`
                : commitRes.message || "提交成功"
            );
            return;
          }

          btnPush.textContent = "推送中…";
          try {
            const pushRes = await transport.invoke("app_git_action", {
              path: repoPath,
              action: "push"
            });
            if (pushRes.recentPaths) ctx.populateRecentPaths(pushRes.recentPaths);
            if (pushRes.local) ctx.renderLocalState(pushRes.local, true);
            triggerStageRecoil(wbStage);
            closeModal();
            showToast(
              `提交${commitRes.commitSha ? ` (${commitRes.commitSha})` : ""}并推送成功：${pushRes.message || ""}`
            );
          } catch (err: any) {
            closeModal();
            showToast(
              `本地提交${commitRes.commitSha ? ` (${commitRes.commitSha})` : ""}已成功，但推送失败：${err?.message || String(err)}`,
              true
            );
          }
        };

        const onHotkey = (e: KeyboardEvent) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void executeCommit(false);
          }
        };
        summaryInput.addEventListener("keydown", onHotkey);
        descInput.addEventListener("keydown", onHotkey);

        modalBox.querySelector("#cm-close")?.addEventListener("click", closeModal);
        modalBox.querySelector("#cm-cancel")?.addEventListener("click", closeModal);
        modalBox.querySelector("#cm-refresh")?.addEventListener("click", () => {
          draftSummary = summaryInput.value;
          draftDesc = descInput.value;
          void loadAndRender();
        });
        btnStagedOnly?.addEventListener("click", () => void executeCommit(false, true));
        btnOnly.addEventListener("click", () => void executeCommit(false));
        btnPush.addEventListener("click", () => void executeCommit(true));

        if (activeFile) {
          void loadFileDiff(activeFile, activeDiffTab);
        }
        setTimeout(() => summaryInput.focus(), 30);
      } catch (err: any) {
        showToast(err?.message || String(err), true);
        closeModal();
      }
    };

    await loadAndRender();
  }

  function openPushModal(): void {
    const localState = ctx.getLocalState();
    if (!localState?.isGitRepo || !localState?.resolvedPath) return;
    const info = getPushTargetInfo(localState);
    if (info.error) {
      showToast(info.error, true);
      return;
    }

    const wt = localState.workingTree || { total: 0 };
    modalBackdrop.hidden = false;
    modalBox.className = "wb-modal";
    modalBox.innerHTML = `
      <div class="wb-modal-header">
        <span>推送到远程仓库 (git push)</span>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="pm-close">✕</button>
      </div>
      <div class="wb-modal-body" style="display:grid;gap:10px;">
        <div class="wb-push-summary">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <span style="font-weight:700;">${escapeHtml(info.branchName)} → ${escapeHtml(info.remoteName)}/${escapeHtml(info.branchName)}</span>
            <span class="wb-badge" style="${
              info.ahead > 0
                ? "color:var(--wb-accent);border-color:color-mix(in srgb,var(--wb-accent) 45%,transparent);background:color-mix(in srgb,var(--wb-accent) 14%,transparent);"
                : ""
            }">${
              info.needsUpstream
                ? "首次推送并建立上游跟踪"
                : info.ahead > 0
                  ? `领先远端 ${info.ahead} 个提交`
                  : "与远端已同步"
            }</span>
          </div>
          ${
            info.behind > 0
              ? `<div style="font-size:11px;color:var(--wb-warning);">远端领先本地 ${info.behind} 个提交，若被拒绝请先执行 Pull。</div>`
              : ""
          }
          <div class="wb-cmd-preview">$ ${escapeHtml(info.pushCmd)}</div>
        </div>
        ${
          wt.total > 0
            ? `<div class="wb-warn-banner">
                <span>当前工作区有 <strong>${wt.total}</strong> 个未提交改动（不会随本次 Push 推送）。</span>
                <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="pm-go-commit">去提交改动</button>
              </div>`
            : ""
        }
      </div>
      <div class="wb-modal-footer">
        <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="pm-cancel">取消</button>
        <button type="button" class="wb-btn wb-btn-secondary spring-btn" id="pm-open-term">在终端运行</button>
        <button type="button" class="wb-btn spring-btn" id="pm-confirm">确认推送 (Push)</button>
      </div>
    `;

    modalBox.querySelector("#pm-close")?.addEventListener("click", closeModal);
    modalBox.querySelector("#pm-cancel")?.addEventListener("click", closeModal);
    modalBox.querySelector("#pm-go-commit")?.addEventListener("click", () => {
      void openCommitModal();
    });
    modalBox.querySelector("#pm-open-term")?.addEventListener("click", () => {
      closeModal();
      void ctx.openSystemTerminal(info.pushCmd);
    });

    const btnConfirm = modalBox.querySelector<HTMLButtonElement>("#pm-confirm")!;
    btnConfirm.addEventListener("click", async () => {
      btnConfirm.disabled = true;
      btnConfirm.textContent = "推送中…";
      try {
        const res = await transport.invoke("app_git_action", {
          path: localState.resolvedPath,
          action: "push",
          target: info.branchName,
          remote: info.remoteName,
          setUpstream: info.needsUpstream
        });
        if (res.recentPaths) ctx.populateRecentPaths(res.recentPaths);
        if (res.local) ctx.renderLocalState(res.local, true);
        triggerStageRecoil(wbStage);
        closeModal();
        showToast(res.message || "推送成功");
      } catch (err: any) {
        btnConfirm.disabled = false;
        btnConfirm.textContent = "确认推送 (Push)";
        showToast(err?.message || String(err), true);
      }
    });
  }

  function openTokenModal(): void {
    modalBackdrop.hidden = false;
    modalBox.className = "wb-modal";
    modalBox.innerHTML = `
      <div class="wb-modal-header">
        <span>配置 GitHub Personal Access Token</span>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="tk-close">✕</button>
      </div>
      <div class="wb-modal-body" style="display:grid;gap:10px;">
        <p style="margin:0;color:var(--wb-muted);line-height:1.5;">
          公开仓库无需 Token 即可直接浏览（上限 60 次/小时）。若触发速率限制或需查看私有仓库，可在下方填入只读 PAT。
          默认只保存在内存里、<strong>不写入磁盘</strong>（关闭面板即失效）；插件也会自动复用系统中已有的凭据（<code>GITHUB_TOKEN</code> 环境变量、<code>gh</code> CLI、Git 凭据管理器）。留空保存可清除。
        </p>
        <input id="tk-input" class="wb-input" type="password" placeholder="ghp_... 或 github_pat_..." autocomplete="off" />
        <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;color:var(--wb-muted);">
          <input type="checkbox" id="tk-persist" />
          <span>记住到本机（写入 <code>secrets.json</code>，仅当前用户可读；不勾选则完全不落盘）</span>
        </label>
      </div>
      <div class="wb-modal-footer">
        <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="tk-cancel">取消</button>
        <button type="button" class="wb-btn spring-btn" id="tk-save">保存 Token</button>
      </div>
    `;

    modalBox.querySelector("#tk-close")?.addEventListener("click", closeModal);
    modalBox.querySelector("#tk-cancel")?.addEventListener("click", closeModal);
    modalBox.querySelector("#tk-save")?.addEventListener("click", async () => {
      const val = modalBox.querySelector<HTMLInputElement>("#tk-input")?.value || "";
      const persist = Boolean(modalBox.querySelector<HTMLInputElement>("#tk-persist")?.checked);
      closeModal();
      const res = await transport.invoke<{
        hasGithubToken?: boolean;
        tokenSource?: string;
        persisted?: boolean;
      }>("app_remote_github", { op: "save_token", token: val, persist });
      const sourceLabel: Record<string, string> = {
        session: "本次会话",
        env: "GITHUB_TOKEN 环境变量",
        secrets: "secrets.json",
        gh: "gh CLI",
        "credential-helper": "Git 凭据管理器"
      };
      if (val.trim()) {
        showToast(
          res?.persisted
            ? "已保存 Token 并写入 secrets.json（仅当前用户可读）"
            : "已保存 Token（仅本次会话有效，未写入磁盘）"
        );
      } else if (res?.hasGithubToken && res.tokenSource && res.tokenSource !== "none") {
        showToast(`已清除本插件保存的 Token；仍会自动使用：${sourceLabel[res.tokenSource] || res.tokenSource}`);
      } else {
        showToast("已清除 GitHub Token");
      }
      if (ctx.getActiveMode() === "remote") void ctx.loadRemoteView(true);
    });
  }

  return {
    openFolderBrowserModal,
    openNewBranchModal,
    openLocalRichDiffModal,
    openCommitModal,
    openPushModal,
    openTokenModal
  };
}
