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
import { App, applyDocumentTheme, applyHostFonts } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

import "./styles.css";
import {
  InteractiveGitCanvas,
  type CanvasActionPayload,
  type CanvasData,
  type CanvasInProgress
} from "./canvas";
import {
  escapeHtml,
  renderGitHubCommitsFeed,
  renderRichCommitDiff,
  shortSha
} from "./render-github";
import {
  installDocumentSpringDelegation,
  instrumentWebGitGraphShadow,
  isHapticEnabled,
  setHapticEnabled,
  triggerForceFeedback,
  triggerStageRecoil
} from "./tactile";

/* ==========================================================
   MCP APP CONNECTION & CALL HELPER
   ========================================================== */
const app = new App(
  { name: "Git Graph", version: "1.0.0" },
  {}
);

async function callServer<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const errText =
      res.content
        ?.map((c: any) => ("text" in c ? c.text : ""))
        .filter(Boolean)
        .join("\n") || "调用插件服务失败";
    throw new Error(errText);
  }
  return (res.structuredContent ?? {}) as T;
}

function cleanRefText(value?: string): string {
  return (value || "").replace(/^[◇≋↗⑂]\s*/u, "").trim();
}

/* ==========================================================
   CUSTOM <web-git-graph> PROVIDERS OVER MCP TOOLS
   ========================================================== */
class McpLocalGitGraphProvider implements GitGraphProvider {
  constructor(
    private readonly repositoryId: string,
    private readonly repoPath?: string
  ) {}

