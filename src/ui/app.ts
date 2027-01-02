import "@web-git-graph/web/register";
import type { WebGitGraphElement } from "@web-git-graph/web";
import type { GitGraphCommit } from "@web-git-graph/protocol";
import { createTransport, type Transport } from "./transport";

import "./styles.css";
import { createBranchPickerController } from "./branch-picker-ui";
import { openCommitSearchModal } from "./commit-search-modal";
import { createGraphContextMenuController } from "./graph-context-menu";
import { createRepoAutoSyncController } from "./repo-sync";
import {
  InteractiveGitCanvas,
  type CanvasActionPayload,
  type CanvasInProgress
} from "./canvas";
import {
  cleanRefText,
  TransportLocalGitGraphProvider
} from "./graph-providers";
import { createWorkbenchModals } from "./modals";
import { createRemoteViewController } from "./remote-view";
import { openWorktreeModal } from "./worktree-modal";
import { escapeHtml, shortSha } from "./render-github";
import {
  installDocumentSpringDelegation,
  isHapticEnabled,
  setHapticEnabled,
  triggerForceFeedback,
  triggerStageRecoil
} from "./tactile";

/* ==========================================================
   HOST-AGNOSTIC TRANSPORT
   ========================================================== */
const transport: Transport = createTransport();

/* ==========================================================
   UI STATE & DOM REFERENCES
   ========================================================== */
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const tabLocal = $<HTMLButtonElement>("tab-local");
const tabRemote = $<HTMLButtonElement>("tab-remote");
const localPathBar = $("local-path-bar");
const remotePathBar = $("remote-path-bar");
const localPathInput = $<HTMLInputElement>("local-path-input");
const remoteRepoInput = $<HTMLInputElement>("remote-repo-input");
const recentLocalSelect = $<HTMLSelectElement>("recent-local-select");
const recentRemoteSelect = $<HTMLSelectElement>("recent-remote-select");

const localOpsBar = $("local-ops-bar");
const branchPillsStrip = $("branch-pills-strip");
const branchPickerPopover = $("branch-picker-popover");
const btnRemoteBranches = $<HTMLButtonElement>("btn-remote-branches");
const btnNewBranch = $<HTMLButtonElement>("btn-new-branch");
const btnGitCommit = $<HTMLButtonElement>("btn-git-commit");
const btnStashPush = $<HTMLButtonElement>("btn-stash-push");
const btnStashPop = $<HTMLButtonElement>("btn-stash-pop");
const btnGitFetch = $<HTMLButtonElement>("btn-git-fetch");
const btnGitPull = $<HTMLButtonElement>("btn-git-pull");
const btnGitPush = $<HTMLButtonElement>("btn-git-push");
const btnCommitSearch = $<HTMLButtonElement>("btn-commit-search");
const btnWorktrees = $<HTMLButtonElement>("btn-worktrees");
const btnToggleTerminal = $<HTMLButtonElement>("btn-toggle-terminal");
const btnJumpRemote = $<HTMLButtonElement>("btn-jump-remote");

const remoteOpsBar = $("remote-ops-bar");
const remoteDiffControls = $("remote-diff-controls");
const diffBaseInput = $<HTMLInputElement>("diff-base-input");
const diffHeadInput = $<HTMLInputElement>("diff-head-input");

const toastBar = $("toast-bar");
const wbStage = $("wb-stage");
const localEmptyView = $("local-empty-view");
const localGraphWrap = $("local-graph-wrap");
const localCanvasWrap = $("local-canvas-wrap");
const remoteGraphWrap = $("remote-graph-wrap");
const remoteCommitsWrap = $("remote-commits-wrap");
const remoteDiffWrap = $("remote-diff-wrap");

const localGraphEl = $<WebGitGraphElement>("local-git-graph");
const remoteGraphEl = $<WebGitGraphElement>("remote-git-graph");

const selectionFooter = $("selection-footer");
const selSha = $("sel-sha");
const selTitle = $("sel-title");
const btnSelRichDiff = $<HTMLButtonElement>("btn-sel-rich-diff");
const btnSelCheckout = $<HTMLButtonElement>("btn-sel-checkout");
const btnSelBranch = $<HTMLButtonElement>("btn-sel-branch");
const btnSelContext = $<HTMLButtonElement>("btn-sel-context");
const btnSelAsk = $<HTMLButtonElement>("btn-sel-ask");

const ctxMenu = $("ctx-menu");
const modalBackdrop = $("modal-backdrop");
const modalBox = $("modal-box");

let currentTheme: "dark" | "light" = "dark";
let userOverrodeTheme = false;
let activeMode: "local" | "remote" = "local";
let localSubView: "graph" | "canvas" = "graph";
let remoteSubView: "graph" | "commits" | "diff" = "graph";

