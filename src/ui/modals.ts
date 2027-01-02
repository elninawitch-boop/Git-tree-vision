import type { WorkingTreeFileItem, WorkingTreeStatusSnapshot } from "../core/types";
import {
  createCommitModalController,
  getStatusTagClass,
  type CommitModalContext,
  type CommitModalController
} from "./commit-modal";
import { cleanRefText } from "./graph-providers";
import { escapeHtml, renderRichCommitDiff } from "./render-github";
import { triggerStageRecoil } from "./tactile";
import type { Transport } from "./transport";

export {
  createCommitModalController,
  getStatusTagClass,
  type CommitModalContext,
  type CommitModalController,
  type WorkingTreeFileItem,
  type WorkingTreeStatusSnapshot
};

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
  getCanSendMessage?: () => boolean;
  getCanSampleLlm?: () => boolean;
  showToast: (msg: string, isError?: boolean) => void;
  closeModal: () => void;
  selectLocalPath: (targetPath: string, withRecoil?: boolean) => Promise<void>;
  runLocalGitAction: (action: string, extra?: Record<string, unknown>) => Promise<void>;
  populateRecentPaths: (paths: string[]) => void;
  renderLocalState: (local: any, mountGraphIfChanged?: boolean) => void;
  openSystemTerminal: (copyCommand?: string) => Promise<void>;
  loadRemoteView: (forceRefresh?: boolean) => Promise<void>;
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
    showToast,
    closeModal
  } = ctx;

  const commitModal = createCommitModalController(ctx);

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
      void commitModal.open();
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
    openCommitModal: commitModal.open,
    openPushModal,
    openTokenModal
  };
}