  private async callOp<T>(
    op: "capabilities" | "history" | "details" | "compare" | "diff",
    extra: Record<string, unknown> = {}
  ): Promise<T> {
    const res = await callServer<{ data: T }>("app_local_graph_op", {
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

class McpRemoteGitGraphProvider implements GitGraphProvider {
  private firstLoadReset: boolean;
  constructor(
    private readonly repoSlug: string,
    resetCache = false
  ) {
    this.firstLoadReset = resetCache;
  }

  async getCapabilities(): Promise<GitGraphCapabilities> {
    const res = await callServer<{ data: GitGraphCapabilities }>("app_remote_github", {
      op: "graph_capabilities",
      repo: this.repoSlug
    });
    return res.data;
  }

  async getHistory(request?: GitGraphHistoryRequest): Promise<GitGraphPage> {
    const { signal: _sig, ...serializable } = request ?? {};
    const reset = this.firstLoadReset;
    this.firstLoadReset = false;
    const res = await callServer<{ data: GitGraphPage }>("app_remote_github", {
      op: "graph_history",
      repo: this.repoSlug,
      resetCache: reset,
      query: serializable
    });
    return res.data;
  }

  async getCommitDetails(_repoId: string | undefined, revision: GitGraphRevision): Promise<GitGraphCommitDetails> {
    const res = await callServer<{ data: GitGraphCommitDetails }>("app_remote_github", {
      op: "graph_details",
      repo: this.repoSlug,
      revision
    });
    return res.data;
  }

  async compare(_repoId: string | undefined, base: GitGraphRevision, head: GitGraphRevision): Promise<GitGraphComparison> {
    const res = await callServer<{ data: GitGraphComparison }>("app_remote_github", {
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
    const res = await callServer<{ data: GitGraphFileDiff }>("app_remote_github", {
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
const btnRemoteBranches = $<HTMLButtonElement>("btn-remote-branches");
const btnNewBranch = $<HTMLButtonElement>("btn-new-branch");
const worktreeBadge = $("worktree-badge");
const btnStashPush = $<HTMLButtonElement>("btn-stash-push");
const btnStashPop = $<HTMLButtonElement>("btn-stash-pop");
const btnGitFetch = $<HTMLButtonElement>("btn-git-fetch");
const btnGitPull = $<HTMLButtonElement>("btn-git-pull");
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
  applyDocumentTheme(theme);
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
  const branches: Array<{ name: string; sha: string; track?: string; isCurrent: boolean }> = local.localBranches || [];
  let pillsHtml = "";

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
      pillsHtml += `
        <button type="button" class="wb-branch-pill spring-btn ${b.isCurrent ? "active" : ""}" data-checkout-branch="${escapeHtml(b.name)}" title="${b.isCurrent ? "当前所在分支" : `点击切换到分支 ${b.name}`}">
          <span class="wb-branch-dot"></span>
          <span>${escapeHtml(b.name)}</span>
          ${b.track ? `<span class="wb-branch-track">${escapeHtml(b.track)}</span>` : ""}
        </button>`;
    }
  }
  branchPillsStrip.innerHTML = pillsHtml;

  branchPillsStrip.querySelectorAll<HTMLButtonElement>("[data-checkout-branch]").forEach((pill) => {
    pill.addEventListener("click", () => {
      const target = pill.dataset.checkoutBranch;
      if (!target || target === localState?.currentBranch) return;
      void runLocalGitAction("checkout", { target });
    });
  });

  // Remote branches button
  const remBranches: Array<{ name: string; sha: string }> = local.remoteBranches || [];
  btnRemoteBranches.hidden = remBranches.length === 0;
  if (remBranches.length > 0) {
    btnRemoteBranches.textContent = `远程分支 (${remBranches.length}) ▾`;
  }

  // Working tree & stash status
  const wt = local.workingTree || { total: 0, stashCount: 0 };
  worktreeBadge.hidden = wt.total === 0;
  if (wt.total > 0) {
    worktreeBadge.textContent = `未提交改动: ${wt.total}`;
  }
  btnStashPush.hidden = wt.total === 0;
  btnStashPop.hidden = (wt.stashCount || 0) === 0;
  if (wt.stashCount > 0) {
    btnStashPop.textContent = `恢复 Stash (${wt.stashCount})`;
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
      localGraphEl.provider = new McpLocalGitGraphProvider(local.repoId, local.resolvedPath);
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
  onAskAiConflict: (inProgress: CanvasInProgress) => {
    const files = inProgress.conflictedFiles.join(", ") || "(请在工作区检查冲突状态)";
    if (canSendMessage) {
      void app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: `我在仓库 ${localState?.resolvedPath || ""} 执行 ${inProgress.kind || "git"} 时遇到了代码冲突，冲突文件：${files}。请帮我查看并解决这些冲突，完成后我再点击「继续完成」。`
          }
        ]
      });
    } else {
      showToast(`请先在编辑器解决冲突文件：${files}，再点「继续完成」`, true);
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
  onShowToast: showToast
});

async function loadLocalCanvasData(): Promise<void> {
  if (!localState?.isGitRepo || !localState?.repoId) return;
  try {
    const res = await callServer<{ data: CanvasData }>("app_local_graph_op", {
      op: "canvas_data",
      repositoryId: localState.repoId,
      repoPath: localState.resolvedPath,
      limit: 26
    });
    localCanvas.setData(res.data);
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
    const res = await callServer("app_select_local_repo", { path: trimmed });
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
    const res = await callServer("app_git_action", {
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
        remoteGraphEl.provider = new McpRemoteGitGraphProvider(slug, forceRefresh);
      }
    } else if (remoteSubView === "commits") {
      remoteCommitsWrap.innerHTML = `<div style="padding:32px;text-align:center;color:var(--wb-muted);">正在从 GitHub 加载提交流…</div>`;
      const res = await callServer("app_remote_github", {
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
              void app.sendMessage({
                role: "user",
                content: [
                  {
                    type: "text",
                    text: `请帮我分析 GitHub 仓库 ${slug} 的提交 ${sha.slice(0, 7)}（"${title}"）的主要变更和影响。`
                  }
                ]
              });
            }
          : undefined
      });
    } else if (remoteSubView === "diff") {
      remoteDiffWrap.innerHTML = `<div style="padding:32px;text-align:center;color:var(--wb-muted);">正在加载 GitHub Diff 对比数据…</div>`;
      const baseVal = diffBaseInput.value.trim();
      const headVal = diffHeadInput.value.trim() || "HEAD";
      const res = await callServer("app_remote_github", {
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
      localGraphEl.provider = new McpLocalGitGraphProvider(localState.repoId, localState.resolvedPath);
    }
    if (triggerLoad) {
      const targetPath = localState?.resolvedPath || localPathInput.value.trim();
      if (targetPath) {
        await selectLocalPath(targetPath, false);
      } else {
        try {
          const stateRes = await callServer("app_get_state", {});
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
    modalBox.innerHTML = `
      <div class="wb-modal-header">
        <span>选择本地仓库或项目目录</span>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="mdl-close">✕</button>
      </div>
      <div class="wb-modal-body">
        <div style="padding:16px;color:var(--wb-muted);text-align:center;">正在读取目录…</div>
      </div>`;
    modalBox.querySelector("#mdl-close")?.addEventListener("click", closeModal);

    try {
      const data = await callServer("app_browse_dirs", { path: dirPath });
      modalBox.innerHTML = `
        <div class="wb-modal-header">
          <span>浏览本地目录</span>
          <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="mdl-close">✕</button>
        </div>
        <div class="wb-modal-body">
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
      <span>详尽代码对比视图 (MCP Apps Diff)</span>
      <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="rd-close">✕</button>
    </div>
    <div class="wb-modal-body" id="rd-body" style="padding:0;">
      <div style="padding:28px;text-align:center;color:var(--wb-muted);">正在解析提交差异…</div>
    </div>
  `;
  modalBox.querySelector("#rd-close")?.addEventListener("click", closeModal);

  try {
    const res = await callServer("app_local_graph_op", {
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
        公开仓库无需 Token 即可直接浏览（上限 60 次/小时）。若触发速率限制或需查看私有仓库，可在下方填入只读 PAT（保存在本机插件数据目录，留空保存可清除）。
      </p>
      <input id="tk-input" class="wb-input" type="password" placeholder="ghp_... 或 github_pat_..." />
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
    closeModal();
    await callServer("app_remote_github", { op: "save_token", token: val });
    showToast(val.trim() ? "已保存 GitHub Token" : "已清除已保存的 GitHub Token");
    if (activeMode === "remote") void loadRemoteView(true);
  });
}

/* ==========================================================
   CONTEXT MENUS & GRAPH EVENT BRIDGING
   ========================================================== */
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
              <span>⚡ 检出 ${escapeHtml(refText)}</span>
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
      void callServer("app_select_local_repo", { path: targetPath })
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

  // Open file in Antigravity's native file tab on double-click / modifier or let inline diff work cleanly
  graphEl.addEventListener("gitgraph-file-open", (ev) => {
    if (!isLocal || !localState?.resolvedPath) return;
    // Also offer a quick toast action to open the file directly in Antigravity's side pane editor!
    const relPath = ev.detail.change.path;
    const fullWinPath = `${localState.resolvedPath.replace(/\\/g, "/")}/${relPath.replace(/^\/+/, "")}`;
    const fileUri = /^[a-zA-Z]:\//.test(fullWinPath) ? `file:///${fullWinPath}` : `file://${fullWinPath}`;
    toastBar.className = "wb-toast";
    toastBar.innerHTML = `
      <span>正在查看变更: <code>${escapeHtml(relPath)}</code></span>
      <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="open-host-file">在编辑器打开文件 ↗</button>
    `;
    toastBar.hidden = false;
    toastBar.querySelector("#open-host-file")?.addEventListener("click", async () => {
      try {
        await app.request(
          {
            method: "com.google.antigravity/toggle-aux-pane",
            params: { tabType: "fileView", uri: fileUri }
          },
          z.object({ isError: z.boolean().optional() }).passthrough()
        );
      } catch {
        showToast("当前全屏视图无侧边栏，请在对话侧边面板中使用打开文件功能", true);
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
                   <span>⚡ 切换到分支 ${escapeHtml(shortName)}</span>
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
                <span>让 Antigravity 分析此提交</span>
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
  await app.updateModelContext({
    content: [
      {
        type: "text",
        text: `[Git Commit Context]\nRepository: ${repoLabel}\nCommit: ${commit.oid}\nAuthor: ${commit.author?.name || "Unknown"}\nDate: ${commit.authoredAt || commit.committedAt || ""}\nMessage:\n${commit.message}`
      }
    ]
  });
  showToast(`已将提交 ${shortSha(commit.oid)} 附加到下一条消息上下文`);
}

async function askAiAboutCommit(commit: GitGraphCommit, isLocal: boolean): Promise<void> {
  const repoLabel = isLocal ? `本地仓库 ${localState?.resolvedPath}` : `GitHub 仓库 ${activeRemoteSlug}`;
  await app.sendMessage({
    role: "user",
    content: [
      {
        type: "text",
        text: `请帮我查看并解读 ${repoLabel} 中的提交 ${commit.oid.slice(0, 8)}（"${commit.message.split("\n")[0]}"）所做的具体改动。`
      }
    ]
  });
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
  btnToggleHaptic.textContent = next ? "⚡ 力反馈" : "⚡ 静音弹簧";
  if (next) triggerForceFeedback("branch-lock");
});

btnNewBranch.addEventListener("click", () => openNewBranchModal());
btnStashPush.addEventListener("click", () => void runLocalGitAction("stash_push"));
btnStashPop.addEventListener("click", () => void runLocalGitAction("stash_pop"));
btnGitFetch.addEventListener("click", () => void runLocalGitAction("fetch"));
btnGitPull.addEventListener("click", () => void runLocalGitAction("pull"));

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
    void callServer("app_select_local_repo", { path: bundle.local.resolvedPath })
      .then((res) => {
        if (res.recentPaths) populateRecentPaths(res.recentPaths);
        if (res.local && activeMode === "local") renderLocalState(res.local, false);
      })
      .catch(() => {
        // ignore silent metadata refresh error
      });
  }
}

app.ontoolresult = (result) => {
  if (result.structuredContent) {
    hydrateBundle(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme && !userOverrodeTheme) {
    applyPureBlackOrWhiteTheme(ctx.theme === "light" ? "light" : "dark");
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
};

async function boot(): Promise<void> {
  await app.connect();
  const caps = app.getHostCapabilities();
  canSendMessage = Boolean(caps?.message);
  canUpdateContext = Boolean(caps?.updateModelContext);

  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyPureBlackOrWhiteTheme(ctx.theme === "light" ? "light" : "dark");
  } else {
    applyPureBlackOrWhiteTheme("dark");
  }
  if (ctx?.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }

  // Fallback if launched without immediate ontoolresult payload
  setTimeout(async () => {
    if (!hydrated) {
      try {
        const fallback = await callServer("app_get_state", {});
        if (!hydrated) hydrateBundle(fallback);
      } catch (err: any) {
        showToast(err?.message || String(err), true);
      }
    }
  }, 180);
}

void boot();