let localState: any = null;
let currentLocalRepoId: string | undefined;
let activeRemoteSlug = "GIS-Info/web-git-graph";

let selectedCommit: GitGraphCommit | null = null;
let canSendMessage = false;
let canSampleLlm = false;
let canUpdateContext = false;
let canOpenHostFile = false;

let toastTimer: ReturnType<typeof setTimeout> | null = null;

function showToast(msg: string, isError = false): void {
  if (toastTimer) clearTimeout(toastTimer);
  if (isError) triggerForceFeedback("error");
  toastBar.className = isError ? "wb-toast error" : "wb-toast";
  toastBar.innerHTML = `<span>${escapeHtml(msg)}</span><button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="toast-close">✕</button>`;
  toastBar.hidden = false;
  toastBar.querySelector("#toast-close")?.addEventListener("click", () => {
    toastBar.hidden = true;
  });
  if (!isError) {
    toastTimer = setTimeout(() => {
      toastBar.hidden = true;
    }, 4200);
  }
}

function applyPureBlackOrWhiteTheme(theme: "dark" | "light"): void {
  currentTheme = theme;
  transport.applyTheme(theme);
  if (theme === "dark") {
    document.body.classList.add("dark");
  } else {
    document.body.classList.remove("dark");
  }
  localGraphEl.theme = theme;
  remoteGraphEl.theme = theme;
  localCanvas?.setThemeChanged();
  const toggleBtn = $("btn-toggle-bg");
  if (toggleBtn) {
    toggleBtn.textContent = theme === "dark" ? "☾ 纯黑" : "☀ 纯白";
  }
}

/* ==========================================================
   RECENT SELECTS & MODE SWITCHING
   ========================================================== */
function populateRecentPaths(paths: string[]): void {
  recentLocalSelect.innerHTML = `<option value="">最近仓库 (${paths.length})…</option>` +
    paths
      .map((p) => {
        const label = p.split(/[\\/]/).filter(Boolean).pop() || p;
        return `<option value="${escapeHtml(p)}">${escapeHtml(label)} — ${escapeHtml(p)}</option>`;
      })
      .join("");
}

function populateRecentRemotes(remotes: string[]): void {
  recentRemoteSelect.innerHTML = `<option value="">常用/最近…</option>` +
    remotes.map((r) => `<option value="${escapeHtml(r)}">${escapeHtml(r)}</option>`).join("");
}

function syncLayoutVisibility(): void {
  const isLocal = activeMode === "local";
  tabLocal.classList.toggle("active", isLocal);
  tabLocal.setAttribute("aria-selected", String(isLocal));
  tabRemote.classList.toggle("active", !isLocal);
  tabRemote.setAttribute("aria-selected", String(!isLocal));

  localPathBar.hidden = !isLocal;
  remotePathBar.hidden = isLocal;

  if (isLocal) {
    remoteOpsBar.hidden = true;
    remoteGraphWrap.hidden = true;
    remoteCommitsWrap.hidden = true;
    remoteDiffWrap.hidden = true;

    const isRepo = Boolean(localState?.isGitRepo);
    localOpsBar.hidden = !isRepo;
    localGraphWrap.hidden = !isRepo || localSubView !== "graph";
    localCanvasWrap.hidden = !isRepo || localSubView !== "canvas";
    localEmptyView.hidden = isRepo;

    document.querySelectorAll<HTMLButtonElement>(".wb-subtab[data-local-view]").forEach((b) => {
      b.classList.toggle("active", b.dataset.localView === localSubView);
    });

    btnSelCheckout.hidden = !isRepo;
    btnSelBranch.hidden = !isRepo;
  } else {
    localOpsBar.hidden = true;
    localEmptyView.hidden = true;
    localGraphWrap.hidden = true;
    localCanvasWrap.hidden = true;
    remoteOpsBar.hidden = false;

    remoteDiffControls.hidden = remoteSubView !== "diff";
    remoteGraphWrap.hidden = remoteSubView !== "graph";
    remoteCommitsWrap.hidden = remoteSubView !== "commits";
    remoteDiffWrap.hidden = remoteSubView !== "diff";

    document.querySelectorAll<HTMLButtonElement>(".wb-subtab[data-remote-view]").forEach((b) => {
      b.classList.toggle("active", b.dataset.remoteView === remoteSubView);
    });

    btnSelCheckout.hidden = true;
    btnSelBranch.hidden = true;
  }
}

/* ==========================================================
   LOCAL REPOSITORY RENDERING & GIT OPERATIONS
   ========================================================== */
