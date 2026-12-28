import "@web-git-graph/web/register";
import type { WebGitGraphElement, GitGraphProvider, GitGraphHistoryRequest } from "@web-git-graph/web";
import type {
  GitGraphCapabilities,
  GitGraphCommit,
  GitGraphCommitDetails,
  GitGraphComparison,
  GitGraphFileDiff,
  GitGraphPage,
  GitGraphRevision
} from "@web-git-graph/protocol";
import { createTransport, type Transport } from "./transport";

import "./styles.css";
import {
  InteractiveGitCanvas,
  type CanvasActionPayload,
  type CanvasInProgress
} from "./canvas";
import {
  escapeHtml,
  renderGitHubCommitsFeed,
  renderRichCommitDiff,
  shortSha
} from "./render-github";
import { renderBranchPillHtml } from "./render-helpers";
import {
  buildBranchPickerGroups,
  flattenBranchGroups,
  shouldUseCompactBranchBar,
  updateRecentBranches,
  type BranchPickerItem
} from "./branch-picker";
import {
  installDocumentSpringDelegation,
  instrumentWebGitGraphShadow,
  isHapticEnabled,
  setHapticEnabled,
  triggerForceFeedback,
  triggerStageRecoil
} from "./tactile";

/* ==========================================================
   HOST-AGNOSTIC TRANSPORT & <web-git-graph> PROVIDERS
   ========================================================== */
const transport: Transport = createTransport();

function cleanRefText(value?: string): string {
  return (value || "").replace(/^[◇≋↗⑂]\s*/u, "").trim();
}

class TransportLocalGitGraphProvider implements GitGraphProvider {
  constructor(
    private readonly repositoryId: string,
    private readonly repoPath?: string
  ) {}

  private async callOp<T>(
    op: "capabilities" | "history" | "details" | "compare" | "diff",
    extra: Record<string, unknown> = {}
  ): Promise<T> {
    const res = await transport.invoke<{ data: T }>("app_local_graph_op", {
      op,
      repositoryId: this.repositoryId,
      ...(this.repoPath ? { repoPath: this.repoPath } : {}),
      ...extra
    });
    return res.data;
  }

  async getCapabilities(): Promise<GitGraphCapabilities> {
    return this.callOp<GitGraphCapabilities>("capabilities");
  }

  async getHistory(request?: GitGraphHistoryRequest): Promise<GitGraphPage> {
    const { signal: _sig, ...serializable } = request ?? {};
    return this.callOp<GitGraphPage>("history", { query: serializable });
  }

  async getCommitDetails(_repoId: string | undefined, revision: GitGraphRevision): Promise<GitGraphCommitDetails> {
    return this.callOp<GitGraphCommitDetails>("details", { revision });
  }

  async compare(_repoId: string | undefined, base: GitGraphRevision, head: GitGraphRevision): Promise<GitGraphComparison> {
    return this.callOp<GitGraphComparison>("compare", { base, head });
  }

  async getFileDiff(
    _repoId: string | undefined,
    base: GitGraphRevision,
    head: GitGraphRevision,
    path: string,
    context?: number
  ): Promise<GitGraphFileDiff> {
    return this.callOp<GitGraphFileDiff>("diff", { base, head, path, context });
  }
}

class TransportRemoteGitGraphProvider implements GitGraphProvider {
  private firstLoadReset: boolean;
  constructor(
    private readonly repoSlug: string,
    resetCache = false
  ) {
    this.firstLoadReset = resetCache;
  }

  async getCapabilities(): Promise<GitGraphCapabilities> {
    const res = await transport.invoke<{ data: GitGraphCapabilities }>("app_remote_github", {
      op: "graph_capabilities",
      repo: this.repoSlug
    });
    return res.data;
  }

  async getHistory(request?: GitGraphHistoryRequest): Promise<GitGraphPage> {
    const { signal: _sig, ...serializable } = request ?? {};
    const reset = this.firstLoadReset;
    this.firstLoadReset = false;
    const res = await transport.invoke<{ data: GitGraphPage }>("app_remote_github", {
      op: "graph_history",
      repo: this.repoSlug,
      resetCache: reset,
      query: serializable
    });
    return res.data;
  }

  async getCommitDetails(_repoId: string | undefined, revision: GitGraphRevision): Promise<GitGraphCommitDetails> {
    const res = await transport.invoke<{ data: GitGraphCommitDetails }>("app_remote_github", {
      op: "graph_details",
      repo: this.repoSlug,
      revision
    });
    return res.data;
  }

