import type { WorkingTreeFileDiff } from "../core/types";
import { escapeHtml } from "./render-github";

export interface DiffFileFlags {
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export function renderWorkingTreeDiffHtml(
  diff: WorkingTreeFileDiff | null,
  activeMode: "unstaged" | "staged" | "untracked",
  filePath: string,
  flags: DiffFileFlags,
  loading = false
): string {
  const showTabs = !flags.untracked;
  const unstagedDisabled = !flags.unstaged && activeMode !== "unstaged";
  const stagedDisabled = !flags.staged && activeMode !== "staged";
  const wholeAction = activeMode === "staged" ? "unstage_file" : "stage_file";
  const wholeLabel = activeMode === "staged" ? "− 取消暂存整文件" : "+ 暂存整文件";

  const headHtml = `
    <div class="wb-diff-toolbar">
      <div class="wb-diff-file-title" title="${escapeHtml(filePath)}">${escapeHtml(filePath)}</div>
      <div class="wb-diff-toolbar-actions">
        ${
          showTabs
            ? `<div class="wb-diff-tabs">
                 <button type="button" class="wb-diff-tab ${activeMode === "unstaged" ? "active" : ""}" data-diff-tab="unstaged" ${unstagedDisabled ? "disabled" : ""}>未暂存</button>
                 <button type="button" class="wb-diff-tab ${activeMode === "staged" ? "active" : ""}" data-diff-tab="staged" ${stagedDisabled ? "disabled" : ""}>已暂存</button>
               </div>`
            : `<span class="wb-commit-status-tag untracked">未跟踪新文件</span>`
        }
        <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" data-whole-file-action="${wholeAction}">${wholeLabel}</button>
      </div>
    </div>
  `;

  if (loading) {
    return `${headHtml}<div class="wb-diff-empty">正在读取文件差异…</div>`;
  }
  if (!diff) {
    return `${headHtml}<div class="wb-diff-empty">请选择左侧文件查看 Diff 与代码块暂存</div>`;
  }
  if (diff.binary) {
    return `${headHtml}<div class="wb-diff-empty">二进制文件暂不支持块级 Diff 预览，可直接点击右上角暂存或取消暂存整个文件。</div>`;
  }
  if (diff.hunks.length === 0) {
    return `${headHtml}<div class="wb-diff-empty">${
      activeMode === "staged"
        ? "当前文件暂无已暂存的改动。"
        : "当前文件暂无未暂存的改动。"
    }</div>`;
  }

  const hunksHtml = diff.hunks
    .map((hunk) => {
      const hunkBtn =
        activeMode === "unstaged"
          ? `<button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" data-hunk-action="stage" data-hunk-idx="${hunk.index}">+ 暂存此块</button>`
          : activeMode === "staged"
            ? `<button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" data-hunk-action="unstage" data-hunk-idx="${hunk.index}">− 取消暂存</button>`
            : "";

      const rowsHtml = hunk.lines
        .map((line) => {
          const rowCls =
            line.type === "add"
              ? "add"
              : line.type === "del"
                ? "del"
                : line.type === "meta"
                  ? "meta"
                  : "ctx";
          const sign =
            line.type === "add"
              ? "+"
              : line.type === "del"
                ? "-"
                : line.type === "meta"
                  ? " "
                  : " ";
          const oldNum = line.oldLine !== undefined ? String(line.oldLine) : "";
          const newNum = line.newLine !== undefined ? String(line.newLine) : "";
          return `
            <tr class="wb-diff-line ${rowCls}">
              <td class="wb-diff-ln">${oldNum}</td>
              <td class="wb-diff-ln">${newNum}</td>
              <td class="wb-diff-sign">${sign}</td>
              <td class="wb-diff-code">${escapeHtml(line.content)}</td>
            </tr>`;
        })
        .join("");

      return `
        <div class="wb-hunk-card">
          <div class="wb-hunk-head">
            <code class="wb-hunk-header-text">${escapeHtml(hunk.header.replace(/\r$/, ""))}</code>
            ${hunkBtn}
          </div>
          <div class="wb-hunk-scroll">
            <table class="wb-hunk-table"><tbody>${rowsHtml}</tbody></table>
          </div>
        </div>`;
    })
    .join("");

  const truncatedBanner = diff.truncated
    ? `<div class="wb-diff-truncated">文件差异过大，已截断预览；如需操作完整内容请直接暂存整文件或在终端处理。</div>`
    : "";

  return `${headHtml}${truncatedBanner}<div class="wb-hunks-wrap">${hunksHtml}</div>`;
}