function renderLocalState(local: any, mountGraphIfChanged = true): void {
  localState = local;
  localPathInput.value = local?.resolvedPath || local?.requestedPath || "";

  if (!local?.isGitRepo) {
    repoSync.setLastKnownVersion("");
    currentLocalRepoId = undefined;
    selectionFooter.hidden = true;
    renderNonGitEmptyState(local);
    syncLayoutVisibility();
    return;
  }
  if (typeof local.repoVersion === "string" && local.repoVersion) {
    repoSync.setLastKnownVersion(local.repoVersion);
  }

  // Render interactive Spring Branch Pills (compact searchable picker when > 6 local branches)
  const { compactBar, html: pillsHtml } = branchPicker.renderLocalBarHtml(local);
  branchPillsStrip.innerHTML = pillsHtml;

  branchPillsStrip.querySelectorAll<HTMLButtonElement>("[data-checkout-branch]").forEach((pill) => {
    pill.addEventListener("click", () => {
      const target = pill.dataset.checkoutBranch;
      if (!target || target === localState?.currentBranch) return;
      branchPicker.close(false);
      void runLocalGitAction("checkout", { target });
    });
  });

  branchPicker.bindTrigger();

  // Remote branches button (merged into the searchable picker in compact mode)
  const remBranches: Array<{ name: string; sha: string }> = local.remoteBranches || [];
  btnRemoteBranches.hidden = compactBar || remBranches.length === 0;
  if (remBranches.length > 0) {
    btnRemoteBranches.textContent = `远程分支 (${remBranches.length}) ▾`;
  }
  branchPicker.refreshIfOpen();

  // Working tree, commit, pull, push & stash status
  const wt = local.workingTree || { total: 0, stashCount: 0 };
  btnGitCommit.textContent = wt.total > 0 ? `提交 (${wt.total})` : "提交";
  btnGitCommit.classList.toggle("wb-btn-commit-dirty", wt.total > 0);
  btnStashPush.hidden = wt.total === 0;
  btnStashPop.hidden = (wt.stashCount || 0) === 0;
  if (wt.stashCount > 0) {
    btnStashPop.textContent = `恢复 Stash (${wt.stashCount})`;
  }

  const currentBranchItem = (local.localBranches || []).find((b: any) => b.isCurrent || b.name === local.currentBranch);
  const ahead = currentBranchItem?.ahead ?? 0;
  const behind = currentBranchItem?.behind ?? 0;
  const upstream = currentBranchItem?.upstream;
  const remotesCount = (local.remotes || []).length;

  btnGitPull.textContent = behind > 0 ? `Pull ↓${behind}` : "Pull";

  if (ahead > 0) {
    btnGitPush.textContent = `Push ↑${ahead}`;
    btnGitPush.classList.add("wb-btn-push-ready");
  } else if (!upstream && remotesCount > 0 && local.headSha) {
    btnGitPush.textContent = "Push (首次)";
    btnGitPush.classList.add("wb-btn-push-ready");
  } else {
    btnGitPush.textContent = "Push";
    btnGitPush.classList.remove("wb-btn-push-ready");
  }

  const wtCount = Number(local.worktreeCount || 1);
  btnWorktrees.textContent = wtCount > 1 ? `Worktree (${wtCount})` : "Worktree";

  // Detected GitHub remote quick jump
  const ghRemote = (local.remotes || []).find((r: any) => r.githubSlug);
  btnJumpRemote.hidden = !ghRemote;
  if (ghRemote) {
    btnJumpRemote.textContent = `GitHub: ${ghRemote.githubSlug} ↗`;
    btnJumpRemote.onclick = () => {
      activeRemoteSlug = ghRemote.githubSlug;
      remoteRepoInput.value = activeRemoteSlug;
      void switchMode("remote", true);
    };
  }

  syncLayoutVisibility();

  if (mountGraphIfChanged && local.repoId) {
    if (currentLocalRepoId !== local.repoId || !localGraphEl.provider) {
      currentLocalRepoId = local.repoId;
      localGraphEl.provider = new TransportLocalGitGraphProvider(transport, local.repoId, local.resolvedPath);
    } else {
      localGraphEl.refresh();
    }
  }
  if (activeMode === "local" && localSubView === "canvas" && local.repoId) {
    void loadLocalCanvasData();
  }
}

