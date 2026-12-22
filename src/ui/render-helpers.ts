import { escapeHtml } from "./render-github";

export { escapeHtml };

export interface BranchPillInput {
  name: string;
  track?: string;
  isCurrent: boolean;
}

export function renderBranchPillHtml(branch: BranchPillInput): string {
  const pillTitle = branch.isCurrent ? "当前所在分支" : `点击切换到分支 ${branch.name}`;
  return `
        <button type="button" class="wb-branch-pill spring-btn ${branch.isCurrent ? "active" : ""}" data-checkout-branch="${escapeHtml(branch.name)}" title="${escapeHtml(pillTitle)}">
          <span class="wb-branch-dot"></span>
          <span>${escapeHtml(branch.name)}</span>
          ${branch.track ? `<span class="wb-branch-track">${escapeHtml(branch.track)}</span>` : ""}
        </button>`;
}