  async compare(_repoId: string | undefined, base: GitGraphRevision, head: GitGraphRevision): Promise<GitGraphComparison> {
    const res = await transport.invoke<{ data: GitGraphComparison }>("app_remote_github", {
      op: "graph_compare",
      repo: this.repoSlug,
      base,
      head
    });
    return res.data;
  }

  async getFileDiff(
    _repoId: string | undefined,
    base: GitGraphRevision,
    head: GitGraphRevision,
    path: string
  ): Promise<GitGraphFileDiff> {
    const res = await transport.invoke<{ data: GitGraphFileDiff }>("app_remote_github", {
      op: "graph_diff",
      repo: this.repoSlug,
      base,
      head,
      path
    });
    return res.data;
  }
}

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
let branchPickerOpen = false;
let branchPickerQuery = "";
let branchPickerActiveIndex = 0;
let branchPickerFlat: BranchPickerItem[] = [];
let recentLocalBranchNames: string[] = [];
let lastSeenLocalBranch: string | undefined;
let lastSeenLocalRepoId: string | undefined;
const btnRemoteBranches = $<HTMLButtonElement>("btn-remote-branches");
const btnNewBranch = $<HTMLButtonElement>("btn-new-branch");
const btnGitCommit = $<HTMLButtonElement>("btn-git-commit");
const btnStashPush = $<HTMLButtonElement>("btn-stash-push");
const btnStashPop = $<HTMLButtonElement>("btn-stash-pop");
const btnGitFetch = $<HTMLButtonElement>("btn-git-fetch");
const btnGitPull = $<HTMLButtonElement>("btn-git-pull");
const btnGitPush = $<HTMLButtonElement>("btn-git-push");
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
let currentRemoteLoadedGraph: string | undefined;
let activeRemoteSlug = "GIS-Info/web-git-graph";
let activeFeedBranch: string | undefined;
let activeFeedPage = 1;