const localCanvas = new InteractiveGitCanvas(localCanvasWrap, {
  onSelectCommit: (commit) => {
    selectedCommit = {
      oid: commit.oid,
      parents: commit.parents,
      message: commit.subject,
      kind: "commit",
      author: { name: commit.authorName, email: commit.authorEmail },
      authoredAt: commit.authoredAt,
      committedAt: commit.committedAt
    };
    selSha.textContent = shortSha(commit.oid);
    selTitle.textContent = commit.subject || "(无提交说明)";
    btnSelContext.hidden = !canUpdateContext;
    btnSelAsk.hidden = !canSendMessage;
    selectionFooter.hidden = false;
  },
  onExecuteAction: async (payload: CanvasActionPayload) => {
    const { action, ...rest } = payload;
    await runLocalGitAction(action, rest);
  },
  onOpenNewBranchModal: (startPoint) => {
    openNewBranchModal(startPoint);
  },
  canAskAiConflict: () => canSendMessage,
  onAskAiConflict: (inProgress: CanvasInProgress) => {
    const files = inProgress.conflictedFiles.join(", ") || "(请在工作区检查冲突状态)";
    if (canSendMessage) {
      void transport.sendMessage(
        `我在仓库 ${localState?.resolvedPath || ""} 执行 ${inProgress.kind || "git"} 时遇到了代码冲突，冲突文件：${files}。请帮我查看并解决这些冲突，完成后我再点击「继续完成」。`
      );
    } else {
      showToast("当前独立网页模式未连接 AI 对话，请在终端或编辑器中解决冲突后点击「继续完成」。", true);
    }
  },
  onShowBranchMenu: (branchName, clientX, clientY) => {
    graphCtxMenu.openBranchContextMenu(branchName, false, false, clientX, clientY);
  },
  onOpenModal: (html, bind) => {
    modalBackdrop.hidden = false;
    modalBox.className = "wb-modal";
    modalBox.innerHTML = html;
    bind(modalBox, closeModal);
  },
  onCompareCommits: (baseSha, headSha) => {
    void openLocalRichDiffModal(headSha, baseSha);
  },
  onOpenCommitSearch: (initialText) => {
    openCommitSearchModal(commitSearchCtx, initialText || "");
  },
  onShowToast: showToast
});

async function openSystemTerminal(copyCommand?: string): Promise<void> {
  const cwd = localState?.resolvedPath || localState?.requestedPath || localPathInput.value.trim();
  if (!cwd) {
    showToast("请先选择或输入本地工作区路径", true);
    return;
  }
  if (copyCommand) {
    try {
      await navigator.clipboard?.writeText(copyCommand);
    } catch {
      // ignore clipboard permission issues
    }
  }
  try {
    const res = await transport.openExternalTerminal(cwd);
    if (copyCommand) {
      showToast(`已打开 PowerShell（已复制命令 ${copyCommand}，右键粘贴即可执行）`);
    } else {
      showToast(res?.message || `已在 PowerShell 终端打开: ${cwd}`);
    }
  } catch (err: any) {
    showToast(`打开 PowerShell 终端失败：${err?.message || String(err)}`, true);
  }
}

async function loadLocalCanvasData(): Promise<void> {
  if (!localState?.isGitRepo || !localState?.repoId) return;
  try {
    await localCanvas.loadFromTransport(transport, localState.repoId, localState.resolvedPath);
  } catch (err: any) {
    showToast(err?.message || String(err), true);
  }
}

function renderNonGitEmptyState(local: any): void {
  const pathStr = local?.resolvedPath || local?.requestedPath || "";
  const exists = local?.exists !== false;
  const children: Array<{ name: string; path: string }> = local?.childGitRepos || [];

  localEmptyView.innerHTML = `
    <div class="wb-empty-card">
      <h2>${exists ? "当前目录尚未初始化 Git 仓库" : "目录不存在或无法访问"}</h2>
      <p>当前路径：<code>${escapeHtml(pathStr)}</code><br/>
      ${
        exists
          ? "你可以点击上方「浏览…」自由切换到任意本地项目路径，或者直接点击下方发现的子仓库。"
          : escapeHtml(local?.error || "请检查路径拼写或浏览选择有效文件夹。")
      }</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" id="empty-browse-btn" class="wb-btn spring-btn">浏览选择本地目录…</button>
        ${exists ? `<button type="button" id="empty-init-btn" class="wb-btn wb-btn-secondary spring-btn">在此目录执行 git init</button>` : ""}
        <button type="button" id="empty-terminal-btn" class="wb-btn wb-btn-ghost spring-btn">&gt;_ 打开终端</button>
        <button type="button" id="empty-remote-btn" class="wb-btn wb-btn-ghost spring-btn">切换到远程 GitHub 视图 →</button>
      </div>
      ${
        children.length > 0
          ? `<div style="margin-top:16px;">
              <div style="font-weight:600;margin-bottom:6px;">在此文件夹下发现 ${children.length} 个 Git 仓库：</div>
              <div class="wb-repo-grid">
                ${children
                  .map(
                    (c) => `
                  <button type="button" class="wb-repo-item spring-btn" data-open-child="${escapeHtml(c.path)}">
                    <div>
                      <div style="font-weight:600;">${escapeHtml(c.name)}</div>
                      <div style="font-size:11px;color:var(--wb-muted);">${escapeHtml(c.path)}</div>
                    </div>
                    <span class="wb-git-tag">GIT</span>
                  </button>`
                  )
                  .join("")}
              </div>
            </div>`
          : ""
      }
    </div>
  `;

  localEmptyView.querySelector("#empty-browse-btn")?.addEventListener("click", () => {
    void openFolderBrowserModal(exists ? pathStr : undefined);
  });

  localEmptyView.querySelector("#empty-init-btn")?.addEventListener("click", () => {
    void runLocalGitAction("init", {}, pathStr);
  });

  localEmptyView.querySelector("#empty-terminal-btn")?.addEventListener("click", () => {
    void openSystemTerminal();
  });

  localEmptyView.querySelector("#empty-remote-btn")?.addEventListener("click", () => {
    void switchMode("remote", true);
  });

  localEmptyView.querySelectorAll<HTMLButtonElement>("[data-open-child]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = btn.dataset.openChild;
      if (p) void selectLocalPath(p);
    });
  });
}

