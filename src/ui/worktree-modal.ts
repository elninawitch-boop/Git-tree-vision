import type { GitWorktreeItem } from "../core/types";
import { cleanRefText } from "./graph-providers";
import { escapeHtml, shortSha } from "./render-github";
import { triggerStageRecoil } from "./tactile";
import type { Transport } from "./transport";

export interface WorktreeModalContext {
  transport: Transport;
  modalBackdrop: HTMLElement;
  modalBox: HTMLElement;
  wbStage: HTMLElement;
  getLocalState: () => any;
  closeModal: () => void;
  showToast: (msg: string, isError?: boolean) => void;
  populateRecentPaths: (paths: string[]) => void;
  renderLocalState: (local: any, mountGraphIfChanged?: boolean) => void;
  selectLocalPath: (targetPath: string) => Promise<void>;
}

function suggestWorktreeDir(repoRoot: string, branchName: string): string {
  const sep = repoRoot.includes("\\") ? "\\" : "/";
  const parts = repoRoot.replace(/[\\/]+$/, "").split(/[\\/]/);
  const repoName = parts.pop() || "repo";
  const parent = parts.join(sep);
  const slug = branchName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (!slug) return "";
  return parent ? `${parent}${sep}${repoName}-${slug}` : `${repoName}-${slug}`;
}

