import { parseAiCommitDraftResponse, parseExcludePatterns } from "../core/ai-diff-parser";
import type { AiCommitDraft, AiDiffPackage, AiDiffScope } from "../core/types";
import { escapeHtml } from "./render-github";
import type { Transport } from "./transport";

export interface AiPreviewRenderState {
  pkg: AiDiffPackage;
  excludeInput: string;
  canSampleLlm: boolean;
  canSendMessage: boolean;
  generating?: boolean;
  errorMessage?: string;
  draft?: AiCommitDraft | null;
  draftMeta?: {
    channel?: string;
    model?: string;
  } | null;
  chatSent?: boolean;
}

export interface MountAiDraftPanelOptions {
  container: HTMLElement;
  transport: Transport;
  repositoryId: string;
  repoPath: string;
  hasStagedFiles: boolean;
  selectedFiles: string[];
  excludePatterns: string[];
  onExcludePatternsChange: (next: string[]) => void;
  canSampleLlm: boolean;
  canSendMessage: boolean;
  summaryInput: HTMLInputElement;
  descInput: HTMLTextAreaElement;
  onDraftApplied: (draft: AiCommitDraft) => void;
  onCloseToDiff: () => void;
  showToast: (msg: string, isError?: boolean) => void;
  isAlive: () => boolean;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getRiskBadgeLabel(level: AiCommitDraft["riskLevel"]): string {
  if (level === "low") return "低风险";
  if (level === "high") return "高风险";
  return "中风险";
}

function getScopeLabel(scope: AiDiffScope): string {
  if (scope === "staged") return "仅已暂存";
  if (scope === "selected") return "已勾选文件";
  return "全部改动";
}

export function renderAiDraftResultHtml(
  draft: AiCommitDraft,
  meta?: { channel?: string; model?: string } | null
): string {
  const badgeLabel = getRiskBadgeLabel(draft.riskLevel);
  const channelNote = meta?.channel
    ? `<span class="wb-ai-meta-chip">${escapeHtml(meta.channel)}${meta.model ? ` · ${escapeHtml(meta.model)}` : ""}</span>`
    : "";
  const riskItems =
    draft.riskSummary.length > 0
      ? `<ul class="wb-ai-risk-bullets">${draft.riskSummary
          .map((item) => `<li>${escapeHtml(item)}</li>`)
          .join("")}</ul>`
      : `<div class="wb-ai-muted">${draft.parsedJson ? "未标记显著风险点。" : "已按纯文本解析（未检测到 JSON 风险列表）。"}</div>`;

  return `
    <div class="wb-ai-draft-card" id="cm-ai-draft-card">
      <div class="wb-ai-draft-head">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span class="wb-ai-risk-badge ${escapeHtml(draft.riskLevel)}">${escapeHtml(badgeLabel)}</span>
          <strong>AI 风险摘要与提交草稿</strong>
          ${channelNote}
        </div>
        <button type="button" class="wb-btn wb-btn-xs spring-btn" id="cm-ai-apply-btn">回填到提交输入框</button>
      </div>
      ${riskItems}
      <div class="wb-ai-draft-preview">
        <div class="wb-ai-draft-label">建议 Summary</div>
        <div class="wb-ai-draft-summary">${escapeHtml(draft.summary || "(空)")}</div>
        <div class="wb-ai-draft-label">建议 Description</div>
        <pre class="wb-ai-draft-desc">${escapeHtml(draft.description || "(空)")}</pre>
      </div>
      <div class="wb-ai-muted">仅回填草稿框，绝不会自动执行 <code>git commit</code>。</div>
    </div>
  `;
}

export function renderAiPreviewPanelHtml(state: AiPreviewRenderState): string {
  const {
    pkg,
    excludeInput,
    canSampleLlm,
    canSendMessage,
    generating = false,
    errorMessage,
    draft,
    draftMeta,
    chatSent = false
  } = state;

  const scopes: AiDiffScope[] = ["staged", "selected", "all"];
  const scopeButtons = scopes
    .map(
      (s) =>
        `<button type="button" class="wb-ai-scope-btn ${pkg.scope === s ? "is-active" : ""}" data-ai-scope="${s}" ${generating ? "disabled" : ""}>${escapeHtml(getScopeLabel(s))}</button>`
    )
    .join("");

  const truncBanner = pkg.truncated
    ? `<div class="wb-ai-trunc-banner" id="cm-ai-trunc-banner">
        <strong>已截断：</strong>${escapeHtml(pkg.truncatedReasons.join("；") || `超过上限（最多 ${pkg.maxFiles} 文件 / 单文件 ${formatByteSize(pkg.maxFileBytes)} / 总计 ${formatByteSize(pkg.maxTotalBytes)}）`)}
      </div>`
    : "";

  const excludedHtml =
    pkg.excludedFiles.length > 0
      ? `<div class="wb-ai-shield" id="cm-ai-shield">
          <div class="wb-ai-shield-title">已拦截 ${pkg.excludedFiles.length} 个排除/敏感文件（内容绝不进入 Prompt）</div>
          <div class="wb-ai-shield-list">
            ${pkg.excludedFiles
              .map(
                (f) =>
                  `<div class="wb-ai-shield-item">
                    <code>${escapeHtml(f.path)}</code>
                    <span class="wb-ai-shield-reason">${escapeHtml(f.reason)}</span>
                  </div>`
              )
              .join("")}
          </div>
        </div>`
      : "";

  const localRiskHtml =
    pkg.localRisks.length > 0
      ? `<div class="wb-ai-risk-list">
          ${pkg.localRisks
            .map(
              (r) =>
                `<div class="wb-ai-local-risk is-${escapeHtml(r.level)}">${escapeHtml(r.message)}</div>`
            )
            .join("")}
        </div>`
      : "";

  const includedHtml =
    pkg.includedFiles.length > 0
      ? `<div class="wb-ai-files">
          ${pkg.includedFiles
            .map(
              (f) =>
                `<div class="wb-ai-file-row">
                  <code class="wb-ai-file-path" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</code>
                  <span class="wb-ai-file-stats">+${f.additions} −${f.deletions} · ${escapeHtml(formatByteSize(f.bytes))}</span>
                  ${f.binary ? `<span class="wb-ai-mini-tag">二进制</span>` : ""}
                  ${f.truncated ? `<span class="wb-ai-mini-tag is-warn">已截断</span>` : ""}
                </div>`
            )
            .join("")}
        </div>`
      : `<div class="wb-ai-muted" style="padding:8px 0;">当前范围下没有可供发送的非敏感改动文件。</div>`;

  const noFiles = pkg.includedFiles.length === 0;
  const actionsHtml = [
    canSampleLlm
      ? `<button type="button" class="wb-btn wb-btn-xs spring-btn" id="cm-ai-sample-btn" ${noFiles || generating ? "disabled" : ""}>${generating ? "生成中…" : "确认并生成 AI 草稿"}</button>`
      : "",
    canSendMessage
      ? `<button type="button" class="wb-btn ${canSampleLlm ? "wb-btn-secondary" : ""} wb-btn-xs spring-btn" id="cm-ai-send-chat-btn" ${noFiles || generating ? "disabled" : ""}>发送脱敏 Diff 到宿主 AI 对话</button>`
      : "",
    `<button type="button" class="wb-btn ${!canSampleLlm && !canSendMessage ? "" : "wb-btn-secondary"} wb-btn-xs spring-btn" id="cm-ai-copy-prompt-btn" ${noFiles ? "disabled" : ""}>复制脱敏 Prompt</button>`
  ]
    .filter(Boolean)
    .join("");

  const errorBanner = errorMessage
    ? `<div class="wb-ai-error">${escapeHtml(errorMessage)}</div>`
    : "";

  const chatSentBanner = chatSent
    ? `<div class="wb-ai-info">已发送到宿主 AI 对话；请将回复内容粘贴到下方解析框后点击回填。</div>`
    : "";

  return `
    <div class="wb-ai-panel" id="cm-ai-panel">
      <div class="wb-ai-header">
        <div class="wb-ai-title-wrap">
          <strong>AI 风险摘要与 Commit 草稿</strong>
          <span class="wb-ai-muted">默认关闭 · 仅手动触发 · 不自动提交</span>
        </div>
        <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="cm-ai-back-diff">← 返回文件 Diff</button>
      </div>

      <div class="wb-ai-meta-bar">
        <span class="wb-ai-meta-chip">仓库: ${escapeHtml(pkg.repoName)}</span>
        <span class="wb-ai-meta-chip">分支: ${escapeHtml(pkg.branch)}</span>
        <span class="wb-ai-meta-chip">将发送: ${pkg.includedFiles.length} 个文件 · ${escapeHtml(formatByteSize(pkg.totalBytes))}</span>
        <span class="wb-ai-meta-chip">上限: ${pkg.maxFiles} 文件 / ${escapeHtml(formatByteSize(pkg.maxFileBytes))}</span>
      </div>

      <div class="wb-ai-controls">
        <div class="wb-ai-scope-group" role="group" aria-label="AI 分析范围">${scopeButtons}</div>
        <div class="wb-ai-exclude-row">
          <input
            type="text"
            id="cm-ai-exclude-input"
            class="wb-input wb-ai-exclude-input"
            placeholder="额外排除路径/通配符（逗号分隔，如 docs/private/, *.local.json）"
            value="${escapeHtml(excludeInput)}"
          />
          <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="cm-ai-rescan-btn" ${generating ? "disabled" : ""}>重新扫描</button>
        </div>
      </div>

      ${truncBanner}
      ${excludedHtml}
      ${localRiskHtml}

      <div class="wb-ai-section-title">待发送文件清单（Diff 视为不可信输入）</div>
      ${includedHtml}

      <div class="wb-ai-actions">${actionsHtml}</div>
      ${errorBanner}
      ${chatSentBanner}
      ${draft ? renderAiDraftResultHtml(draft, draftMeta) : ""}

      <details class="wb-ai-prompt-details">
        <summary>预览将发送的脱敏 Prompt</summary>
        <pre class="wb-ai-prompt-pre" id="cm-ai-prompt-pre">${escapeHtml(pkg.prompt)}</pre>
      </details>

      <div class="wb-ai-paste-box">
        <div class="wb-ai-section-title">粘贴 AI 回复并解析回填（支持 JSON 或纯文本）</div>
        <textarea
          id="cm-ai-paste-input"
          class="wb-textarea wb-ai-paste-input"
          placeholder='粘贴模型返回的 {"riskLevel":"...","riskSummary":[...],"summary":"...","description":"..."} 或普通提交文本…'
        ></textarea>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="cm-ai-parse-apply-btn">解析并回填草稿</button>
        </div>
      </div>
    </div>
  `;
}

export function applyAiDraftToInputs(
  summaryInput: HTMLInputElement,
  descInput: HTMLTextAreaElement,
  draft: AiCommitDraft
): void {
  if (draft.summary) {
    summaryInput.value = draft.summary;
    summaryInput.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (draft.description) {
    descInput.value = draft.description;
    descInput.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "true");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export async function mountAiDraftPanel(opts: MountAiDraftPanelOptions): Promise<void> {
  const { container, transport, repositoryId, repoPath, summaryInput, descInput, showToast, isAlive } = opts;

  let currentScope: AiDiffScope = opts.hasStagedFiles ? "staged" : "all";
  let excludePatterns = [...opts.excludePatterns];
  let currentPkg: AiDiffPackage | null = null;
  let currentDraft: AiCommitDraft | null = null;
  let currentDraftMeta: { channel?: string; model?: string } | null = null;
  let generating = false;
  let chatSent = false;
  let errorMessage = "";
  let loadSeq = 0;

  const renderPanel = (): void => {
    if (!isAlive() || !currentPkg) return;
    container.innerHTML = renderAiPreviewPanelHtml({
      pkg: currentPkg,
      excludeInput: excludePatterns.join(", "),
      canSampleLlm: opts.canSampleLlm,
      canSendMessage: opts.canSendMessage,
      generating,
      errorMessage,
      draft: currentDraft,
      draftMeta: currentDraftMeta,
      chatSent
    });

    container.querySelector("#cm-ai-back-diff")?.addEventListener("click", () => {
      opts.onCloseToDiff();
    });

    container.querySelectorAll<HTMLButtonElement>("[data-ai-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextScope = btn.dataset.aiScope as AiDiffScope | undefined;
        if (!nextScope || nextScope === currentScope || generating) return;
        currentScope = nextScope;
        void loadPreview();
      });
    });

    const excludeInputEl = container.querySelector<HTMLInputElement>("#cm-ai-exclude-input");
    const rescan = () => {
      excludePatterns = parseExcludePatterns(excludeInputEl?.value || "");
      opts.onExcludePatternsChange(excludePatterns);
      void loadPreview();
    };
    container.querySelector("#cm-ai-rescan-btn")?.addEventListener("click", rescan);
    excludeInputEl?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        rescan();
      }
    });

    container.querySelector("#cm-ai-copy-prompt-btn")?.addEventListener("click", async () => {
      if (!currentPkg) return;
      const ok = await copyTextSafe(currentPkg.prompt);
      if (ok) {
        showToast("已复制脱敏后的 Prompt，可粘贴到任意 AI 对话中生成草稿。");
      } else {
        showToast("复制失败，请展开下方 Prompt 预览手动复制。", true);
      }
    });

    container.querySelector("#cm-ai-send-chat-btn")?.addEventListener("click", async () => {
      if (!currentPkg || generating) return;
      try {
        await transport.sendMessage(currentPkg.prompt);
        chatSent = true;
        errorMessage = "";
        showToast("已将脱敏 Diff 发送到宿主 AI 对话。");
        renderPanel();
      } catch (err: any) {
        errorMessage = err?.message || String(err);
        showToast(errorMessage, true);
        renderPanel();
      }
    });

    container.querySelector("#cm-ai-sample-btn")?.addEventListener("click", async () => {
      if (!currentPkg || generating) return;
      generating = true;
      errorMessage = "";
      renderPanel();
      try {
        const res = await transport.invoke<{
          ok?: boolean;
          channel?: string;
          model?: string;
          draft?: AiCommitDraft;
        }>("app_ai_generate_draft", {
          repositoryId,
          repoPath,
          aiDiff: {
            scope: currentScope,
            ...(currentScope === "selected" ? { files: opts.selectedFiles } : {}),
            ...(excludePatterns.length > 0 ? { excludePatterns } : {})
          }
        });
        if (!isAlive()) return;
        generating = false;
        if (res?.draft) {
          currentDraft = res.draft;
          currentDraftMeta = { channel: res.channel || "mcp-sampling", model: res.model };
          showToast("已生成 AI 草稿，请确认后点击「回填到提交输入框」。");
        } else {
          errorMessage = "宿主未返回有效草稿内容，可改用复制 Prompt。";
        }
        renderPanel();
      } catch (err: any) {
        if (!isAlive()) return;
        generating = false;
        errorMessage = err?.message || String(err);
        showToast(`AI 生成失败：${errorMessage}`, true);
        renderPanel();
      }
    });

    container.querySelector("#cm-ai-apply-btn")?.addEventListener("click", () => {
      if (!currentDraft) return;
      applyAiDraftToInputs(summaryInput, descInput, currentDraft);
      opts.onDraftApplied(currentDraft);
      showToast("已回填提交草稿（请检查后手动点击「提交」）。");
    });

    container.querySelector("#cm-ai-parse-apply-btn")?.addEventListener("click", () => {
      const pasteEl = container.querySelector<HTMLTextAreaElement>("#cm-ai-paste-input");
      const raw = pasteEl?.value || "";
      if (!raw.trim()) {
        showToast("请先粘贴 AI 返回的 JSON 或文本内容。", true);
        return;
      }
      const draft = parseAiCommitDraftResponse(raw);
      currentDraft = draft;
      currentDraftMeta = { channel: "离线解析" };
      applyAiDraftToInputs(summaryInput, descInput, draft);
      opts.onDraftApplied(draft);
      showToast("已解析并回填提交草稿（请检查后手动点击「提交」）。");
      renderPanel();
    });
  };

  const loadPreview = async (): Promise<void> => {
    const seq = ++loadSeq;
    currentDraft = null;
    currentDraftMeta = null;
    chatSent = false;
    errorMessage = "";
    container.innerHTML = `<div class="wb-diff-empty">正在扫描并脱敏待发送 Diff…</div>`;
    try {
      const res = await transport.invoke<{ data: AiDiffPackage }>("app_local_graph_op", {
        op: "ai_diff_preview",
        repositoryId,
        repoPath,
        aiDiff: {
          scope: currentScope,
          ...(currentScope === "selected" ? { files: opts.selectedFiles } : {}),
          ...(excludePatterns.length > 0 ? { excludePatterns } : {})
        }
      });
      if (!isAlive() || seq !== loadSeq) return;
      currentPkg = res.data;
      renderPanel();
    } catch (err: any) {
      if (!isAlive() || seq !== loadSeq) return;
      container.innerHTML = `
        <div class="wb-ai-panel" id="cm-ai-panel">
          <div class="wb-ai-header">
            <strong>AI 风险摘要与 Commit 草稿</strong>
            <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="cm-ai-back-diff">← 返回文件 Diff</button>
          </div>
          <div class="wb-ai-error">准备 Diff 预览失败：${escapeHtml(err?.message || String(err))}</div>
        </div>
      `;
      container.querySelector("#cm-ai-back-diff")?.addEventListener("click", () => opts.onCloseToDiff());
    }
  };

  await loadPreview();
}
