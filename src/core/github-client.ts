import type { GitGraphRevision } from "@web-git-graph/protocol";
import { GitHubGitGraphProvider } from "@web-git-graph/web/providers/github";

import type { RemoteGitHubOpArgs } from "./types";

export function extractGitHubSlug(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  const httpsMatch = /^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch) return httpsMatch[1];
  const sshMatch = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch) return sshMatch[1];
  return undefined;
}

export function normalizeGitHubSlug(input: string): string {
  const cleaned = input
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^git@github\.com:/i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/");
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error(`无效的 GitHub 仓库标识: "${input}"（格式应为 owner/repo 或 GitHub URL）`);
  }
  return `${parts[0]}/${parts[1]}`;
}

export function createGitHubProvider(
  slug: string,
  getToken: () => Promise<string | undefined>
): GitHubGitGraphProvider {
  return new GitHubGitGraphProvider({
    repository: slug,
    token: getToken,
    pageSize: 80
  });
}

export async function fetchGitHubApi<T>(
  endpoint: string,
  resolveToken: (explicit?: string) => Promise<{ token?: string }>,
  token?: string
): Promise<T> {
  const effective = (await resolveToken(token)).token;
  let res: Response;
  try {
    res = await fetch(`https://api.github.com${endpoint}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Git-Tree-Vision-Workbench/1.0",
        ...(effective ? { Authorization: `Bearer ${effective}` } : {})
      },
      signal: AbortSignal.timeout(15_000)
    });
  } catch (err: any) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw new Error("GitHub API 请求超时（15 秒），请检查网络连接后重试。");
    }
    throw err;
  }
  if (!res.ok) {
    if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
      throw new Error(
        "GitHub API 匿名请求已达速率上限（60次/小时）。请在顶部工具栏点击「Token」配置 GitHub Personal Access Token（提升至 5000次/小时）。"
      );
    }
    const text = await res.text().catch(() => "");
    throw new Error(`GitHub API 请求失败 (${res.status}): ${text.slice(0, 240) || res.statusText}`);
  }
  return (await res.json()) as T;
}

export async function executeRemoteGitHubGraphOp(
  args: RemoteGitHubOpArgs & { op: Exclude<RemoteGitHubOpArgs["op"], "save_token"> },
  slug: string,
  provider: GitHubGitGraphProvider,
  fetchApi: <T>(endpoint: string, token?: string) => Promise<T>
): Promise<unknown> {
  const [owner, repo] = slug.split("/");
  switch (args.op) {
    case "graph_capabilities":
      return provider.getCapabilities();
    case "graph_history":
      return provider.getHistory(args.query ?? {});
    case "graph_details":
      return provider.getCommitDetails(slug, args.revision as GitGraphRevision);
    case "graph_compare":
      return provider.compare(slug, args.base as GitGraphRevision, args.head as GitGraphRevision);
    case "graph_diff":
      return provider.getFileDiff(
        slug,
        args.base as GitGraphRevision,
        args.head as GitGraphRevision,
        args.path || ""
      );
    case "commits_feed": {
      const repoMeta = await fetchApi<any>(`/repos/${owner}/${repo}`);
      const activeRef = args.ref?.trim() || repoMeta.default_branch || "main";
      const page = Math.max(1, args.page || 1);
      const perPage = Math.min(50, Math.max(5, args.perPage || 25));
      const [commits, branches] = await Promise.all([
        fetchApi<any[]>(
          `/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(activeRef)}&per_page=${perPage}&page=${page}`
        ),
        fetchApi<any[]>(`/repos/${owner}/${repo}/branches?per_page=100`).catch(() => [])
      ]);
      return {
        repo: slug,
        defaultBranch: repoMeta.default_branch,
        stars: repoMeta.stargazers_count,
        description: repoMeta.description,
        activeRef,
        page,
        hasMore: commits.length === perPage,
        branches: branches.map((b: any) => b.name),
        commits
      };
    }
    case "commit_diff": {
      const baseStr = typeof args.base === "string" ? args.base.trim() : "";
      const headStr = typeof args.head === "string" ? args.head.trim() : "";
      if (baseStr && headStr) {
        const cmp = await fetchApi<any>(
          `/repos/${owner}/${repo}/compare/${encodeURIComponent(baseStr)}...${encodeURIComponent(headStr)}`
        );
        return { ...cmp, repo: slug, mode: "compare", baseRef: baseStr, headRef: headStr };
      }
      const sha = (args.sha || headStr || "HEAD").trim();
      const commitObj = await fetchApi<any>(
        `/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}`
      );
      const parentSha = commitObj.parents?.[0]?.sha || "";
      return {
        repo: slug,
        mode: "single",
        html_url: commitObj.html_url,
        diff_url: commitObj.html_url ? `${commitObj.html_url}.diff` : "",
        patch_url: commitObj.html_url ? `${commitObj.html_url}.patch` : "",
        base_commit: {
          sha: parentSha || "root",
          html_url: parentSha ? `https://github.com/${slug}/commit/${parentSha}` : "",
          commit: {
            message: parentSha ? `Parent commit ${parentSha.slice(0, 7)}` : "Initial commit root",
            author: { name: commitObj.commit?.author?.name || "", date: commitObj.commit?.author?.date || "" }
          },
          author: commitObj.author
        },
        commits: [commitObj],
        total_commits: 1,
        files: (commitObj.files || []).slice(0, 80)
      };
    }
  }
}
