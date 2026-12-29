import type { WebGitGraphElement } from "@web-git-graph/web";

import { TransportRemoteGitGraphProvider } from "./graph-providers";
import {
  escapeHtml,
  renderGitHubCommitsFeed,
  renderRichCommitDiff
} from "./render-github";
import { triggerStageRecoil } from "./tactile";
import type { Transport } from "./transport";

export interface RemoteViewControllerOptions {
  transport: Transport;
  remoteGraphEl: WebGitGraphElement;
  remoteCommitsWrap: HTMLElement;
  remoteDiffWrap: HTMLElement;
  remoteRepoInput: HTMLInputElement;
  diffBaseInput: HTMLInputElement;
  diffHeadInput: HTMLInputElement;
  wbStage: HTMLElement;
  getActiveRemoteSlug: () => string;
  setActiveRemoteSlug: (slug: string) => void;
  getRemoteSubView: () => "graph" | "commits" | "diff";
  setRemoteSubView: (view: "graph" | "commits" | "diff") => void;
  getCanSendMessage: () => boolean;
  syncLayoutVisibility: () => void;
  populateRecentRemotes: (remotes: string[]) => void;
  showToast: (msg: string, isError?: boolean) => void;
}

export interface RemoteViewController {
  load: (forceRefresh?: boolean) => Promise<void>;
  resetFeed: (branch?: string) => void;
  openCommitDiff: (oid: string) => void;
}

export function createRemoteViewController(
  opts: RemoteViewControllerOptions
): RemoteViewController {
  const {
    transport,
    remoteGraphEl,
    remoteCommitsWrap,
    remoteDiffWrap,
    remoteRepoInput,
    diffBaseInput,
    diffHeadInput,
    wbStage,
    getActiveRemoteSlug,
    setActiveRemoteSlug,
    getRemoteSubView,
    setRemoteSubView,
    getCanSendMessage,
    syncLayoutVisibility,
    populateRecentRemotes,
    showToast
  } = opts;

  let currentRemoteLoadedGraph: string | undefined;
  let activeFeedBranch: string | undefined;
  let activeFeedPage = 1;

  async function load(forceRefresh = false): Promise<void> {
    const slug = (remoteRepoInput.value || getActiveRemoteSlug()).trim();
    if (!slug) return;
    setActiveRemoteSlug(slug);
    remoteRepoInput.value = slug;
    syncLayoutVisibility();

    try {
      const subView = getRemoteSubView();
      if (subView === "graph") {
        if (currentRemoteLoadedGraph !== slug || forceRefresh) {
          currentRemoteLoadedGraph = slug;
          remoteGraphEl.provider = new TransportRemoteGitGraphProvider(transport, slug, forceRefresh);
        }
      } else if (subView === "commits") {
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
            void load(false);
          },
          onInspectDiff: (sha) => {
            openCommitDiff(sha);
          },
          onPageChange: (nextPage) => {
            activeFeedPage = nextPage;
            void load(false);
          },
          onAskAi: getCanSendMessage()
            ? (sha, title) => {
                void transport.sendMessage(
                  `请帮我分析 GitHub 仓库 ${slug} 的提交 ${sha.slice(0, 7)}（"${title}"）的主要变更和影响。`
                );
              }
            : undefined
        });
      } else if (subView === "diff") {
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
      const subView = getRemoteSubView();
      if (subView === "commits") {
        remoteCommitsWrap.innerHTML = `<div style="padding:28px;text-align:center;color:var(--wb-danger);">${escapeHtml(msg)}</div>`;
      } else if (subView === "diff") {
        remoteDiffWrap.innerHTML = `<div style="padding:28px;text-align:center;color:var(--wb-danger);">${escapeHtml(msg)}</div>`;
      }
    }
  }

  function resetFeed(branch?: string): void {
    activeFeedBranch = branch;
    activeFeedPage = 1;
  }

  function openCommitDiff(oid: string): void {
    diffBaseInput.value = "";
    diffHeadInput.value = oid;
    setRemoteSubView("diff");
    triggerStageRecoil(wbStage);
    void load(true);
  }

  return {
    load,
    resetFeed,
    openCommitDiff
  };
}