async function selectLocalPath(targetPath: string, withRecoil = true): Promise<void> {
  const trimmed = targetPath.trim();
  if (!trimmed) return;
  try {
    const res = await transport.invoke("app_select_local_repo", { path: trimmed });
    if (res.recentPaths) populateRecentPaths(res.recentPaths);
    if (res.recentRemotes) populateRecentRemotes(res.recentRemotes);
    activeMode = "local";
    selectedCommit = null;
    selectionFooter.hidden = true;
    renderLocalState(res.local, true);
    if (withRecoil) triggerStageRecoil(wbStage);
  } catch (err: any) {
    showToast(err?.message || String(err), true);
  }
}

async function runLocalGitAction(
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
    | "fetch"
    | "pull"
    | "stash_push"
    | "stash_pop"
    | "init",
  opts: {
    target?: string;
    startPoint?: string;
    intoBranch?: string;
    noFf?: boolean;
    createTracking?: boolean;
    force?: boolean;
    message?: string;
  } = {},
  explicitPath?: string
): Promise<void> {
  const repoPath = explicitPath || localState?.resolvedPath;
  if (!repoPath) return;
  const sanitizedOpts = {
    ...opts,
    ...(opts.target !== undefined ? { target: cleanRefText(opts.target) } : {}),
    ...(opts.startPoint !== undefined ? { startPoint: cleanRefText(opts.startPoint) } : {}),
    ...(opts.intoBranch !== undefined ? { intoBranch: cleanRefText(opts.intoBranch) } : {})
  };
  try {
    const res = await transport.invoke("app_git_action", {
      path: repoPath,
      action,
      ...sanitizedOpts
    });
    if (res.recentPaths) populateRecentPaths(res.recentPaths);
    if (res.local) {
      renderLocalState(res.local, true);
    }
    triggerStageRecoil(wbStage);
    showToast(res.message || "操作已完成", Boolean(res.conflict));
  } catch (err: any) {
    showToast(err?.message || String(err), true);
  }
}

/* ==========================================================
   REMOTE GITHUB EXPLORER (WEB-GIT-GRAPH + APIGENE/MCP-APPS)
   ========================================================== */
const remoteView = createRemoteViewController({
  transport,
  remoteGraphEl,
  remoteCommitsWrap,
  remoteDiffWrap,
  remoteRepoInput,
  diffBaseInput,
  diffHeadInput,
  wbStage,
  getActiveRemoteSlug: () => activeRemoteSlug,
  setActiveRemoteSlug: (slug) => {
    activeRemoteSlug = slug;
  },
  getRemoteSubView: () => remoteSubView,
  setRemoteSubView: (view) => {
    remoteSubView = view;
  },
  getCanSendMessage: () => canSendMessage,
  syncLayoutVisibility,
  populateRecentRemotes,
  showToast
});

async function switchMode(mode: "local" | "remote", triggerLoad = true): Promise<void> {
  activeMode = mode;
  selectedCommit = null;
  selectionFooter.hidden = true;
  syncLayoutVisibility();
  triggerStageRecoil(wbStage);
  if (mode === "local") {
    if (
      localState?.isGitRepo &&
      localState?.repoId &&
      (!localGraphEl.provider || currentLocalRepoId !== localState.repoId)
    ) {
      currentLocalRepoId = localState.repoId;
      localGraphEl.provider = new TransportLocalGitGraphProvider(transport, localState.repoId, localState.resolvedPath);
    }
    if (triggerLoad) {
      const targetPath = localState?.resolvedPath || localPathInput.value.trim();
      if (targetPath) {
        await selectLocalPath(targetPath, false);
      } else {
        try {
          const stateRes = await transport.invoke("app_get_state", {});
          hydrateBundle(stateRes);
        } catch (err: any) {
          showToast(err?.message || String(err), true);
        }
      }
    }
  } else if (mode === "remote" && triggerLoad) {
    await remoteView.load(false);
  }
}

