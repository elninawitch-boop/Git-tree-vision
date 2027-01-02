import path from "node:path";

import type {
  CommitSearchFilter,
  CommitSearchResponse,
  CommitSearchResultItem,
  RunGitFn
} from "./types";

const LOG_FORMAT = "--format=%H%x09%P%x09%an%x09%ae%x09%aI%x09%s%x09%D";

function validateSearchRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) {
    throw new Error(`非法搜索引用: ${trimmed}`);
  }
  return trimmed;
}

export function validateRepoRelativePath(repoRoot: string, filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  if (trimmed.includes("\0")) {
    throw new Error("文件路径包含非法字符");
  }
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error("筛选文件路径必须为仓库相对路径");
  }
  const normalizedRoot = path.resolve(repoRoot);
  const resolved = path.resolve(normalizedRoot, trimmed);
  const rel = path.relative(normalizedRoot, resolved);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("筛选文件路径不能超出仓库根目录");
  }
  return trimmed.replace(/\\/g, "/");
}

export function validateDateSpec(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (
    trimmed.length > 64 ||
    trimmed.startsWith("-") ||
    /[\0\r\n]/.test(trimmed) ||
    !/^[0-9a-zA-Z\s:+\-./,_]+$/.test(trimmed)
  ) {
    throw new Error(`非法${label}格式: ${trimmed}`);
  }
  return trimmed;
}

export function validateAuthorFilter(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length > 200 || /[\0\r\n]/.test(trimmed)) {
    throw new Error("非法作者筛选条件");
  }
  return trimmed;
}

export function buildCommitSearchGitArgs(filter: CommitSearchFilter): string[] {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
  const args = [
    "--no-optional-locks",
    "--literal-pathspecs",
    "log",
    `--max-count=${limit + 1}`,
    "--regexp-ignore-case",
    "--fixed-strings",
    LOG_FORMAT
  ];

  const text = filter.text?.trim();
  if (text) {
    args.push(`--grep=${text}`);
  }
  const author = filter.author?.trim();
  if (author) {
    args.push(`--author=${author}`);
  }
  const ref = filter.ref ? validateSearchRef(filter.ref) : "";
  if (ref) {
    args.push(ref);
  } else {
    args.push("--branches", "--remotes", "--tags");
  }

  args.push("--");
  const filePath = filter.filePath?.trim();
  if (filePath) {
    args.push(filePath.replace(/\\/g, "/"));
  }
  return args;
}

export function parseCommitSearchOutput(stdout: string): CommitSearchResultItem[] {
  if (!stdout) return [];
  const items: CommitSearchResultItem[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 6) continue;
    const [oid, parentsRaw, authorName, authorEmail, authoredAt, ...rest] = parts;
    if (!oid) continue;
    const refsRaw = parts.length >= 7 ? (rest.pop() ?? "") : "";
    const subject = rest.join("\t") || "(无提交说明)";
    const refs = refsRaw
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean);
    items.push({
      oid,
      parents: (parentsRaw || "").split(" ").filter(Boolean),
      authorName: authorName || "Unknown",
      authorEmail: authorEmail || "",
      authoredAt: authoredAt || "",
      subject,
      refs
    });
  }
  return items;
}

export async function searchLocalCommits(
  repoRoot: string,
  filter: CommitSearchFilter,
  runGit: RunGitFn
): Promise<CommitSearchResponse> {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
  const sanitizedFilter: CommitSearchFilter = {
    text: filter.text?.trim() || undefined,
    author: filter.author?.trim() || undefined,
    ref: filter.ref ? validateSearchRef(filter.ref) : undefined,
    filePath: filter.filePath ? validateRepoRelativePath(repoRoot, filter.filePath) : undefined,
    limit
  };

  const res = await runGit(repoRoot, buildCommitSearchGitArgs(sanitizedFilter), {
    allowFailure: true
  });
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    if (/does not have any commits yet|your current branch .* does not have any commits/i.test(errText)) {
      return { repoRoot: path.resolve(repoRoot), total: 0, truncated: false, commits: [] };
    }
    throw new Error(errText || "搜索提交失败");
  }
  let commits = parseCommitSearchOutput(res.stdout);

  // Allow direct SHA / SHA-prefix lookup when searching by hex token without extra filters.
  const qText = sanitizedFilter.text;
  if (
    qText &&
    /^[0-9a-f]{4,40}$/i.test(qText) &&
    !sanitizedFilter.author &&
    !sanitizedFilter.filePath
  ) {
    const revRes = await runGit(
      repoRoot,
      ["rev-parse", "--verify", "--quiet", `${qText}^{commit}`],
      { allowFailure: true }
    );
    const exactSha = revRes.code === 0 ? revRes.stdout.trim() : "";
    if (exactSha && !commits.some((c) => c.oid === exactSha)) {
      const singleRes = await runGit(
        repoRoot,
        ["--no-optional-locks", "log", "-1", LOG_FORMAT, exactSha],
        { allowFailure: true }
      );
      if (singleRes.code === 0) {
        const [single] = parseCommitSearchOutput(singleRes.stdout);
        if (single) {
          commits = [single, ...commits];
        }
      }
    }
  }

  const truncated = commits.length > limit;
  if (truncated) {
    commits = commits.slice(0, limit);
  }
  return {
    repoRoot: path.resolve(repoRoot),
    total: commits.length,
    truncated,
    commits
  };
}