let selectedCommit: GitGraphCommit | null = null;
let canSendMessage = false;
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
    currentLocalRepoId = undefined;
    selectionFooter.hidden = true;
    renderNonGitEmptyState(local);
    syncLayoutVisibility();
    return;
  }

  // Render interactive Spring Branch Pills!
  const branches: Array<{
    name: string;
    sha: string;
    upstream?: string;
    track?: string;
    ahead?: number;
    behind?: number;
    isCurrent: boolean;
  }> = local.localBranches || [];
  // Track recent branches in memory only when the checked-out local branch actually changes.
  // Reset recent branches and close the picker when switching repositories.
  const currentRepoId = typeof local.repoId === "string" ? local.repoId : undefined;
  const currentLocalBranchName = local.detachedHead ? undefined : local.currentBranch;
  if (currentRepoId !== lastSeenLocalRepoId) {
    lastSeenLocalRepoId = currentRepoId;
    recentLocalBranchNames = [];
    lastSeenLocalBranch = currentLocalBranchName;
    closeBranchPicker(false);
  } else if (currentLocalBranchName !== lastSeenLocalBranch) {
    if (lastSeenLocalBranch !== undefined) {
      recentLocalBranchNames = updateRecentBranches(recentLocalBranchNames, lastSeenLocalBranch, currentLocalBranchName);
    }
    lastSeenLocalBranch = currentLocalBranchName;
  }

  const compactBar = shouldUseCompactBranchBar(branches.length);
  if (!compactBar) closeBranchPicker(false);
  let pillsHtml = "";

  if (compactBar) {
    const currentLabel =
      local.detachedHead && local.headSha
        ? `HEAD@${shortSha(local.headSha)}`
        : local.currentBranch || "main";
    pillsHtml += `
      <button type="button" id="btn-branch-picker" class="wb-branch-pill wb-branch-picker-trigger spring-btn active" aria-haspopup="listbox" aria-expanded="${branchPickerOpen ? "true" : "false"}" title="选择分支（支持搜索与方向键）">
        <span class="wb-branch-dot"></span>
        <span class="wb-branch-trigger-label">${escapeHtml(currentLabel)}</span>
        <span class="wb-branch-caret" aria-hidden="true">▾</span>
      </button>`;
    const recentNames = recentLocalBranchNames
      .filter((name) => name !== local.currentBranch && branches.some((b) => b.name === name))
      .slice(0, 2);
    for (const name of recentNames) {
      const found = branches.find((b) => b.name === name)!;
      pillsHtml += renderBranchPillHtml({
        name: found.name,
        ...(found.track ? { track: found.track } : {}),
        isCurrent: false
      });
    }
  } else {
    if (local.detachedHead && local.headSha) {
      pillsHtml += `
        <button type="button" class="wb-branch-pill spring-btn active" title="当前处于游离 HEAD 状态">
          <span class="wb-branch-dot"></span>
          <span>HEAD@${escapeHtml(shortSha(local.headSha))}</span>
        </button>`;
    }

    if (branches.length === 0 && !local.detachedHead) {
      pillsHtml += `
        <button type="button" class="wb-branch-pill spring-btn active">
          <span class="wb-branch-dot"></span>
          <span>${escapeHtml(local.currentBranch || "main")} (尚无提交)</span>
        </button>`;
    } else {
      for (const b of branches) {
        pillsHtml += renderBranchPillHtml(b);
      }
    }
  }
  branchPillsStrip.innerHTML = pillsHtml;

  branchPillsStrip.querySelectorAll<HTMLButtonElement>("[data-checkout-branch]").forEach((pill) => {
    pill.addEventListener("click", () => {
      const target = pill.dataset.checkoutBranch;
      if (!target || target === localState?.currentBranch) return;
      closeBranchPicker(false);
      void runLocalGitAction("checkout", { target });
    });
  });

  branchPillsStrip.querySelector<HTMLButtonElement>("#btn-branch-picker")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleBranchPicker();
  });

  // Remote branches button (merged into the searchable picker in compact mode)
  const remBranches: Array<{ name: string; sha: string }> = local.remoteBranches || [];
  btnRemoteBranches.hidden = compactBar || remBranches.length === 0;
  if (remBranches.length > 0) {
    btnRemoteBranches.textContent = `远程分支 (${remBranches.length}) ▾`;
  }
  if (branchPickerOpen) {
    renderBranchPickerList();
    positionBranchPicker();
  }

  // Working tree, commit, pull, push & stash status
  const wt = local.workingTree || { total: 0, stashCount: 0 };
  btnGitCommit.textContent = wt.total > 0 ? `提交 (${wt.total})` : "提交";
  btnGitCommit.classList.toggle("wb-btn-commit-dirty", wt.total > 0);
  btnStashPush.hidden = wt.total === 0;
  btnStashPop.hidden = (wt.stashCount || 0) === 0;
  if (wt.stashCount > 0) {
    btnStashPop.textContent = `恢复 Stash (${wt.stashCount})`;
  }

  const currentBranchItem = branches.find((b) => b.isCurrent || b.name === local.currentBranch);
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
      localGraphEl.provider = new TransportLocalGitGraphProvider(local.repoId, local.resolvedPath);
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
    openBranchContextMenu(branchName, false, false, clientX, clientY);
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
    await localCanvas.loadFromTransport(transport, localState.repoId, localState.resolvedPath, 26);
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
async function loadRemoteView(forceRefresh = false): Promise<void> {
  const slug = (remoteRepoInput.value || activeRemoteSlug).trim();
  if (!slug) return;
  activeRemoteSlug = slug;
  remoteRepoInput.value = slug;
  syncLayoutVisibility();

  try {
    if (remoteSubView === "graph") {
      if (currentRemoteLoadedGraph !== slug || forceRefresh) {
        currentRemoteLoadedGraph = slug;
        remoteGraphEl.provider = new TransportRemoteGitGraphProvider(slug, forceRefresh);
      }
    } else if (remoteSubView === "commits") {
      remoteCommitsWrap.innerHTML = `<div style="padding:32px;text-align:center;color:var(--wb-muted);">正在从 GitHub 加载提交流…</div>`;
      const res = await transport.invoke("app_remote_github", {
        op: "commits_feed",
        repo: slug,
        ref: activeFeedBranch,
        page: activeFeedPage
      });
      if (res.recentRemotes) populateRecentRemotes(res.recentRemotes);
      renderGitHubCommitsFeed(remoteCommitsWrap, res.data, {
        onSelectBranch: (br) => {
          activeFeedBranch = br;
          activeFeedPage = 1;
          triggerStageRecoil(wbStage);
          void loadRemoteView(false);
        },
        onInspectDiff: (sha) => {
          diffBaseInput.value = "";
          diffHeadInput.value = sha;
          remoteSubView = "diff";
          triggerStageRecoil(wbStage);
          void loadRemoteView(true);
        },
        onPageChange: (nextPage) => {
          activeFeedPage = nextPage;
          void loadRemoteView(false);
        },
        onAskAi: canSendMessage
          ? (sha, title) => {
              void transport.sendMessage(
                `请帮我分析 GitHub 仓库 ${slug} 的提交 ${sha.slice(0, 7)}（"${title}"）的主要变更和影响。`
              );
            }
          : undefined
      });
    } else if (remoteSubView === "diff") {
      remoteDiffWrap.innerHTML = `<div style="padding:32px;text-align:center;color:var(--wb-muted);">正在加载 GitHub Diff 对比数据…</div>`;
      const baseVal = diffBaseInput.value.trim();
      const headVal = diffHeadInput.value.trim() || "HEAD";
      const res = await transport.invoke("app_remote_github", {
        op: "commit_diff",
        repo: slug,
        ...(baseVal ? { base: baseVal, head: headVal } : { sha: headVal })
      });
      if (res.recentRemotes) populateRecentRemotes(res.recentRemotes);
      renderRichCommitDiff(remoteDiffWrap, res.data);
    }
  } catch (err: any) {
    const msg = err?.message || String(err);
    showToast(msg, true);
    if (remoteSubView === "commits") {
      remoteCommitsWrap.innerHTML = `<div style="padding:28px;text-align:center;color:var(--wb-danger);">${escapeHtml(msg)}</div>`;
    } else if (remoteSubView === "diff") {
      remoteDiffWrap.innerHTML = `<div style="padding:28px;text-align:center;color:var(--wb-danger);">${escapeHtml(msg)}</div>`;
    }
  }
}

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
      localGraphEl.provider = new TransportLocalGitGraphProvider(localState.repoId, localState.resolvedPath);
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
    await loadRemoteView(false);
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
        void selectLocalPath(data.currentPath);
      });

      modalBox.querySelectorAll<HTMLElement>("[data-pick-dir]").forEach((btn) => {
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const p = btn.dataset.pickDir;
          if (p) {
            closeModal();
            void selectLocalPath(p);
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
    void runLocalGitAction("create_branch", { target, ...(sp ? { startPoint: sp } : {}) });
  };

  modalBox.querySelector("#nb-close")?.addEventListener("click", closeModal);
  modalBox.querySelector("#nb-cancel")?.addEventListener("click", closeModal);
  modalBox.querySelector("#nb-submit")?.addEventListener("click", submit);
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
  });
}

