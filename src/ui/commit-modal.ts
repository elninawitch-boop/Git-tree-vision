import type {
  WorkingTreeFileDiff,
  WorkingTreeFileItem,
  WorkingTreeStatusSnapshot
} from "../core/types";
import { mountAiDraftPanel } from "./ai-draft-panel";
import { escapeHtml } from "./render-github";
import { triggerStageRecoil } from "./tactile";
import type { Transport } from "./transport";
import { renderWorkingTreeDiffHtml } from "./worktree-diff-ui";

export interface CommitModalContext {
  transport: Transport;
  modalBackdrop: HTMLElement;
  modalBox: HTMLElement;
  wbStage: HTMLElement;
  btnGitCommit: HTMLButtonElement;
  btnStashPush: HTMLButtonElement;
  btnGitPull: HTMLButtonElement;
  btnGitPush: HTMLButtonElement;
  getLocalState: () => any;
  getCanSendMessage?: () => boolean;
  getCanSampleLlm?: () => boolean;
  showToast: (msg: string, isError?: boolean) => void;
  closeModal: () => void;
  populateRecentPaths: (paths: string[]) => void;
  renderLocalState: (local: any, mountGraphIfChanged?: boolean) => void;
}

export interface CommitModalController {
  open: () => Promise<void>;
  isOpen: () => boolean;
  close: () => void;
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

export function createCommitModalController(ctx: CommitModalContext): CommitModalController {
  const {
    transport,
    modalBackdrop,
    modalBox,
    wbStage,
    btnGitCommit,
    btnStashPush,
    btnGitPull,
    btnGitPush,
    showToast
  } = ctx;

  let isOpenFlag = false;
  let draftSummary = "";
  let draftDesc = "";
  let activeFilePath = "";
  let activeDiffTab: "unstaged" | "staged" | "untracked" = "unstaged";
  let diffLoadSeq = 0;
  let hunkActionBusy = false;
  let commitBusy = false;
  let aiExcludePatterns: string[] = [];
  let backdropObserver: MutationObserver | null = null;

  const onDocKeydown = (e: KeyboardEvent): void => {
    if (!isOpenFlag || e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (!commitBusy && !hunkActionBusy) {
      close();
    }
  };

  function cleanup(): void {
    isOpenFlag = false;
    diffLoadSeq += 1;
    hunkActionBusy = false;
    commitBusy = false;
    document.removeEventListener("keydown", onDocKeydown);
    if (backdropObserver) {
      backdropObserver.disconnect();
      backdropObserver = null;
    }
  }

  function close(): void {
    cleanup();
    ctx.closeModal();
  }

  const setDiffActionsDisabled = (disabled: boolean): void => {
    modalBox
      .querySelectorAll<HTMLButtonElement>(
        "[data-hunk-action], [data-whole-file-action], [data-quick-stage-idx], [data-diff-tab]"
      )
      .forEach((b) => {
        b.disabled = disabled;
      });
  };

  const renderLoading = (): void => {
    modalBox.innerHTML = `
      <div class="wb-modal-header">
        <span>提交改动 (git commit)</span>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="cm-close">✕</button>
      </div>
      <div class="wb-modal-body">
        <div style="padding:20px;text-align:center;color:var(--wb-muted);">正在扫描工作区文件变更…</div>
      </div>`;
    modalBox.querySelector("#cm-close")?.addEventListener("click", close);
  };

  async function open(): Promise<void> {
    const localState = ctx.getLocalState();
    if (!localState?.isGitRepo || !localState?.resolvedPath) return;

    cleanup();
    draftSummary = "";
    draftDesc = "";
    activeFilePath = "";
    activeDiffTab = "unstaged";
    isOpenFlag = true;

    modalBackdrop.hidden = false;
    modalBox.className = "wb-modal wide";

    backdropObserver = new MutationObserver(() => {
      if (modalBackdrop.hidden) {
        cleanup();
      }
    });
    backdropObserver.observe(modalBackdrop, { attributes: true, attributeFilter: ["hidden"] });
    document.addEventListener("keydown", onDocKeydown);

    const loadAndRender = async (): Promise<void> => {
      if (!isOpenFlag) return;
      renderLoading();
      try {
        const res = await transport.invoke<{ data: WorkingTreeStatusSnapshot }>("app_local_graph_op", {
          op: "status_files",
          repositoryId: localState.repoId,
          repoPath: localState.resolvedPath
        });
        if (!isOpenFlag) return;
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
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                    <span style="font-weight:600;font-size:12px;">提交摘要 (Summary) <span style="color:var(--wb-danger);">*</span></span>
                    <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="cm-ai-open-btn" ${files.length === 0 ? "disabled" : ""} title="手动预览脱敏 Diff 并生成 AI 风险摘要与提交草稿">✨ AI 草稿</button>
                  </div>
                  <input id="cm-summary" class="wb-input" type="text" placeholder="简要说明本次改动，如 feat: add push modal" value="${escapeHtml(draftSummary)}" />
                </label>
                <label class="wb-commit-desc-field">
                  <span style="font-weight:600;font-size:12px;">详细描述 (Description，可选)</span>
                  <textarea id="cm-desc" class="wb-textarea" placeholder="补充改动背景或细节…">${escapeHtml(draftDesc)}</textarea>
                </label>
                <div class="wb-commit-hint">提示：点击文件名可右侧预览 Diff 与按块暂存；按 <code>Ctrl+Enter</code> 可快速提交。</div>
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
        const btnAiOpen = modalBox.querySelector<HTMLButtonElement>("#cm-ai-open-btn");

        const loadFileDiff = async (
          file: WorkingTreeFileItem | undefined,
          mode: "unstaged" | "staged" | "untracked"
        ): Promise<void> => {
          if (!isOpenFlag) return;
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
            if (!isOpenFlag || mySeq !== diffLoadSeq) return;
            diffPane.innerHTML = renderWorkingTreeDiffHtml(diffRes.data, mode, file.path, flags, false);

            diffPane.querySelectorAll<HTMLButtonElement>("[data-diff-tab]").forEach((tabBtn) => {
              tabBtn.addEventListener("click", () => {
                if (hunkActionBusy || commitBusy) return;
                const nextTab = tabBtn.dataset.diffTab as "unstaged" | "staged" | undefined;
                if (!nextTab || nextTab === activeDiffTab) return;
                activeDiffTab = nextTab;
                void loadFileDiff(file, activeDiffTab);
              });
            });

            diffPane.querySelector<HTMLButtonElement>("[data-whole-file-action]")?.addEventListener("click", async (ev) => {
              if (hunkActionBusy || commitBusy) return;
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
                if (!isOpenFlag) return;
                if (actRes.local) ctx.renderLocalState(actRes.local, false);
                showToast(actRes.message || "已更新暂存区");
                await loadAndRender();
              } catch (err: any) {
                if (isOpenFlag) showToast(err?.message || String(err), true);
              } finally {
                hunkActionBusy = false;
                if (isOpenFlag) setDiffActionsDisabled(false);
              }
            });

            diffPane.querySelectorAll<HTMLButtonElement>("[data-hunk-action]").forEach((hBtn) => {
              hBtn.addEventListener("click", async () => {
                if (hunkActionBusy || commitBusy) return;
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
                  if (!isOpenFlag) return;
                  if (actRes.local) ctx.renderLocalState(actRes.local, false);
                  showToast(actRes.message || "已更新代码块暂存状态");
                  await loadAndRender();
                } catch (err: any) {
                  if (isOpenFlag) showToast(err?.message || String(err), true);
                } finally {
                  hunkActionBusy = false;
                  if (isOpenFlag) setDiffActionsDisabled(false);
                }
              });
            });
          } catch (err: any) {
            if (!isOpenFlag || mySeq !== diffLoadSeq) return;
            diffPane.innerHTML = `<div class="wb-diff-empty" style="color:var(--wb-danger);">读取 Diff 失败：${escapeHtml(err?.message || String(err))}</div>`;
          }
        };

        const syncSelectionUi = (): void => {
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
            if (hunkActionBusy || commitBusy) return;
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
            if (hunkActionBusy || commitBusy) return;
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
              if (!isOpenFlag) return;
              if (actRes.local) ctx.renderLocalState(actRes.local, false);
              showToast(actRes.message || "已更新暂存区");
              await loadAndRender();
            } catch (err: any) {
              if (isOpenFlag) showToast(err?.message || String(err), true);
            } finally {
              hunkActionBusy = false;
              if (isOpenFlag) setDiffActionsDisabled(false);
            }
          });
        });

        const executeCommit = async (andPush: boolean, stagedOnly = false): Promise<void> => {
          if (commitBusy || hunkActionBusy) return;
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

          commitBusy = true;
          btnOnly.disabled = true;
          btnPush.disabled = true;
          if (btnStagedOnly) btnStagedOnly.disabled = true;
          setDiffActionsDisabled(true);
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
            commitBusy = false;
            if (isOpenFlag) {
              showToast(err?.message || String(err), true);
              btnOnly.disabled = false;
              btnPush.disabled = !canPushAfter;
              if (btnStagedOnly) {
                btnStagedOnly.disabled = false;
                btnStagedOnly.textContent = `仅提交已暂存 (${stagedCount})`;
              }
              setDiffActionsDisabled(false);
              btnOnly.textContent = "仅提交 (Commit)";
              btnPush.textContent = "提交并推送 (Commit & Push)";
            }
            return;
          }

          if (!andPush) {
            close();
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
            close();
            showToast(
              `提交${commitRes.commitSha ? ` (${commitRes.commitSha})` : ""}并推送成功：${pushRes.message || ""}`
            );
          } catch (err: any) {
            close();
            showToast(
              `本地提交${commitRes.commitSha ? ` (${commitRes.commitSha})` : ""}已成功，但推送失败：${err?.message || String(err)}`,
              true
            );
          }
        };

        const onHotkey = (e: KeyboardEvent): void => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            void executeCommit(false);
          }
        };
        summaryInput.addEventListener("keydown", onHotkey);
        descInput.addEventListener("keydown", onHotkey);

        btnAiOpen?.addEventListener("click", () => {
          if (hunkActionBusy || commitBusy || files.length === 0) return;
          diffLoadSeq += 1;
          const selectedFiles: string[] = [];
          const seen = new Set<string>();
          for (const idx of selected) {
            const f = files[idx];
            if (!f) continue;
            if (!seen.has(f.path)) {
              seen.add(f.path);
              selectedFiles.push(f.path);
            }
          }
          void mountAiDraftPanel({
            container: diffPane,
            transport,
            repositoryId: localState.repoId,
            repoPath: localState.resolvedPath,
            hasStagedFiles: stagedCount > 0,
            selectedFiles,
            excludePatterns: aiExcludePatterns,
            onExcludePatternsChange: (next) => {
              aiExcludePatterns = next;
            },
            canSampleLlm: Boolean(ctx.getCanSampleLlm?.()),
            canSendMessage: Boolean(ctx.getCanSendMessage?.()),
            summaryInput,
            descInput,
            onDraftApplied: (draft) => {
              if (draft.summary) draftSummary = draft.summary;
              if (draft.description) draftDesc = draft.description;
            },
            onCloseToDiff: () => {
              if (activeFile) void loadFileDiff(activeFile, activeDiffTab);
              else diffPane.innerHTML = `<div class="wb-diff-empty">请选择左侧文件查看 Diff 与代码块暂存。</div>`;
            },
            showToast,
            isAlive: () => isOpenFlag
          });
        });

        modalBox.querySelector("#cm-close")?.addEventListener("click", close);
        modalBox.querySelector("#cm-cancel")?.addEventListener("click", close);
        modalBox.querySelector("#cm-refresh")?.addEventListener("click", () => {
          if (hunkActionBusy || commitBusy) return;
          draftSummary = summaryInput.value;
          draftDesc = descInput.value;
          void loadAndRender();
        });
        btnStagedOnly?.addEventListener("click", () => void executeCommit(false, true));
        btnOnly.addEventListener("click", () => void executeCommit(false));
        btnPush.addEventListener("click", () => void executeCommit(true));

        setTimeout(() => {
          if (isOpenFlag) summaryInput.focus();
        }, 30);
        if (activeFile) {
          await loadFileDiff(activeFile, activeDiffTab);
        }
      } catch (err: any) {
        if (isOpenFlag) {
          showToast(err?.message || String(err), true);
          close();
        }
      }
    };

    await loadAndRender();
  }

  return {
    open,
    isOpen: () => isOpenFlag,
    close
  };
}
