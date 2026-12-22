/* ==========================================================
   FUSED APIGENE/MCP-APPS GITHUB COMMITS FEED & HUNK DIFF UI
   ========================================================== */

export function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function shortSha(sha?: string): string {
  return sha ? sha.slice(0, 7) : "";
}

export function formatRelTime(dateStr?: string): string {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return dateStr;
  const secs = Math.floor((Date.now() - d.getTime()) / 1000);
  if (secs < 60) return "刚刚";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(days / 365)} 年前`;
}

export function renderUnifiedPatchTable(patch?: string): string {
  if (!patch) {
    return `<div style="padding:12px;color:var(--wb-muted);">暂无文本 Patch（二进制文件或变更过大）</div>`;
  }

  const lines = patch.split("\n");
  const hunks: Array<{
    header: string;
    rows: Array<{ kind: "add" | "del" | "ctx"; oldNum?: number; newNum?: number; text: string }>;
  }> = [];

  let current: (typeof hunks)[number] | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      const m = line.match(/@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      oldLine = m ? parseInt(m[1], 10) - 1 : 0;
      newLine = m ? parseInt(m[2], 10) - 1 : 0;
      current = { header: line, rows: [] };
      hunks.push(current);
    } else if (current) {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        newLine++;
        current.rows.push({ kind: "add", newNum: newLine, text: line });
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        oldLine++;
        current.rows.push({ kind: "del", oldNum: oldLine, text: line });
      } else if (!line.startsWith("\\")) {
        oldLine++;
        newLine++;
        current.rows.push({ kind: "ctx", oldNum: oldLine, newNum: newLine, text: line });
      }
    }
  }

  if (hunks.length === 0) {
    return `<pre style="margin:0;padding:12px;overflow:auto;font-family:var(--wb-mono);font-size:11px;">${escapeHtml(patch)}</pre>`;
  }

  return hunks
    .map(
      (h) => `
      <div class="diff-hunk-block">
        <div class="diff-hunk-head">${escapeHtml(h.header)}</div>
        <div class="diff-table-scroll">
          <table class="diff-table">
            <tbody>
              ${h.rows
                .map((r) => {
                  const rowCls = r.kind === "add" ? "diff-row-add" : r.kind === "del" ? "diff-row-del" : "";
                  return `<tr class="${rowCls}">
                    <td class="diff-num">${r.oldNum ?? ""}</td>
                    <td class="diff-num">${r.newNum ?? ""}</td>
                    <td class="diff-code">${escapeHtml(r.text)}</td>
                  </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      </div>`
    )
    .join("");
}

export function renderGitHubCommitsFeed(
  container: HTMLElement,
  feed: {
    repo: string;
    defaultBranch: string;
    stars?: number;
    description?: string;
    activeRef: string;
    page: number;
    hasMore: boolean;
    branches: string[];
    commits: any[];
  },
  callbacks: {
    onSelectBranch: (branch: string) => void;
    onInspectDiff: (sha: string) => void;
    onPageChange: (nextPage: number) => void;
    onAskAi?: (sha: string, title: string) => void;
  }
): void {
  const branchPills = (feed.branches || []).slice(0, 18);

  container.innerHTML = `
    <div class="gh-feed-header">
      <div>
        <div style="display:flex;align-items:center;gap:8px;">
          <strong style="font-size:14px;">${escapeHtml(feed.repo)}</strong>
          ${feed.stars !== undefined ? `<span class="wb-badge">★ ${feed.stars}</span>` : ""}
        </div>
        ${feed.description ? `<div style="color:var(--wb-muted);margin-top:3px;">${escapeHtml(feed.description)}</div>` : ""}
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        ${branchPills
          .map(
            (b) => `
          <button type="button" class="wb-branch-pill spring-btn ${b === feed.activeRef ? "active" : ""}" data-gh-branch="${escapeHtml(b)}">
            <span class="wb-branch-dot"></span>
            <span>${escapeHtml(b)}</span>
          </button>`
          )
          .join("")}
      </div>
    </div>
    <ul class="gh-commit-list">
      ${(feed.commits || [])
        .map((c) => {
          const sha = c.sha || "";
          const msg = c.commit?.message || "";
          const [title, ...rest] = msg.split("\n");
          const body = rest.join("\n").trim();
          const authorName = c.commit?.author?.name || c.author?.login || "Unknown";
          const avatarUrl = c.author?.avatar_url || "";
          const date = c.commit?.author?.date || "";
          const verified = c.commit?.verification?.verified === true;
          return `
            <li class="gh-commit-card">
              <div style="min-width:0;flex:1;">
                <div class="gh-commit-title">${escapeHtml(title)}</div>
                ${body ? `<div class="gh-commit-body">${escapeHtml(body.slice(0, 220))}${body.length > 220 ? "…" : ""}</div>` : ""}
                <div class="gh-commit-meta">
                  ${avatarUrl ? `<img class="gh-avatar" src="${escapeHtml(avatarUrl)}" alt="" loading="lazy" />` : ""}
                  <strong>${escapeHtml(authorName)}</strong>
                  ${verified ? `<span class="gh-verified">Verified</span>` : ""}
                  <span>${escapeHtml(formatRelTime(date))}</span>
                  <code class="wb-sha-pill">${escapeHtml(shortSha(sha))}</code>
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" data-inspect-sha="${escapeHtml(sha)}">查看 Diff</button>
                ${callbacks.onAskAi ? `<button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" data-ask-sha="${escapeHtml(sha)}" data-ask-title="${escapeHtml(title)}">AI 解读</button>` : ""}
              </div>
            </li>`;
        })
        .join("")}
    </ul>
    <div style="display:flex;justify-content:center;gap:8px;padding:14px;">
      <button type="button" id="gh-prev-page" class="wb-btn wb-btn-secondary spring-btn" ${feed.page <= 1 ? "disabled" : ""}>← 上一页</button>
      <span style="align-self:center;color:var(--wb-muted);">第 ${feed.page} 页</span>
      <button type="button" id="gh-next-page" class="wb-btn wb-btn-secondary spring-btn" ${!feed.hasMore ? "disabled" : ""}>下一页 →</button>
    </div>
  `;

  container.querySelectorAll<HTMLButtonElement>("[data-gh-branch]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const br = btn.dataset.ghBranch;
      if (br) callbacks.onSelectBranch(br);
    });
  });

  container.querySelectorAll<HTMLButtonElement>("[data-inspect-sha]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sha = btn.dataset.inspectSha;
      if (sha) callbacks.onInspectDiff(sha);
    });
  });

  container.querySelectorAll<HTMLButtonElement>("[data-ask-sha]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sha = btn.dataset.askSha;
      const title = btn.dataset.askTitle || "";
      if (sha && callbacks.onAskAi) callbacks.onAskAi(sha, title);
    });
  });

  container.querySelector("#gh-prev-page")?.addEventListener("click", () => {
    if (feed.page > 1) callbacks.onPageChange(feed.page - 1);
  });
  container.querySelector("#gh-next-page")?.addEventListener("click", () => {
    if (feed.hasMore) callbacks.onPageChange(feed.page + 1);
  });
}