async function openLocalRichDiffModal(headOid: string, baseOid?: string): Promise<void> {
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

interface WorkingTreeFileItem {
  path: string;
  origPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  statusLabel: string;
}

interface WorkingTreeStatusSnapshot {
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

function getStatusTagClass(file: WorkingTreeFileItem): string {
  const x = file.indexStatus;
  const y = file.worktreeStatus;
  if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) return "conflict";
  if (file.untracked) return "untracked";
  if (x === "R" || y === "R" || x === "C" || y === "C") return "renamed";
  if (x === "D" || y === "D") return "deleted";
  if (x === "A" || y === "A") return "added";
  return "modified";
}

function getPushTargetInfo(local: any): {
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

async function openCommitModal(): Promise<void> {
  if (!localState?.isGitRepo || !localState?.resolvedPath) return;

  modalBackdrop.hidden = false;
  modalBox.className = "wb-modal";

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
      // Keep top-bar commit/stash/push indicators synced with the fresh status_files snapshot
      if (localState?.isGitRepo) {
        const wt = localState.workingTree || { staged: 0, modified: 0, untracked: 0, total: 0, stashCount: 0 };
        wt.total = files.length;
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
      const selected = new Set<number>(files.map((_, idx) => idx));
      const canPushAfter = !snapshot.detachedHead && (snapshot.remotes || []).length > 0;

      modalBox.innerHTML = `
        <div class="wb-modal-header">
          <span>提交改动 · ${escapeHtml(snapshot.detachedHead ? "游离 HEAD" : snapshot.currentBranch || "main")}</span>
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="cm-close">✕</button>
        </div>
        <div class="wb-modal-body" style="display:grid;gap:10px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-weight:600;">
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
                      return `
                        <label class="wb-commit-file-row">
                          <input type="checkbox" data-file-idx="${idx}" checked />
                          <span class="wb-commit-status-tag ${cls}">${escapeHtml(f.statusLabel)}</span>
                          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--wb-mono);font-size:11px;" title="${escapeHtml(displayPath)}">${escapeHtml(displayPath)}</span>
                        </label>`;
                    })
                    .join("")
            }
          </div>
          <label style="display:grid;gap:4px;">
            <span style="font-weight:600;">提交摘要 (Summary) <span style="color:var(--wb-danger);">*</span></span>
            <input id="cm-summary" class="wb-input" type="text" placeholder="简要说明本次改动，如 feat: add push modal" value="${escapeHtml(draftSummary)}" />
          </label>
          <label style="display:grid;gap:4px;">
            <span style="font-weight:600;">详细描述 (Description，可选)</span>
            <textarea id="cm-desc" class="wb-textarea" placeholder="补充改动背景或细节…">${escapeHtml(draftDesc)}</textarea>
          </label>
          <div style="font-size:11px;color:var(--wb-muted);">提示：在摘要或描述框中按 <code>Ctrl+Enter</code> 可直接提交。</div>
        </div>
        <div class="wb-modal-footer">
          <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="cm-cancel">取消</button>
          <button type="button" class="wb-btn wb-btn-secondary spring-btn" id="cm-commit-only" ${files.length === 0 ? "disabled" : ""}>仅提交 (Commit)</button>
          <button type="button" class="wb-btn spring-btn" id="cm-commit-push" ${files.length === 0 || !canPushAfter ? "disabled" : ""} title="${canPushAfter ? "先执行本地提交，再自动推送到远程仓库" : "需处于本地分支且已关联远程仓库"}">提交并推送 (Commit &amp; Push)</button>
        </div>
      `;

      const toggleAllEl = modalBox.querySelector<HTMLInputElement>("#cm-toggle-all")!;
      const countLabelEl = modalBox.querySelector<HTMLElement>("#cm-count-label")!;
      const summaryInput = modalBox.querySelector<HTMLInputElement>("#cm-summary")!;
      const descInput = modalBox.querySelector<HTMLTextAreaElement>("#cm-desc")!;
      const btnOnly = modalBox.querySelector<HTMLButtonElement>("#cm-commit-only")!;
      const btnPush = modalBox.querySelector<HTMLButtonElement>("#cm-commit-push")!;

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

      const executeCommit = async (andPush: boolean) => {
        const summary = summaryInput.value.trim();
        const description = descInput.value.trim();
        if (!summary) {
          showToast("请输入提交摘要（Summary）", true);
          summaryInput.focus();
          return;
        }
        if (selected.size === 0) {
          showToast("请至少勾选一个要提交的文件", true);
          return;
        }

        const stageAll = selected.size === files.length;
        const selectedFiles: string[] = [];
        if (!stageAll) {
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
        if (andPush) btnPush.textContent = "提交中…";
        else btnOnly.textContent = "提交中…";

        const repoPath = localState.resolvedPath;
        let commitRes: any;
        try {
          commitRes = await transport.invoke("app_git_action", {
            path: repoPath,
            action: "commit",
            message: summary,
            ...(description ? { description } : {}),
            ...(stageAll ? { stageAll: true } : { files: selectedFiles })
          });
          if (commitRes.recentPaths) populateRecentPaths(commitRes.recentPaths);
          if (commitRes.local) renderLocalState(commitRes.local, true);
          triggerStageRecoil(wbStage);
        } catch (err: any) {
          showToast(err?.message || String(err), true);
          btnOnly.disabled = false;
          btnPush.disabled = !canPushAfter;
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
          if (pushRes.recentPaths) populateRecentPaths(pushRes.recentPaths);
          if (pushRes.local) renderLocalState(pushRes.local, true);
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
      btnOnly.addEventListener("click", () => void executeCommit(false));
      btnPush.addEventListener("click", () => void executeCommit(true));

      setTimeout(() => summaryInput.focus(), 30);
    } catch (err: any) {
      showToast(err?.message || String(err), true);
      closeModal();
    }
  };

  await loadAndRender();
}

function openPushModal(): void {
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
    void openSystemTerminal(info.pushCmd);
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
      if (res.recentPaths) populateRecentPaths(res.recentPaths);
      if (res.local) renderLocalState(res.local, true);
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
    if (activeMode === "remote") void loadRemoteView(true);
  });
}

/* ==========================================================
   CONTEXT MENUS & GRAPH EVENT BRIDGING
   ========================================================== */
function buildBranchPickerItems(): BranchPickerItem[] {
  const local = localState;
  if (!local) return [];
  const localItems: BranchPickerItem[] = (local.localBranches || []).map((b: any) => ({
    kind: "local",
    name: String(b.name),
    ...(b.track ? { track: String(b.track) } : {}),
    isCurrent: Boolean(b.isCurrent || b.name === local.currentBranch)
  }));
  const remoteItems: BranchPickerItem[] = (local.remoteBranches || []).map((r: any) => ({
    kind: "remote",
    name: String(r.name),
    isCurrent: false
  }));
  return [...localItems, ...remoteItems];
}

function renderBranchPickerList(): void {
  const listEl = branchPickerPopover.querySelector<HTMLElement>(".wb-bp-list");
  if (!listEl) return;
  const groups = buildBranchPickerGroups(buildBranchPickerItems(), recentLocalBranchNames, branchPickerQuery);
  branchPickerFlat = flattenBranchGroups(groups);
  if (branchPickerActiveIndex >= branchPickerFlat.length) branchPickerActiveIndex = Math.max(0, branchPickerFlat.length - 1);
  if (branchPickerActiveIndex < 0) branchPickerActiveIndex = 0;

  if (branchPickerFlat.length === 0) {
    listEl.innerHTML = `<div class="wb-bp-empty">没有匹配的分支</div>`;
    return;
  }

  let html = "";
  let index = 0;
  for (const group of groups) {
    html += `<div class="wb-bp-group">${escapeHtml(group.title)}</div>`;
    for (const item of group.items) {
      const active = index === branchPickerActiveIndex;
      const slash = item.name.lastIndexOf("/");
      const labelHtml =
        slash > 0
          ? `<span class="wb-bp-prefix">${escapeHtml(item.name.slice(0, slash + 1))}</span><span class="wb-bp-leaf ${item.isCurrent ? "is-current-name" : ""}">${escapeHtml(item.name.slice(slash + 1))}</span>`
          : `<span class="wb-bp-leaf ${item.isCurrent ? "is-current-name" : ""}">${escapeHtml(item.name)}</span>`;
      html += `
        <button type="button" class="wb-bp-item spring-btn ${active ? "is-active" : ""}" role="option" aria-selected="${item.isCurrent ? "true" : "false"}" data-bp-index="${index}" title="${escapeHtml(item.name)}">
          <span class="wb-bp-mark">${item.isCurrent ? "✓" : item.kind === "remote" ? "↗" : ""}</span>
          <span class="wb-bp-name">${labelHtml}</span>
          ${item.track ? `<span class="wb-bp-track">${escapeHtml(item.track)}</span>` : ""}
        </button>`;
      index++;
    }
  }
  listEl.innerHTML = html;
}

function syncBranchPickerHighlight(shouldScroll: boolean): void {
  branchPickerPopover.querySelectorAll<HTMLElement>("[data-bp-index]").forEach((el) => {
    const isActive = Number(el.dataset.bpIndex) === branchPickerActiveIndex;
    el.classList.toggle("is-active", isActive);
    if (isActive && shouldScroll) el.scrollIntoView({ block: "nearest" });
  });
}

function positionBranchPicker(): void {
  const trigger = document.getElementById("btn-branch-picker") || branchPillsStrip.querySelector(".wb-branch-picker-trigger");
  if (!trigger) return;
  const box = trigger.getBoundingClientRect();
  const rect = branchPickerPopover.getBoundingClientRect();
  const left = Math.max(6, Math.min(box.left, window.innerWidth - rect.width - 8));
  let top = box.bottom + 4;
  if (top + rect.height > window.innerHeight - 8) top = Math.max(6, box.top - rect.height - 4);
  branchPickerPopover.style.left = `${left}px`;
  branchPickerPopover.style.top = `${top}px`;
}

function closeBranchPicker(restoreFocus = false): void {
  if (!branchPickerOpen) return;
  branchPickerOpen = false;
  branchPickerPopover.hidden = true;
  branchPickerPopover.innerHTML = "";
  const trigger = document.getElementById("btn-branch-picker");
  trigger?.setAttribute("aria-expanded", "false");
  if (restoreFocus) trigger?.focus();
}

function toggleBranchPicker(): void {
  if (branchPickerOpen) {
    closeBranchPicker(true);
    return;
  }
  hideContextMenu();
  branchPickerQuery = "";
  branchPickerOpen = true;
  branchPickerFlat = flattenBranchGroups(buildBranchPickerGroups(buildBranchPickerItems(), recentLocalBranchNames, ""));
  const currentIndex = branchPickerFlat.findIndex((item) => item.isCurrent);
  branchPickerActiveIndex = currentIndex >= 0 ? currentIndex : 0;

  branchPickerPopover.innerHTML = `
    <div class="wb-bp-search-wrap">
      <input type="text" class="wb-bp-search" placeholder="搜索分支名（本地 / 远程）…" aria-label="搜索分支名" autocomplete="off" />
    </div>
    <div class="wb-bp-list" role="listbox" aria-label="分支选项"></div>
    <div class="wb-bp-footer"><span>↑↓ 移动 · Enter 检出</span><span>Esc 关闭</span></div>
  `;
  branchPickerPopover.hidden = false;

  const listEl = branchPickerPopover.querySelector<HTMLElement>(".wb-bp-list")!;
  const searchInput = branchPickerPopover.querySelector<HTMLInputElement>(".wb-bp-search")!;

  listEl.addEventListener("click", (e) => {
    e.stopPropagation();
    const row = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-bp-index]");
    if (!row) return;
    const idx = Number(row.dataset.bpIndex);
    if (Number.isInteger(idx)) chooseBranchPickerItem(idx);
  });

  listEl.addEventListener("mouseover", (e) => {
    const row = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-bp-index]");
    if (!row) return;
    const idx = Number(row.dataset.bpIndex);
    if (Number.isInteger(idx) && idx !== branchPickerActiveIndex) {
      branchPickerActiveIndex = idx;
      syncBranchPickerHighlight(false);
    }
  });

  searchInput.addEventListener("input", () => {
    branchPickerQuery = searchInput.value;
    branchPickerActiveIndex = 0;
    renderBranchPickerList();
  });

  renderBranchPickerList();
  document.getElementById("btn-branch-picker")?.setAttribute("aria-expanded", "true");
  positionBranchPicker();
  searchInput.focus();
}

