import {
  buildBranchPickerGroups,
  flattenBranchGroups,
  shouldUseCompactBranchBar,
  updateRecentBranches,
  type BranchPickerItem
} from "./branch-picker";
import { escapeHtml, shortSha } from "./render-github";
import { renderBranchPillHtml } from "./render-helpers";

export interface BranchPickerControllerOptions {
  popover: HTMLElement;
  strip: HTMLElement;
  getLocalState: () => any;
  hideContextMenu: () => void;
  runLocalGitAction: (action: string, extra?: Record<string, unknown>) => Promise<void>;
}

export interface BranchPickerController {
  isOpen: () => boolean;
  close: (restoreFocus?: boolean) => void;
  toggle: () => void;
  renderLocalBarHtml: (local: any) => { compactBar: boolean; html: string };
  bindTrigger: () => void;
  refreshIfOpen: () => void;
}

export function createBranchPickerController(
  opts: BranchPickerControllerOptions
): BranchPickerController {
  const { popover, strip, getLocalState, hideContextMenu, runLocalGitAction } = opts;

  let open = false;
  let query = "";
  let activeIndex = 0;
  let flat: BranchPickerItem[] = [];
  let recentNames: string[] = [];
  let lastSeenBranch: string | undefined;
  let lastSeenRepoId: string | undefined;

  function buildItems(): BranchPickerItem[] {
    const local = getLocalState();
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

  function renderList(): void {
    const listEl = popover.querySelector<HTMLElement>(".wb-bp-list");
    if (!listEl) return;
    const groups = buildBranchPickerGroups(buildItems(), recentNames, query);
    flat = flattenBranchGroups(groups);
    if (activeIndex >= flat.length) activeIndex = Math.max(0, flat.length - 1);
    if (activeIndex < 0) activeIndex = 0;

    if (flat.length === 0) {
      listEl.innerHTML = `<div class="wb-bp-empty">没有匹配的分支</div>`;
      return;
    }

    let html = "";
    let index = 0;
    for (const group of groups) {
      html += `<div class="wb-bp-group">${escapeHtml(group.title)}</div>`;
      for (const item of group.items) {
        const active = index === activeIndex;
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

  function syncHighlight(shouldScroll: boolean): void {
    popover.querySelectorAll<HTMLElement>("[data-bp-index]").forEach((el) => {
      const isActive = Number(el.dataset.bpIndex) === activeIndex;
      el.classList.toggle("is-active", isActive);
      if (isActive && shouldScroll) el.scrollIntoView({ block: "nearest" });
    });
  }

  function position(): void {
    const trigger =
      document.getElementById("btn-branch-picker") || strip.querySelector(".wb-branch-picker-trigger");
    if (!trigger) return;
    const box = trigger.getBoundingClientRect();
    const rect = popover.getBoundingClientRect();
    const left = Math.max(6, Math.min(box.left, window.innerWidth - rect.width - 8));
    let top = box.bottom + 4;
    if (top + rect.height > window.innerHeight - 8) top = Math.max(6, box.top - rect.height - 4);
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
  }

  function close(restoreFocus = false): void {
    if (!open) return;
    open = false;
    popover.hidden = true;
    popover.innerHTML = "";
    const trigger = document.getElementById("btn-branch-picker");
    trigger?.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger?.focus();
  }

  function chooseItem(index: number): void {
    const item = flat[index];
    if (!item) return;
    close(false);
    if (item.kind === "remote") {
      void runLocalGitAction("checkout", { target: item.name, createTracking: true });
    } else {
      if (item.name === getLocalState()?.currentBranch) return;
      void runLocalGitAction("checkout", { target: item.name });
    }
  }

  function toggle(): void {
    if (open) {
      close(true);
      return;
    }
    hideContextMenu();
    query = "";
    open = true;
    flat = flattenBranchGroups(buildBranchPickerGroups(buildItems(), recentNames, ""));
    const currentIndex = flat.findIndex((item) => item.isCurrent);
    activeIndex = currentIndex >= 0 ? currentIndex : 0;

    popover.innerHTML = `
      <div class="wb-bp-search-wrap">
        <input type="text" class="wb-bp-search" placeholder="搜索分支名（本地 / 远程）…" aria-label="搜索分支名" autocomplete="off" />
      </div>
      <div class="wb-bp-list" role="listbox" aria-label="分支选项"></div>
      <div class="wb-bp-footer"><span>↑↓ 移动 · Enter 检出</span><span>Esc 关闭</span></div>
    `;
    popover.hidden = false;

    const listEl = popover.querySelector<HTMLElement>(".wb-bp-list")!;
    const searchInput = popover.querySelector<HTMLInputElement>(".wb-bp-search")!;

    listEl.addEventListener("click", (e) => {
      e.stopPropagation();
      const row = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-bp-index]");
      if (!row) return;
      const idx = Number(row.dataset.bpIndex);
      if (Number.isInteger(idx)) chooseItem(idx);
    });

    listEl.addEventListener("mouseover", (e) => {
      const row = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-bp-index]");
      if (!row) return;
      const idx = Number(row.dataset.bpIndex);
      if (Number.isInteger(idx) && idx !== activeIndex) {
        activeIndex = idx;
        syncHighlight(false);
      }
    });

    searchInput.addEventListener("input", () => {
      query = searchInput.value;
      activeIndex = 0;
      renderList();
    });

    renderList();
    document.getElementById("btn-branch-picker")?.setAttribute("aria-expanded", "true");
    position();
    searchInput.focus();
  }

  // Persistent popover container: bind keyboard listener ONCE at controller init (never inside toggle).
  popover.addEventListener("keydown", (e) => {
    if (!open) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      if (flat.length === 0) return;
      const delta = e.key === "ArrowDown" ? 1 : -1;
      activeIndex = (activeIndex + delta + flat.length) % flat.length;
      syncHighlight(true);
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (flat[activeIndex]) chooseItem(activeIndex);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  });

  document.addEventListener("click", (e) => {
    if (!open) return;
    const target = e.target as Node | null;
    if (target && !popover.contains(target) && !strip.contains(target)) {
      close(false);
    }
  });
  window.addEventListener("resize", () => close(false));

  function renderLocalBarHtml(local: any): { compactBar: boolean; html: string } {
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
    if (currentRepoId !== lastSeenRepoId) {
      lastSeenRepoId = currentRepoId;
      recentNames = [];
      lastSeenBranch = currentLocalBranchName;
      close(false);
    } else if (currentLocalBranchName !== lastSeenBranch) {
      if (lastSeenBranch !== undefined) {
        recentNames = updateRecentBranches(recentNames, lastSeenBranch, currentLocalBranchName);
      }
      lastSeenBranch = currentLocalBranchName;
    }

    const compactBar = shouldUseCompactBranchBar(branches.length);
    if (!compactBar) close(false);
    let html = "";

    if (compactBar) {
      const currentLabel =
        local.detachedHead && local.headSha
          ? `HEAD@${shortSha(local.headSha)}`
          : local.currentBranch || "main";
      html += `
        <button type="button" id="btn-branch-picker" class="wb-branch-pill wb-branch-picker-trigger spring-btn active" aria-haspopup="listbox" aria-expanded="${open ? "true" : "false"}" title="选择分支（支持搜索与方向键）">
          <span class="wb-branch-dot"></span>
          <span class="wb-branch-trigger-label">${escapeHtml(currentLabel)}</span>
          <span class="wb-branch-caret" aria-hidden="true">▾</span>
        </button>`;
      const pickedRecent = recentNames
        .filter((name) => name !== local.currentBranch && branches.some((b) => b.name === name))
        .slice(0, 2);
      for (const name of pickedRecent) {
        const found = branches.find((b) => b.name === name)!;
        html += renderBranchPillHtml({
          name: found.name,
          ...(found.track ? { track: found.track } : {}),
          isCurrent: false
        });
      }
    } else {
      if (local.detachedHead && local.headSha) {
        html += `
          <button type="button" class="wb-branch-pill spring-btn active" title="当前处于游离 HEAD 状态">
            <span class="wb-branch-dot"></span>
            <span>HEAD@${escapeHtml(shortSha(local.headSha))}</span>
          </button>`;
      }

      if (branches.length === 0 && !local.detachedHead) {
        html += `
          <button type="button" class="wb-branch-pill spring-btn active">
            <span class="wb-branch-dot"></span>
            <span>${escapeHtml(local.currentBranch || "main")} (尚无提交)</span>
          </button>`;
      } else {
        for (const b of branches) {
          html += renderBranchPillHtml(b);
        }
      }
    }

    return { compactBar, html };
  }

  return {
    isOpen: () => open,
    close,
    toggle,
    renderLocalBarHtml,
    bindTrigger: () => {
      strip.querySelector<HTMLButtonElement>("#btn-branch-picker")?.addEventListener("click", (e) => {
        e.stopPropagation();
        toggle();
      });
    },
    refreshIfOpen: () => {
      if (open) {
        renderList();
        position();
      }
    }
  };
}