export function renderRichCommitDiff(container: HTMLElement, diffData: any): void {
  const files: any[] = diffData?.files || [];
  const totalAdd = files.reduce((s, f) => s + (f.additions || 0), 0);
  const totalDel = files.reduce((s, f) => s + (f.deletions || 0), 0);

  const baseCommit = diffData?.base_commit || {};
  const commits: any[] = diffData?.commits || [];
  const headCommit = commits.length > 0 ? commits[commits.length - 1] : null;

  const baseSha = baseCommit.sha || "";
  const baseTitle = (baseCommit.commit?.message || "").split("\n")[0] || baseSha;
  const headSha = headCommit?.sha || "";
  const headTitle = (headCommit?.commit?.message || "").split("\n")[0] || headSha;

  container.innerHTML = `
    <div class="diff-summary-bar">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        <strong style="font-size:14px;">${escapeHtml(diffData?.repo || diffData?.repoName || "Commit Diff")}</strong>
        <span style="color:var(--wb-muted);">共 ${files.length} 个文件变更</span>
        <span class="diff-stat-add">+${totalAdd}</span>
        <span class="diff-stat-del">-${totalDel}</span>
      </div>
      ${
        diffData?.ahead_by || diffData?.behind_by
          ? `<div style="color:var(--wb-muted);">Ahead ${diffData.ahead_by || 0} · Behind ${diffData.behind_by || 0}</div>`
          : ""
      }
    </div>
    <div class="diff-cards-row">
      <div class="diff-ref-box">
        <div class="diff-ref-label">Base 基准版本 · <code>${escapeHtml(shortSha(baseSha))}</code></div>
        <div style="font-weight:600;margin-top:4px;">${escapeHtml(baseTitle)}</div>
      </div>
      <div class="diff-ref-box">
        <div class="diff-ref-label">Head 目标版本 · <code>${escapeHtml(shortSha(headSha))}</code></div>
        <div style="font-weight:600;margin-top:4px;">${escapeHtml(headTitle)}</div>
      </div>
    </div>
    <div class="diff-files-wrap">
      ${
        files.length === 0
          ? `<div style="padding:24px;text-align:center;color:var(--wb-muted);">没有检测到文件差异</div>`
          : files
              .map((f) => {
                const st = f.status || "modified";
                const cls = st === "added" ? "added" : st === "removed" ? "removed" : st === "renamed" ? "renamed" : "modified";
                const letter = st === "added" ? "A" : st === "removed" ? "D" : st === "renamed" ? "R" : "M";
                return `
                  <div class="diff-file-card">
                    <div class="diff-file-head">
                      <div style="display:flex;align-items:center;gap:8px;min-width:0;">
                        <span class="diff-status-pill ${cls}">${letter}</span>
                        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                          ${f.previous_filename ? `${escapeHtml(f.previous_filename)} → ` : ""}${escapeHtml(f.filename)}
                        </span>
                      </div>
                      <div style="display:flex;gap:8px;flex-shrink:0;">
                        <span class="diff-stat-add">+${f.additions || 0}</span>
                        <span class="diff-stat-del">-${f.deletions || 0}</span>
                      </div>
                    </div>
                    ${renderUnifiedPatchTable(f.patch)}
                  </div>`;
              })
              .join("")
      }
    </div>
  `;
}