// Persistent popover container: bind keyboard listener ONCE at module scope (never inside toggle).
branchPickerPopover.addEventListener("keydown", (e) => {
  if (!branchPickerOpen) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    if (branchPickerFlat.length === 0) return;
    const delta = e.key === "ArrowDown" ? 1 : -1;
    branchPickerActiveIndex = (branchPickerActiveIndex + delta + branchPickerFlat.length) % branchPickerFlat.length;
    syncBranchPickerHighlight(true);
  } else if (e.key === "Enter") {
    e.preventDefault();
    e.stopPropagation();
    if (branchPickerFlat[branchPickerActiveIndex]) chooseBranchPickerItem(branchPickerActiveIndex);
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeBranchPicker(true);
  }
});

function chooseBranchPickerItem(index: number): void {
  const item = branchPickerFlat[index];
  if (!item) return;
  closeBranchPicker(false);
  if (item.kind === "remote") {
    void runLocalGitAction("checkout", { target: item.name, createTracking: true });
  } else {
    if (item.name === localState?.currentBranch) return;
    void runLocalGitAction("checkout", { target: item.name });
  }
}

document.addEventListener("click", (e) => {
  if (!branchPickerOpen) return;
  const target = e.target as Node | null;
  if (target && !branchPickerPopover.contains(target) && !branchPillsStrip.contains(target)) {
    closeBranchPicker(false);
  }
});
window.addEventListener("resize", () => closeBranchPicker(false));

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
  closeBranchPicker(false);
  ctxMenu.innerHTML = html;
  ctxMenu.hidden = false;
  const rect = ctxMenu.getBoundingClientRect();
  const left = Math.max(6, Math.min(x, window.innerWidth - rect.width - 8));
  const top = Math.max(6, Math.min(y, window.innerHeight - rect.height - 8));
  ctxMenu.style.left = `${left}px`;
  ctxMenu.style.top = `${top}px`;
}