/* ==========================================================
   MODALS: FOLDER BROWSER, NEW BRANCH, RICH LOCAL DIFF, TOKEN
   ========================================================== */
function closeModal(): void {
  modalBackdrop.hidden = true;
  modalBox.className = "wb-modal";
  modalBox.innerHTML = "";
}

modalBackdrop.addEventListener("click", (e) => {
  if (e.target === modalBackdrop) closeModal();
});

const {
  openFolderBrowserModal,
  openNewBranchModal,
  openLocalRichDiffModal,
  openCommitModal,
  openPushModal,
  openTokenModal
} = createWorkbenchModals({
  transport,
  modalBackdrop,
  modalBox,
  wbStage,
  btnGitCommit,
  btnStashPush,
  btnGitPull,
  btnGitPush,
  getLocalState: () => localState,
  getCurrentLocalRepoId: () => currentLocalRepoId,
  getActiveMode: () => activeMode,
  getCanSendMessage: () => canSendMessage,
  getCanSampleLlm: () => canSampleLlm,
  showToast,
  closeModal,
  selectLocalPath,
  runLocalGitAction: (action, extra) => runLocalGitAction(action as any, extra as any),
  populateRecentPaths,
  renderLocalState,
  openSystemTerminal,
  loadRemoteView: (forceRefresh?: boolean) => remoteView.load(forceRefresh)
});

/* ==========================================================
   CONTEXT MENUS & GRAPH EVENT BRIDGING
   ========================================================== */
const branchPicker = createBranchPickerController({
  popover: branchPickerPopover,
  strip: branchPillsStrip,
  getLocalState: () => localState,
  hideContextMenu: () => graphCtxMenu.hideContextMenu(),
  runLocalGitAction: (action, extra) => runLocalGitAction(action as any, extra as any)
});

async function attachCommitToContext(commit: GitGraphCommit, isLocal: boolean): Promise<void> {
  const repoLabel = isLocal ? localState?.resolvedPath || "local repo" : activeRemoteSlug;
  await transport.updateModelContext(
    `[Git Commit Context]\nRepository: ${repoLabel}\nCommit: ${commit.oid}\nAuthor: ${commit.author?.name || "Unknown"}\nDate: ${commit.authoredAt || commit.committedAt || ""}\nMessage:\n${commit.message}`
  );
  showToast(`已将提交 ${shortSha(commit.oid)} 附加到下一条消息上下文`);
}

async function askAiAboutCommit(commit: GitGraphCommit, isLocal: boolean): Promise<void> {
  const repoLabel = isLocal ? `本地仓库 ${localState?.resolvedPath}` : `GitHub 仓库 ${activeRemoteSlug}`;
  await transport.sendMessage(
    `请帮我查看并解读 ${repoLabel} 中的提交 ${commit.oid.slice(0, 8)}（"${commit.message.split("\n")[0]}"）所做的具体改动。`
  );
}

const graphCtxMenu = createGraphContextMenuController({
  ctxMenu,
  toastBar,
  selectionFooter,
  selSha,
  selTitle,
  btnSelContext,
  btnSelAsk,
  transport,
  getLocalState: () => localState,
  getLocalSubView: () => localSubView,
  getCanUpdateContext: () => canUpdateContext,
  getCanSendMessage: () => canSendMessage,
  getCanOpenHostFile: () => canOpenHostFile,
  closeBranchPicker: () => branchPicker.close(false),
  showToast,
  populateRecentPaths,
  renderLocalState,
  runLocalGitAction: (action, extra) => runLocalGitAction(action as any, extra as any),
  openNewBranchModal,
  openLocalRichDiffModal,
  openRemoteDiffForCommit: (oid) => remoteView.openCommitDiff(oid),
  openBranchPairPreview: (src, dst) => localCanvas.openBranchPairPreview(src, dst),
  setSelectedCommit: (commit) => {
    selectedCommit = commit;
  },
  attachCommitToContext,
  askAiAboutCommit
});

const repoSync = createRepoAutoSyncController({
  transport,
  getActiveMode: () => activeMode,
  getLocalState: () => localState,
  populateRecentPaths,
  renderLocalState
});

