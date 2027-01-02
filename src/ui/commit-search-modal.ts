import type { CommitSearchResponse } from "../core/types";
import { escapeHtml, shortSha } from "./render-github";
import type { Transport } from "./transport";

export interface CommitSearchModalContext {
  transport: Transport;
  modalBackdrop: HTMLElement;
  modalBox: HTMLElement;
  getLocalState: () => any;
  closeModal: () => void;
  showToast: (msg: string, isError?: boolean) => void;
  openLocalRichDiffModal: (headOid: string, baseOid?: string) => Promise<void>;
  openNewBranchModal: (startPoint?: string) => void;
  runLocalGitAction: (action: "checkout", opts: { target?: string }) => Promise<void>;
  onLocateInCanvas?: (oid: string, subject?: string) => Promise<void> | void;
}

function formatShortDate(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function openCommitSearchModal(
  ctx: CommitSearchModalContext,
  initialText = ""
): void {
  const localState = ctx.getLocalState();
  if (!localState?.isGitRepo || !localState?.resolvedPath) return;

  const localBranches: Array<{ name: string; isCurrent?: boolean }> =
    localState.localBranches || [];

  ctx.modalBackdrop.hidden = false;
  ctx.modalBox.className = "wb-modal wide";
  ctx.modalBox.innerHTML = `
    <div class="wb-modal-header">
      <span>筛选与搜索提交 (git log)</span>
      <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="cs-close">✕</button>
    </div>
    <div class="wb-modal-body" style="display:grid;gap:10px;">
      <div class="wb-cs-filters">
        <input id="cs-text" class="wb-input" type="search" placeholder="关键字或 Commit SHA…" value="${escapeHtml(initialText)}" />
        <input id="cs-author" class="wb-input" type="text" placeholder="作者名或邮箱…" />
        <input id="cs-file" class="wb-input" type="text" placeholder="文件路径（相对路径）…" spellcheck="false" />
        <select id="cs-ref" class="wb-select" title="搜索范围">
          <option value="">全部分支与标签</option>
          ${localState.currentBranch ? `<option value="${escapeHtml(localState.currentBranch)}">当前分支 (${escapeHtml(localState.currentBranch)})</option>` : ""}
          ${localBranches
            .filter((b) => b.name !== localState.currentBranch)
            .map((b) => `<option value="${escapeHtml(b.name)}">${escapeHtml(b.name)}</option>`)
            .join("")}
        </select>
        <div style="display:flex;gap:6px;">
          <button type="button" class="wb-btn spring-btn" id="cs-run-btn">搜索</button>
          <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="cs-reset-btn">重置</button>
        </div>
      </div>
      <div id="cs-meta" style="font-size:11px;color:var(--wb-muted);">输入条件即可自动筛选…</div>
      <div class="wb-cs-list" id="cs-results"></div>
    </div>
    <div class="wb-modal-footer">
      <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="cs-cancel">关闭</button>
    </div>
  `;

  const textInput = ctx.modalBox.querySelector<HTMLInputElement>("#cs-text")!;
  const authorInput = ctx.modalBox.querySelector<HTMLInputElement>("#cs-author")!;
  const fileInput = ctx.modalBox.querySelector<HTMLInputElement>("#cs-file")!;
  const refSelect = ctx.modalBox.querySelector<HTMLSelectElement>("#cs-ref")!;
  const metaEl = ctx.modalBox.querySelector<HTMLElement>("#cs-meta")!;
  const resultsEl = ctx.modalBox.querySelector<HTMLElement>("#cs-results")!;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let searchSeq = 0;
  let disposed = false;

  const backdropObserver = new MutationObserver(() => {
    if (ctx.modalBackdrop.hidden) {
      cleanup();
    }
  });
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    searchSeq += 1;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    backdropObserver.disconnect();
  };
  const closeAndCleanup = () => {
    cleanup();
    ctx.closeModal();
  };
  backdropObserver.observe(ctx.modalBackdrop, { attributes: true, attributeFilter: ["hidden"] });

  const runSearch = async () => {
    const mySeq = ++searchSeq;
    const filter = {
      ...(textInput.value.trim() ? { text: textInput.value.trim() } : {}),
      ...(authorInput.value.trim() ? { author: authorInput.value.trim() } : {}),
      ...(fileInput.value.trim() ? { filePath: fileInput.value.trim() } : {}),
      ...(refSelect.value.trim() ? { ref: refSelect.value.trim() } : {}),
      limit: 50
    };
    metaEl.textContent = "正在搜索提交历史…";
    try {
      const res = await ctx.transport.invoke<{ data: CommitSearchResponse }>("app_local_graph_op", {
        op: "search_commits",
        repositoryId: localState.repoId,
        repoPath: localState.resolvedPath,
        filter
      });
      if (mySeq !== searchSeq) return;
      const data = res.data;
      const commits = data?.commits || [];
      metaEl.textContent =
        commits.length === 0
          ? "未找到匹配的提交。"
          : data.truncated
            ? `显示前 ${commits.length} 条匹配提交（可缩小筛选条件查看更多）`
            : `共找到 ${commits.length} 条匹配提交`;

      if (commits.length === 0) {
        resultsEl.innerHTML = `<div style="padding:24px;text-align:center;color:var(--wb-muted);">没有符合当前条件的提交记录。</div>`;
        return;
      }

      resultsEl.innerHTML = commits
        .map((c, idx) => {
          const refBadges = (c.refs || [])
            .slice(0, 3)
            .map((r) => `<span class="wb-badge wb-badge-accent">${escapeHtml(r)}</span>`)
            .join("");
          return `
            <div class="wb-cs-row">
              <div class="wb-cs-main">
                <div class="wb-cs-title-row">
                  <code class="wb-sha-pill">${escapeHtml(shortSha(c.oid))}</code>
                  ${refBadges}
                  <span class="wb-cs-subject" title="${escapeHtml(c.subject)}">${escapeHtml(c.subject)}</span>
                </div>
                <div class="wb-cs-sub">
                  <span>${escapeHtml(c.authorName)}${c.authorEmail ? ` &lt;${escapeHtml(c.authorEmail)}&gt;` : ""}</span>
                  <span>${escapeHtml(formatShortDate(c.authoredAt))}</span>
                </div>
              </div>
              <div class="wb-cs-actions">
                ${ctx.onLocateInCanvas ? `<button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" data-cs-locate="${idx}" title="切到交互画布并以该提交为中心开窗定位">在画布中定位</button>` : ""}
                <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" data-cs-diff="${idx}">详尽 Diff</button>
                <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" data-cs-checkout="${idx}" title="检出该提交（进入游离 HEAD，可在底部栏点击「在此建分支」固化）">检出 (游离)</button>
                <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" data-cs-branch="${idx}">建分支</button>
              </div>
            </div>`;
        })
        .join("");

      resultsEl.querySelectorAll<HTMLButtonElement>("[data-cs-locate]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const item = commits[Number(btn.dataset.csLocate)];
          if (!item || !ctx.onLocateInCanvas) return;
          closeAndCleanup();
          void ctx.onLocateInCanvas(item.oid, item.subject);
        });
      });
      resultsEl.querySelectorAll<HTMLButtonElement>("[data-cs-diff]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const item = commits[Number(btn.dataset.csDiff)];
          if (item) void ctx.openLocalRichDiffModal(item.oid);
        });
      });
      resultsEl.querySelectorAll<HTMLButtonElement>("[data-cs-checkout]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const item = commits[Number(btn.dataset.csCheckout)];
          if (!item) return;
          closeAndCleanup();
          void ctx.runLocalGitAction("checkout", { target: item.oid });
        });
      });
      resultsEl.querySelectorAll<HTMLButtonElement>("[data-cs-branch]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const item = commits[Number(btn.dataset.csBranch)];
          if (item) ctx.openNewBranchModal(item.oid);
        });
      });
    } catch (err: any) {
      if (mySeq !== searchSeq) return;
      metaEl.textContent = "搜索失败";
      ctx.showToast(err?.message || String(err), true);
    }
  };

  const scheduleSearch = () => {
    if (disposed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!disposed) void runSearch();
    }, 250);
  };

  ctx.modalBox.querySelector("#cs-close")?.addEventListener("click", closeAndCleanup);
  ctx.modalBox.querySelector("#cs-cancel")?.addEventListener("click", closeAndCleanup);
  ctx.modalBox.querySelector("#cs-run-btn")?.addEventListener("click", () => void runSearch());
  ctx.modalBox.querySelector("#cs-reset-btn")?.addEventListener("click", () => {
    textInput.value = "";
    authorInput.value = "";
    fileInput.value = "";
    refSelect.value = "";
    void runSearch();
  });

  for (const el of [textInput, authorInput, fileInput]) {
    el.addEventListener("input", scheduleSearch);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (debounceTimer) clearTimeout(debounceTimer);
        void runSearch();
      }
    });
  }
  refSelect.addEventListener("change", () => void runSearch());

  setTimeout(() => textInput.focus(), 30);
  void runSearch();
}