// Remote branches dropdown popover
btnRemoteBranches.addEventListener("click", (e) => {
  e.stopPropagation();
  if (!ctxMenu.hidden) {
    hideContextMenu();
    return;
  }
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

function openBranchContextMenu(
  rawRefText: string,
  isRemote: boolean,
  isTag: boolean,
  clientX: number,
  clientY: number
): void {
  const refText = cleanRefText(rawRefText);
  if (!refText) return;
  const isSymbolicRemoteHead = isRemote && refText.endsWith("/HEAD");
  const canMergeIntoCurrent =
    !isRemote &&
    !isTag &&
    !localState?.detachedHead &&
    Boolean(localState?.currentBranch) &&
    refText !== localState.currentBranch &&
    refText !== "HEAD" &&
    localSubView === "canvas";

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
    localCanvas.openBranchPairPreview(refText, localState.currentBranch);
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
      const targetPath = localState?.resolvedPath;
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
    selectedCommit = commit;
    if (commit.kind === "working-tree") {
      selectionFooter.hidden = true;
      return;
    }
    selSha.textContent = shortSha(commit.oid);
    selTitle.textContent = commit.message.split("\n")[0] || "(无提交说明)";
    btnSelContext.hidden = !canUpdateContext;
    btnSelAsk.hidden = !canSendMessage;
    selectionFooter.hidden = false;
  });

  // Open file in the host IDE editor on double-click / modifier or let inline diff work cleanly
  graphEl.addEventListener("gitgraph-file-open", (ev) => {
    if (!isLocal || !localState?.resolvedPath) return;
    const relPath = ev.detail.change.path;
    const fullWinPath = `${localState.resolvedPath.replace(/\\/g, "/")}/${relPath.replace(/^\/+/, "")}`;
    const fileUri = /^[a-zA-Z]:\//.test(fullWinPath) ? `file:///${fullWinPath}` : `file://${fullWinPath}`;
    toastBar.className = "wb-toast";
    toastBar.innerHTML = `
      <span>正在查看变更: <code>${escapeHtml(relPath)}</code></span>
      ${
        canOpenHostFile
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
    selectedCommit = commit;
    const subj = commit.message.split("\n")[0] || "";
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
         canUpdateContext
           ? `<button type="button" class="wb-ctx-item spring-btn" id="ctx-attach">
                <span>附加此提交到对话上下文</span>
              </button>`
           : ""
       }
       ${
         canSendMessage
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
        diffBaseInput.value = "";
        diffHeadInput.value = commit.oid;
        remoteSubView = "diff";
        void loadRemoteView(true);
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

/* ==========================================================
   WIRE STATIC CONTROLS
   ========================================================== */
installDocumentSpringDelegation();
bindGraphEvents(localGraphEl, true);
bindGraphEvents(remoteGraphEl, false);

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
  activeFeedBranch = undefined;
  activeFeedPage = 1;
  triggerStageRecoil(wbStage);
  void loadRemoteView(true);
});
remoteRepoInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    activeFeedBranch = undefined;
    activeFeedPage = 1;
    triggerStageRecoil(wbStage);
    void loadRemoteView(true);
  }
});
recentRemoteSelect.addEventListener("change", () => {
  const v = recentRemoteSelect.value;
  recentRemoteSelect.value = "";
  if (v) {
    remoteRepoInput.value = v;
    activeRemoteSlug = v;
    activeFeedBranch = undefined;
    activeFeedPage = 1;
    triggerStageRecoil(wbStage);
    void loadRemoteView(true);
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
    void loadRemoteView(false);
  });
});

$("btn-run-remote-diff").addEventListener("click", () => {
  triggerStageRecoil(wbStage);
  void loadRemoteView(true);
});

// Selection footer buttons
btnSelRichDiff.addEventListener("click", () => {
  if (!selectedCommit) return;
  if (activeMode === "local") {
    void openLocalRichDiffModal(selectedCommit.oid);
  } else {
    diffBaseInput.value = "";
    diffHeadInput.value = selectedCommit.oid;
    remoteSubView = "diff";
    void loadRemoteView(true);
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
    activeFeedBranch = bundle.initialRef;
    diffHeadInput.value = bundle.initialRef;
  }
  if (bundle.initialBase) diffBaseInput.value = bundle.initialBase;
  if (bundle.initialHead) diffHeadInput.value = bundle.initialHead;

  activeMode = bundle.activeMode === "remote" ? "remote" : "local";
  if (bundle.local) {
    renderLocalState(bundle.local, activeMode === "local");
  }
  syncLayoutVisibility();
  if (activeMode === "remote") {
    void loadRemoteView(false);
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
}

let lastAutoRefreshAt = 0;
function quietRefreshLocalMetadata(): void {
  if (activeMode !== "local" || !localState?.isGitRepo || !localState?.resolvedPath) return;
  const now = Date.now();
  if (now - lastAutoRefreshAt < 2500) return;
  lastAutoRefreshAt = now;
  const prevHead = localState.headSha;
  const prevTotal = localState.workingTree?.total ?? 0;
  const prevBranch = localState.currentBranch;
  void transport
    .invoke("app_select_local_repo", { path: localState.resolvedPath })
    .then((res) => {
      if (res.recentPaths) populateRecentPaths(res.recentPaths);
      if (res.local && activeMode === "local") {
        const headChanged = res.local.headSha !== prevHead || res.local.currentBranch !== prevBranch;
        const dirtyChanged = (res.local.workingTree?.total ?? 0) !== prevTotal;
        if (headChanged || dirtyChanged) {
          renderLocalState(res.local, headChanged);
        }
      }
    })
    .catch(() => {
      // ignore background refresh failures
    });
}

window.addEventListener("focus", quietRefreshLocalMetadata);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) quietRefreshLocalMetadata();
});

void boot();