export async function openWorktreeModal(ctx: WorktreeModalContext): Promise<void> {
  const localState = ctx.getLocalState();
  if (!localState?.isGitRepo || !localState?.resolvedPath) return;

  ctx.modalBackdrop.hidden = false;
  ctx.modalBox.className = "wb-modal wide";

  let pathTouched = false;

  const renderLoading = () => {
    ctx.modalBox.innerHTML = `
      <div class="wb-modal-header">
        <span>Git Worktree 管理</span>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="wt-close">✕</button>
      </div>
      <div class="wb-modal-body">
        <div style="padding:24px;text-align:center;color:var(--wb-muted);">正在读取 Worktree 列表…</div>
      </div>`;
    ctx.modalBox.querySelector("#wt-close")?.addEventListener("click", ctx.closeModal);
  };

  const loadAndRender = async () => {
    renderLoading();
    try {
      const res = await ctx.transport.invoke<{
        data: { repoRoot: string; worktrees: GitWorktreeItem[] };
      }>("app_local_graph_op", {
        op: "worktrees",
        repositoryId: localState.repoId,
        repoPath: localState.resolvedPath
      });
      const worktrees = res.data?.worktrees || [];
      const hasPrunable = worktrees.some((w) => w.prunable);

      ctx.modalBox.innerHTML = `
        <div class="wb-modal-header">
          <span>Git Worktree 管理 (${worktrees.length})</span>
          <div style="display:flex;gap:6px;align-items:center;">
            ${
              hasPrunable
                ? `<button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="wt-prune-btn">清理无效记录 (prune)</button>`
                : ""
            }
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="wt-refresh-btn">刷新</button>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="wt-close">✕</button>
          </div>
        </div>
        <div class="wb-modal-body" style="display:grid;gap:14px;">
          <div class="wb-wt-list">
            ${
              worktrees.length === 0
                ? `<div style="padding:16px;text-align:center;color:var(--wb-muted);">未检测到 Worktree。</div>`
                : worktrees
                    .map((wt, idx) => {
                      const badges: string[] = [];
                      if (wt.isMain) badges.push(`<span class="wb-badge">主工作区</span>`);
                      if (wt.isCurrent) badges.push(`<span class="wb-badge wb-badge-accent">当前</span>`);
                      if (wt.detached) badges.push(`<span class="wb-badge">游离 HEAD</span>`);
                      if (wt.locked) badges.push(`<span class="wb-badge wb-badge-warn" title="${escapeHtml(wt.lockReason || "")}">已锁定</span>`);
                      if (wt.prunable) badges.push(`<span class="wb-badge wb-badge-danger" title="${escapeHtml(wt.pruneReason || "")}">可清理</span>`);
                      return `
                        <div class="wb-wt-item ${wt.isCurrent ? "is-current" : ""}">
                          <div class="wb-wt-info">
                            <div class="wb-wt-title-row">
                              <strong>${escapeHtml(wt.branch || (wt.detached ? `DETACHED@${shortSha(wt.headSha)}` : wt.path))}</strong>
                              <code class="wb-sha-pill">${escapeHtml(shortSha(wt.headSha))}</code>
                              ${badges.join("")}
                            </div>
                            <div class="wb-wt-path" title="${escapeHtml(wt.path)}">${escapeHtml(wt.path)}</div>
                          </div>
                          <div class="wb-wt-actions">
                            ${
                              !wt.isCurrent && !wt.bare
                                ? `<button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" data-wt-open="${idx}">切换打开</button>`
                                : ""
                            }
                            ${
                              !wt.isMain && !wt.isCurrent
                                ? `<button type="button" class="wb-btn wb-btn-danger wb-btn-xs spring-btn" data-wt-remove="${idx}">移除</button>`
                                : ""
                            }
                          </div>
                        </div>`;
                    })
                    .join("")
            }
          </div>

          <div class="wb-wt-form">
            <div style="font-weight:700;font-size:12px;">创建新 Worktree</div>
            <div class="wb-wt-form-grid">
              <label style="display:grid;gap:4px;">
                <span style="font-size:11px;color:var(--wb-muted);">分支名称</span>
                <input id="wt-branch" class="wb-input" type="text" placeholder="例如 feat/parallel-ui" />
              </label>
              <label style="display:grid;gap:4px;">
                <span style="font-size:11px;color:var(--wb-muted);">起点引用（可选，默认 HEAD）</span>
                <input id="wt-start" class="wb-input" type="text" placeholder="如 main 或 commit SHA" />
              </label>
            </div>
            <label style="display:grid;gap:4px;">
              <span style="font-size:11px;color:var(--wb-muted);">目标目录路径（支持相对仓库父目录）</span>
              <input id="wt-path" class="wb-input" type="text" placeholder="自动根据分支名生成同级目录" spellcheck="false" />
            </label>
            <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
              <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:12px;">
                <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;">
                  <input type="checkbox" id="wt-create-branch" checked />
                  <span>新建分支 (-b)</span>
                </label>
                <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;">
                  <input type="checkbox" id="wt-switch-after" checked />
                  <span>创建后立即切换打开</span>
                </label>
              </div>
              <button type="button" class="wb-btn spring-btn" id="wt-create-btn">创建 Worktree</button>
            </div>
          </div>
        </div>
        <div class="wb-modal-footer">
          <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="wt-cancel">关闭</button>
        </div>
      `;

      ctx.modalBox.querySelector("#wt-close")?.addEventListener("click", ctx.closeModal);
      ctx.modalBox.querySelector("#wt-cancel")?.addEventListener("click", ctx.closeModal);
      ctx.modalBox.querySelector("#wt-refresh-btn")?.addEventListener("click", () => void loadAndRender());

      ctx.modalBox.querySelector("#wt-prune-btn")?.addEventListener("click", async () => {
        try {
          const pruneRes = await ctx.transport.invoke("app_git_action", {
            path: localState.resolvedPath,
            action: "worktree_prune"
          });
          if (pruneRes.local) ctx.renderLocalState(pruneRes.local, false);
          ctx.showToast(pruneRes.message || "清理完成");
          await loadAndRender();
        } catch (err: any) {
          ctx.showToast(err?.message || String(err), true);
        }
      });

      ctx.modalBox.querySelectorAll<HTMLButtonElement>("[data-wt-open]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const wt = worktrees[Number(btn.dataset.wtOpen)];
          if (!wt) return;
          ctx.closeModal();
          await ctx.selectLocalPath(wt.path);
        });
      });

      ctx.modalBox.querySelectorAll<HTMLButtonElement>("[data-wt-remove]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const wt = worktrees[Number(btn.dataset.wtRemove)];
          if (!wt) return;
          btn.disabled = true;
          try {
            const rmRes = await ctx.transport.invoke("app_git_action", {
              path: localState.resolvedPath,
              action: "worktree_remove",
              worktreePath: wt.path
            });
            if (rmRes.recentPaths) ctx.populateRecentPaths(rmRes.recentPaths);
            if (rmRes.local) ctx.renderLocalState(rmRes.local, false);
            triggerStageRecoil(ctx.wbStage);
            ctx.showToast(rmRes.message || "已移除 Worktree");
            await loadAndRender();
          } catch (err: any) {
            const msg = err?.message || String(err);
            btn.disabled = false;
            if (/contains modified or untracked files|--force/i.test(msg)) {
              const forceConfirmed = window.confirm(
                `Worktree「${wt.path}」包含未提交改动或未跟踪文件。\n确定要强制移除吗（改动会丢失）？`
              );
              if (forceConfirmed) {
                try {
                  const rmRes = await ctx.transport.invoke("app_git_action", {
                    path: localState.resolvedPath,
                    action: "worktree_remove",
                    worktreePath: wt.path,
                    force: true
                  });
                  if (rmRes.local) ctx.renderLocalState(rmRes.local, false);
                  ctx.showToast(rmRes.message || "已强制移除 Worktree");
                  await loadAndRender();
                } catch (forceErr: any) {
                  ctx.showToast(forceErr?.message || String(forceErr), true);
                }
              }
            } else {
              ctx.showToast(msg, true);
            }
          }
        });
      });

      const branchInput = ctx.modalBox.querySelector<HTMLInputElement>("#wt-branch")!;
      const startInput = ctx.modalBox.querySelector<HTMLInputElement>("#wt-start")!;
      const pathInput = ctx.modalBox.querySelector<HTMLInputElement>("#wt-path")!;
      const createBranchCb = ctx.modalBox.querySelector<HTMLInputElement>("#wt-create-branch")!;
      const switchAfterCb = ctx.modalBox.querySelector<HTMLInputElement>("#wt-switch-after")!;
      const createBtn = ctx.modalBox.querySelector<HTMLButtonElement>("#wt-create-btn")!;

      pathInput.addEventListener("input", () => {
        pathTouched = pathInput.value.trim().length > 0;
      });
      branchInput.addEventListener("input", () => {
        if (!pathTouched) {
          pathInput.value = suggestWorktreeDir(localState.resolvedPath, branchInput.value);
        }
      });

      createBtn.addEventListener("click", async () => {
        const target = cleanRefText(branchInput.value);
        const startPoint = cleanRefText(startInput.value);
        const worktreePath = pathInput.value.trim();
        const createBranch = createBranchCb.checked;
        if (!worktreePath) {
          ctx.showToast("请输入目标 Worktree 目录路径", true);
          pathInput.focus();
          return;
        }
        if (createBranch && !target) {
          ctx.showToast("新建分支模式下请输入分支名称", true);
          branchInput.focus();
          return;
        }
        createBtn.disabled = true;
        createBtn.textContent = "创建中…";
        try {
          const addRes = await ctx.transport.invoke("app_git_action", {
            path: localState.resolvedPath,
            action: "worktree_add",
            worktreePath,
            ...(target ? { target } : {}),
            createBranch,
            ...(startPoint ? { startPoint } : {})
          });
          if (addRes.recentPaths) ctx.populateRecentPaths(addRes.recentPaths);
          if (addRes.local) ctx.renderLocalState(addRes.local, true);
          triggerStageRecoil(ctx.wbStage);
          ctx.showToast(addRes.message || "已创建 Worktree");
          if (switchAfterCb.checked && addRes.worktreePath) {
            ctx.closeModal();
            await ctx.selectLocalPath(addRes.worktreePath);
          } else {
            pathTouched = false;
            await loadAndRender();
          }
        } catch (err: any) {
          createBtn.disabled = false;
          createBtn.textContent = "创建 Worktree";
          ctx.showToast(err?.message || String(err), true);
        }
      });
    } catch (err: any) {
      ctx.showToast(err?.message || String(err), true);
      ctx.closeModal();
    }
  };

  await loadAndRender();
}