/* ==========================================================
   WIRE STATIC CONTROLS
   ========================================================== */
installDocumentSpringDelegation();
graphCtxMenu.bindRemoteBranchesButton(btnRemoteBranches);
graphCtxMenu.bindGraphEvents(localGraphEl, true);
graphCtxMenu.bindGraphEvents(remoteGraphEl, false);

tabLocal.addEventListener("click", () => void switchMode("local", true));
tabRemote.addEventListener("click", () => void switchMode("remote", true));

$("btn-go-local").addEventListener("click", () => void selectLocalPath(localPathInput.value));
localPathInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") void selectLocalPath(localPathInput.value);
});
$("btn-browse-local").addEventListener("click", () => {
  void openFolderBrowserModal(localState?.resolvedPath || undefined);
});
recentLocalSelect.addEventListener("change", () => {
  const v = recentLocalSelect.value;
  recentLocalSelect.value = "";
  if (v) void selectLocalPath(v);
});

$("btn-go-remote").addEventListener("click", () => {
  remoteView.resetFeed(undefined);
  triggerStageRecoil(wbStage);
  void remoteView.load(true);
});
remoteRepoInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    remoteView.resetFeed(undefined);
    triggerStageRecoil(wbStage);
    void remoteView.load(true);
  }
});
recentRemoteSelect.addEventListener("change", () => {
  const v = recentRemoteSelect.value;
  recentRemoteSelect.value = "";
  if (v) {
    remoteRepoInput.value = v;
    activeRemoteSlug = v;
    remoteView.resetFeed(undefined);
    triggerStageRecoil(wbStage);
    void remoteView.load(true);
  }
});
$("btn-token-modal").addEventListener("click", openTokenModal);

$("btn-toggle-bg").addEventListener("click", () => {
  userOverrodeTheme = true;
  applyPureBlackOrWhiteTheme(currentTheme === "dark" ? "light" : "dark");
});

const btnToggleHaptic = $("btn-toggle-haptic");
btnToggleHaptic.addEventListener("click", () => {
  const next = !isHapticEnabled();
  setHapticEnabled(next);
  btnToggleHaptic.classList.toggle("active-util", next);
  btnToggleHaptic.textContent = next ? "力反馈" : "静音";
  if (next) triggerForceFeedback("branch-lock");
});

btnNewBranch.addEventListener("click", () => openNewBranchModal());
btnGitCommit.addEventListener("click", () => void openCommitModal());
btnStashPush.addEventListener("click", () => void runLocalGitAction("stash_push"));
btnStashPop.addEventListener("click", () => void runLocalGitAction("stash_pop"));
btnGitFetch.addEventListener("click", () => void runLocalGitAction("fetch"));
btnGitPull.addEventListener("click", () => void runLocalGitAction("pull"));
btnGitPush.addEventListener("click", () => openPushModal());
const commitSearchCtx = {
  transport,
  modalBackdrop,
  modalBox,
  getLocalState: () => localState,
  closeModal,
  showToast,
  openLocalRichDiffModal,
  openNewBranchModal,
  runLocalGitAction: (action: "checkout", opts: { target?: string }) =>
    runLocalGitAction(action, opts),
  onLocateInCanvas: async (oid: string) => {
    if (!localState?.isGitRepo || !localState?.repoId) return;
    activeMode = "local";
    localSubView = "canvas";
    syncLayoutVisibility();
    await localCanvas.locateCommit(transport, localState.repoId, localState.resolvedPath, oid);
  }
};
btnCommitSearch.addEventListener("click", () => openCommitSearchModal(commitSearchCtx));
btnWorktrees.addEventListener("click", () => {
  void openWorktreeModal({
    transport,
    modalBackdrop,
    modalBox,
    wbStage,
    getLocalState: () => localState,
    closeModal,
    showToast,
    populateRecentPaths,
    renderLocalState,
    selectLocalPath
  });
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!ctxMenu.hidden) {
      e.preventDefault();
      graphCtxMenu.hideContextMenu();
    } else if (!modalBackdrop.hidden && !e.defaultPrevented) {
      e.preventDefault();
      closeModal();
    }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f") {
    if (activeMode === "local" && localState?.isGitRepo) {
      e.preventDefault();
      openCommitSearchModal(commitSearchCtx);
    }
  }
});
btnToggleTerminal.addEventListener("click", () => void openSystemTerminal());

document.querySelectorAll<HTMLButtonElement>(".wb-subtab[data-local-view]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const view = btn.dataset.localView as "graph" | "canvas" | undefined;
    if (!view || view === localSubView) return;
    localSubView = view;
    syncLayoutVisibility();
    triggerStageRecoil(wbStage);
    if (view === "canvas") {
      void loadLocalCanvasData();
    } else if (localGraphEl.provider) {
      localGraphEl.refresh();
    }
  });
});

