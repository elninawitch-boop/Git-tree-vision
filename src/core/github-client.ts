import { GitHubGitGraphProvider } from "@web-git-graph/web/providers/github";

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