document.querySelectorAll<HTMLButtonElement>(".wb-subtab[data-remote-view]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const view = btn.dataset.remoteView as "graph" | "commits" | "diff" | undefined;
    if (!view || view === remoteSubView) return;
    remoteSubView = view;
    triggerStageRecoil(wbStage);
    void remoteView.load(false);
  });
});

$("btn-run-remote-diff").addEventListener("click", () => {
  triggerStageRecoil(wbStage);
  void remoteView.load(true);
});

// Selection footer buttons
btnSelRichDiff.addEventListener("click", () => {
  if (!selectedCommit) return;
  if (activeMode === "local") {
    void openLocalRichDiffModal(selectedCommit.oid);
  } else {
    remoteView.openCommitDiff(selectedCommit.oid);
  }
});

btnSelCheckout.addEventListener("click", () => {
  if (!selectedCommit || activeMode !== "local") return;
  void runLocalGitAction("checkout", { target: selectedCommit.oid });
});

btnSelBranch.addEventListener("click", () => {
  if (!selectedCommit || activeMode !== "local") return;
  openNewBranchModal(selectedCommit.oid);
});

btnSelContext.addEventListener("click", () => {
  if (!selectedCommit) return;
  void attachCommitToContext(selectedCommit, activeMode === "local");
});

btnSelAsk.addEventListener("click", () => {
  if (!selectedCommit) return;
  void askAiAboutCommit(selectedCommit, activeMode === "local");
});

/* ==========================================================
   HYDRATE FROM INITIAL TOOL RESULT OR APP FETCH
   ========================================================== */
let hydrated = false;

function hydrateBundle(bundle: any): void {
  if (!bundle) return;
  hydrated = true;
  if (bundle.recentPaths) populateRecentPaths(bundle.recentPaths);
  if (bundle.recentRemotes) populateRecentRemotes(bundle.recentRemotes);
  if (bundle.activeRemote) {
    activeRemoteSlug = bundle.activeRemote;
    remoteRepoInput.value = activeRemoteSlug;
  }
  if (bundle.initialRemoteSubView) {
    remoteSubView = bundle.initialRemoteSubView;
  }
  if (bundle.initialRef) {
    remoteView.resetFeed(bundle.initialRef);
    diffHeadInput.value = bundle.initialRef;
  }
  if (bundle.initialBase) diffBaseInput.value = bundle.initialBase;
  if (bundle.initialHead) diffHeadInput.value = bundle.initialHead;

  if (typeof bundle.hostCanSample === "boolean") {
    canSampleLlm = bundle.hostCanSample;
  }
  activeMode = bundle.activeMode === "remote" ? "remote" : "local";
  if (bundle.local) {
    renderLocalState(bundle.local, activeMode === "local");
  }
  syncLayoutVisibility();
  if (activeMode === "remote") {
    void remoteView.load(false);
  } else if (
    bundle.local?.resolvedPath &&
    (typeof bundle.generatedAt !== "number" || Date.now() - bundle.generatedAt > 5000)
  ) {
    // Replayed historical tool results from prior sessions may have stale branch pills;
    // quietly refresh branch metadata without re-triggering a duplicate graph load.
    void transport
      .invoke("app_select_local_repo", { path: bundle.local.resolvedPath })
      .then((res) => {
        if (res.recentPaths) populateRecentPaths(res.recentPaths);
        if (res.local && activeMode === "local") renderLocalState(res.local, false);
      })
      .catch(() => {
        // ignore silent metadata refresh error
      });
  }
}

async function boot(): Promise<void> {
  const { capabilities, initialContext } = await transport.connect({
    onHydrate: (bundle) => {
      hydrateBundle(bundle);
    },
    onContextChange: (ctx) => {
      if (ctx.theme && !userOverrodeTheme) {
        applyPureBlackOrWhiteTheme(ctx.theme);
      }
    }
  });

  canSendMessage = capabilities.canSendMessage;
  canUpdateContext = capabilities.canUpdateContext;
  canOpenHostFile = capabilities.canOpenHostFile;

  applyPureBlackOrWhiteTheme(initialContext.theme ?? "dark");

  // Fallback if launched without immediate hydration payload
  setTimeout(async () => {
    if (!hydrated) {
      try {
        const fallback = await transport.invoke("app_get_state", {});
        if (!hydrated) hydrateBundle(fallback);
      } catch (err: any) {
        showToast(err?.message || String(err), true);
      }
    }
  }, 180);

  repoSync.start();
}

void boot();
