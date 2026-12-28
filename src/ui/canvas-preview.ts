import type { CanvasCommit, CanvasData } from "./canvas-layout";
import { escapeHtml, shortSha } from "./render-github";

export type PreviewOperation = "merge" | "rebase" | "move_branch" | "checkout" | "cherry_pick";

export interface PreviewOption {
  op: PreviewOperation;
  label: string;
  badge: string;
}

export interface CanvasPreviewConfig {
  title: string;
  options: PreviewOption[];
  sourceBranch: string;
  sourceOriginBranch?: string;
  targetBranch?: string;
  sourceSha?: string;
  targetSha: string;
  allowDirectionSwap?: boolean;
}

export function isCommitReachableFrom(
  ancestorOid: string,
  tipOid: string,
  byOid: Map<string, CanvasCommit>
): boolean {
  if (!ancestorOid || !tipOid) return false;
  if (ancestorOid === tipOid) return true;
  const seen = new Set<string>();
  const stack = [tipOid];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === ancestorOid) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const commit = byOid.get(cur);
    if (commit) {
      for (const p of commit.parents) stack.push(p);
    }
  }
  return false;
}

export function previewBranchPillSvg(
  cx: number,
  cy: number,
  label: string,
  borderColor: string,
  isAccent = false
): string {
  const safe = escapeHtml(label);
  const approxWidth = Math.max(54, Math.min(136, label.length * 7.5 + 22));
  const x = cx - approxWidth / 2;
  const y = cy - 11;
  return `
    <g>
      <rect x="${x}" y="${y}" width="${approxWidth}" height="22" rx="11"
        fill="${isAccent ? borderColor : "var(--wb-bg)"}"
        stroke="${borderColor}" stroke-width="1.8" />
      <text x="${cx}" y="${cy + 4}" text-anchor="middle"
        class="ic-pv-pill" style="fill:${isAccent ? "#ffffff" : "var(--wb-text)"};">${safe}</text>
    </g>`;
}

export function resolveBranchPairOptions(
  data: CanvasData,
  srcBranch: string,
  srcSha: string,
  isSrcCurrent: boolean,
  dstBranch: string,
  dstSha: string,
  byOid: Map<string, CanvasCommit>,
  onShowToast: (msg: string, isError?: boolean) => void
): {
  title: string;
  options: PreviewOption[];
  sourceBranch: string;
  targetBranch?: string;
  targetSha: string;
  allowDirectionSwap: boolean;
} | null {
  if (srcSha === dstSha) {
    if (isSrcCurrent && dstBranch !== data.currentBranch) {
      return {
        title: `切换当前分支：${srcBranch} → ${dstBranch}`,
        options: [{ op: "checkout", label: `切换到分支 ${dstBranch}`, badge: "Checkout" }],
        sourceBranch: srcBranch,
        targetBranch: dstBranch,
        targetSha: dstSha,
        allowDirectionSwap: false
      };
    }
    if (!isSrcCurrent && dstBranch === data.currentBranch) {
      return {
        title: `切换当前分支：${dstBranch} → ${srcBranch}`,
        options: [{ op: "checkout", label: `切换到分支 ${srcBranch}`, badge: "Checkout" }],
        sourceBranch: dstBranch,
        targetBranch: srcBranch,
        targetSha: srcSha,
        allowDirectionSwap: false
      };
    }
    onShowToast(`「${srcBranch}」与「${dstBranch}」已在同一提交 (${shortSha(srcSha)}) 上，无需合并或变基`);
    return null;
  }

  const srcInDst = isCommitReachableFrom(srcSha, dstSha, byOid);
  const dstInSrc = isCommitReachableFrom(dstSha, srcSha, byOid);

  if (srcInDst) {
    return {
      title: `快进同步：${srcBranch} → ${dstBranch}`,
      options: [
        { op: "move_branch", label: `快进同步（把 ${srcBranch} 推进到 ${dstBranch}）`, badge: "Fast-Forward" }
      ],
      sourceBranch: srcBranch,
      targetBranch: dstBranch,
      targetSha: dstSha,
      allowDirectionSwap: false
    };
  }

  if (dstInSrc) {
    return {
      title: `合并分支：${srcBranch} → ${dstBranch}`,
      options: [
        { op: "merge", label: `Merge 合并 (${srcBranch} → ${dstBranch})`, badge: "同步到目标分支" },
        { op: "move_branch", label: `移动指针 (把 ${srcBranch} 退回到 ${dstBranch})`, badge: "回退指针" }
      ],
      sourceBranch: srcBranch,
      targetBranch: dstBranch,
      targetSha: dstSha,
      allowDirectionSwap: false
    };
  }

  return {
    title: `分支操作：${srcBranch} ⇄ ${dstBranch}`,
    options: [
      { op: "merge", label: `Merge 汇合 (${srcBranch} → ${dstBranch})`, badge: "保留双线汇合" },
      { op: "rebase", label: `Rebase 变基 (${srcBranch} 接到 ${dstBranch} 后)`, badge: "变基为直线" },
      { op: "move_branch", label: `移动指针 (把 ${srcBranch} 移到 ${dstBranch})`, badge: "git branch -f" }
    ],
    sourceBranch: srcBranch,
    targetBranch: dstBranch,
    targetSha: dstSha,
    allowDirectionSwap: true
  };
}

export function openCanvasActionPreviewModal(
  data: CanvasData,
  config: CanvasPreviewConfig,
  onOpenModal: (html: string, onMount: (modalEl: HTMLElement, close: () => void) => void) => void,
  onExecuteAction: (payload: any) => Promise<void>
): void {
  let activeOp: PreviewOperation = config.options[0]!.op;
  let useNoFf = true;
  let mergeIntoTarget = true; // true: source -> target; false: target -> source

  const isDirty = (data.workingTree?.total || 0) > 0;
  const isDark = document.body.classList.contains("dark");
  const cBlue = isDark ? "#3b82f6" : "#2563eb";
  const cOrange = isDark ? "#fb923c" : "#ea580c";
  const cGreen = isDark ? "#22c55e" : "#16a34a";

  const buildPreviewSvgAndCopy = () => {
    const src = mergeIntoTarget ? config.sourceBranch : (config.targetBranch || config.sourceBranch);
    const dst = mergeIntoTarget ? (config.targetBranch || shortSha(config.targetSha)) : config.sourceBranch;

    if (activeOp === "merge") {
      const cmd = `git checkout ${dst} && git merge ${useNoFf ? "--no-ff " : ""}${src}`;
      const explain = useNoFf
        ? `把「${src}」的改动合并进「${dst}」，并在图上生成一个新的汇合提交圆点（保留两条分叉历史）。`
        : `把「${src}」合并进「${dst}」（若可快进则直接把「${dst}」指针往前拉齐）。`;
      const svg = `
        <svg class="ic-preview-svg" viewBox="0 0 420 172">
          <path d="M 54 44 L 204 44" stroke="${cBlue}" stroke-width="3" fill="none" />
          <path d="M 54 44 C 108 44, 108 112, 174 112" stroke="${cOrange}" stroke-width="3" fill="none" />
          <path class="ic-anim-flow" d="M 204 44 L 336 44" stroke="${cGreen}" stroke-width="3" stroke-dasharray="6 5" fill="none" />
          <path class="ic-anim-flow" d="M 174 112 C 242 112, 268 44, 336 44" stroke="${cGreen}" stroke-width="3" stroke-dasharray="6 5" fill="none" />

          <circle cx="54" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
          <circle cx="204" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
          <circle cx="174" cy="112" r="10" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="3" />
          <circle class="ic-anim-pulse" cx="336" cy="44" r="12" fill="${cGreen}" stroke="#fff" stroke-width="2" />

          <text x="54" y="74" text-anchor="middle" class="ic-pv-txt">共同祖先</text>
          ${previewBranchPillSvg(204, 78, dst, cBlue)}
          ${previewBranchPillSvg(174, 146, src, cOrange)}
          ${previewBranchPillSvg(336, 78, `合并到 ${dst}`, cGreen, true)}
        </svg>`;
      return { cmd, explain, svg, needsClean: true };
    }

    if (activeOp === "rebase") {
      const cmd = `git checkout ${src} && git rebase ${dst}`;
      const explain = `把「${src}」独有的提交按顺序“搬家”接到「${dst}」最新提交后面，形成一条干净直线（会改写 ${src} 的提交编号）。`;
      const svg = `
        <svg class="ic-preview-svg" viewBox="0 0 420 172">
          <path d="M 54 44 L 200 44" stroke="${cBlue}" stroke-width="3" fill="none" />
          <path d="M 54 44 C 102 44, 102 112, 168 112" stroke="${cOrange}" stroke-width="2.5" stroke-dasharray="4 4" opacity="0.45" fill="none" />
          <path class="ic-anim-flow" d="M 200 44 L 336 44" stroke="${cOrange}" stroke-width="3" stroke-dasharray="6 5" fill="none" />
          <path class="ic-anim-flow" d="M 168 102 C 218 70, 268 70, 328 54" stroke="${cGreen}" stroke-width="2" stroke-dasharray="4 4" fill="none" />

          <circle cx="54" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
          <circle cx="200" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
          <circle cx="168" cy="112" r="10" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="2.5" stroke-dasharray="3 3" opacity="0.5" />
          <circle class="ic-anim-pulse" cx="336" cy="44" r="11" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="3.5" />

          <text x="54" y="74" text-anchor="middle" class="ic-pv-txt">共同祖先</text>
          ${previewBranchPillSvg(200, 78, dst, cBlue)}
          ${previewBranchPillSvg(168, 146, `${src} (原位)`, cOrange)}
          ${previewBranchPillSvg(336, 78, `${src} (新位)`, cGreen, true)}
        </svg>`;
      return { cmd, explain, svg, needsClean: true };
    }

    if (activeOp === "cherry_pick") {
      const commitLabel = config.sourceSha ? shortSha(config.sourceSha) : config.sourceBranch;
      const targetB = config.targetBranch || data.currentBranch;
      const srcTag = config.sourceOriginBranch ? `${config.sourceOriginBranch} · ${commitLabel}` : commitLabel;
      const cmd = `git checkout ${targetB} && git cherry-pick ${commitLabel}`;
      const explain = `单独把提交「${commitLabel}」的修改内容复制一份，应用到「${targetB}」末端，原分支提交保持不变。`;
      const svg = `
        <svg class="ic-preview-svg" viewBox="0 0 420 172">
          <path d="M 54 44 L 196 44" stroke="${cBlue}" stroke-width="3" fill="none" />
          <path d="M 54 44 C 102 44, 102 112, 170 112" stroke="${cOrange}" stroke-width="3" fill="none" />
          <path class="ic-anim-flow" d="M 196 44 L 336 44" stroke="${cGreen}" stroke-width="3" stroke-dasharray="6 5" fill="none" />
          <path class="ic-anim-flow" d="M 170 112 C 245 112, 268 62, 326 50" stroke="${cGreen}" stroke-width="2" stroke-dasharray="4 4" fill="none" />

          <circle cx="54" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
          <circle cx="196" cy="44" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
          <circle cx="170" cy="112" r="10" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="3" />
          <circle class="ic-anim-pulse" cx="336" cy="44" r="11" fill="var(--wb-bg)" stroke="${cGreen}" stroke-width="3.5" />

          <text x="54" y="74" text-anchor="middle" class="ic-pv-txt">共同祖先</text>
          ${previewBranchPillSvg(196, 78, targetB, cBlue)}
          ${previewBranchPillSvg(170, 146, srcTag, cOrange)}
          ${previewBranchPillSvg(336, 78, `新复制到 ${targetB}`, cGreen, true)}
        </svg>`;
      return { cmd, explain, svg, needsClean: true };
    }

    if (activeOp === "checkout") {
      const targetRef = config.targetBranch || shortSha(config.targetSha);
      const cmd = `git checkout ${targetRef}`;
      const explain = config.targetBranch
        ? `把当前工作指针「HEAD」切换到分支「${config.targetBranch}」（工作区代码会切换成该分支版本）。`
        : `把「HEAD」直接检出到历史提交「${shortSha(config.targetSha)}」（只读查看游离状态，之后可随时切回主分支）。`;
      const svg = `
        <svg class="ic-preview-svg" viewBox="0 0 420 144">
          <path d="M 86 62 L 330 62" stroke="${cBlue}" stroke-width="3" fill="none" />
          <path class="ic-anim-flow" d="M 120 34 C 185 12, 235 12, 300 34" stroke="${cGreen}" stroke-width="2.5" stroke-dasharray="5 4" fill="none" />
          <circle cx="120" cy="62" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" opacity="0.55" />
          <circle class="ic-anim-pulse" cx="300" cy="62" r="12" fill="var(--wb-bg)" stroke="${cGreen}" stroke-width="3.5" />
          ${previewBranchPillSvg(120, 98, config.sourceBranch, cBlue)}
          ${previewBranchPillSvg(300, 98, `HEAD → ${targetRef}`, cGreen, true)}
        </svg>`;
      return { cmd, explain, svg, needsClean: false };
    }

    // move_branch
    const targetDisplay = config.targetBranch || shortSha(config.targetSha);
    const isCurMoved = config.sourceBranch === data.currentBranch && !data.detachedHead;
    const cmd = isCurMoved
      ? `git reset --hard ${shortSha(config.targetSha)}`
      : `git branch -f ${config.sourceBranch} ${shortSha(config.targetSha)}`;
    const explain = isCurMoved
      ? `把当前所在分支「${config.sourceBranch}」的便利贴和代码直接移动到提交「${targetDisplay}」（支持随时点击上方「↺ 撤销」复原）。`
      : `把「${config.sourceBranch}」分支便利贴挪到提交「${targetDisplay}」上，不会影响你当前所在的分支和工作区代码。`;
    const svg = `
      <svg class="ic-preview-svg" viewBox="0 0 420 144">
        <path d="M 86 62 L 330 62" stroke="${cBlue}" stroke-width="3" fill="none" />
        <path class="ic-anim-flow" d="M 120 34 C 185 12, 235 12, 300 34" stroke="${cOrange}" stroke-width="2.5" stroke-dasharray="5 4" fill="none" />
        <circle cx="120" cy="62" r="10" fill="var(--wb-bg)" stroke="${cBlue}" stroke-width="3" />
        <circle class="ic-anim-pulse" cx="300" cy="62" r="12" fill="var(--wb-bg)" stroke="${cOrange}" stroke-width="3.5" />
        ${previewBranchPillSvg(120, 98, `${config.sourceBranch} (原)`, cBlue)}
        ${previewBranchPillSvg(300, 98, `${config.sourceBranch} → ${targetDisplay}`, cGreen, true)}
      </svg>`;
    return { cmd, explain, svg, needsClean: isCurMoved };
  };

  onOpenModal(
    `<div class="wb-modal-header">
      <span>${escapeHtml(config.title)}</span>
      <button type="button" class="wb-btn wb-btn-ghost wb-btn-xs spring-btn" id="ic-pv-close">✕</button>
    </div>
    <div class="wb-modal-body" id="ic-pv-body"></div>
    <div class="wb-modal-footer">
      <button type="button" class="wb-btn wb-btn-ghost spring-btn" id="ic-pv-cancel">取消</button>
      <button type="button" class="wb-btn spring-btn" id="ic-pv-confirm">确认执行</button>
    </div>`,
    (modalEl, close) => {
      const bodyEl = modalEl.querySelector<HTMLElement>("#ic-pv-body")!;
      const confirmBtn = modalEl.querySelector<HTMLButtonElement>("#ic-pv-confirm")!;

      const renderBody = () => {
        const { cmd, explain, svg, needsClean } = buildPreviewSvgAndCopy();
        const showDirectionToggle =
          config.allowDirectionSwap === true &&
          (activeOp === "merge" || activeOp === "rebase") &&
          Boolean(config.targetBranch);
        const blockedByDirty = needsClean && isDirty;

        bodyEl.innerHTML = `
          ${
            config.options.length > 1
              ? `<div class="ic-pv-tabs">
                  ${config.options
                    .map(
                      (opt) => `
                    <button type="button" class="wb-subtab spring-btn ${opt.op === activeOp ? "active" : ""}" data-pv-op="${opt.op}">
                      <span>${escapeHtml(opt.label)}</span>
                    </button>`
                    )
                    .join("")}
                </div>`
              : ""
          }
          <div class="ic-pv-stage">${svg}</div>
          <p class="ic-pv-explain">${escapeHtml(explain)}</p>
          <div class="ic-pv-cmd-row">
            <code>${escapeHtml(cmd)}</code>
          </div>
          <div class="ic-pv-extra">
            ${
              showDirectionToggle
                ? `<button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="ic-pv-swap">⇄ 互换方向</button>`
                : ""
            }
            ${
              activeOp === "merge"
                ? `<label class="ic-pv-check">
                    <input type="checkbox" id="ic-pv-noff" ${useNoFf ? "checked" : ""} />
                    <span>生成独立汇合节点 (--no-ff，推荐新手更清晰)</span>
                  </label>`
                : ""
            }
          </div>
          ${
            blockedByDirty
              ? `<div class="ic-pv-warn">
                  <span>⚠ 当前工作区有 ${data.workingTree?.total} 个未提交改动，执行该操作前建议先「暂存」以免冲突。</span>
                  <button type="button" class="wb-btn wb-btn-secondary wb-btn-xs spring-btn" id="ic-pv-stash">先一键暂存 (Stash)</button>
                </div>`
              : ""
          }
        `;

        confirmBtn.disabled = blockedByDirty;

        bodyEl.querySelectorAll<HTMLButtonElement>("[data-pv-op]").forEach((btn) => {
          btn.addEventListener("click", () => {
            activeOp = btn.dataset.pvOp as PreviewOperation;
            renderBody();
          });
        });

        bodyEl.querySelector("#ic-pv-swap")?.addEventListener("click", () => {
          mergeIntoTarget = !mergeIntoTarget;
          renderBody();
        });

        bodyEl.querySelector<HTMLInputElement>("#ic-pv-noff")?.addEventListener("change", (ev) => {
          useNoFf = (ev.target as HTMLInputElement).checked;
          renderBody();
        });

        bodyEl.querySelector("#ic-pv-stash")?.addEventListener("click", () => {
          close();
          void onExecuteAction({ action: "stash_push" });
        });
      };

      renderBody();

      modalEl.querySelector("#ic-pv-close")?.addEventListener("click", close);
      modalEl.querySelector("#ic-pv-cancel")?.addEventListener("click", close);
      confirmBtn.addEventListener("click", () => {
        close();
        const src = mergeIntoTarget ? config.sourceBranch : (config.targetBranch || config.sourceBranch);
        const dst = mergeIntoTarget ? (config.targetBranch || shortSha(config.targetSha)) : config.sourceBranch;

        if (activeOp === "checkout") {
          void onExecuteAction({
            action: "checkout",
            target: config.targetBranch || config.targetSha
          });
        } else if (activeOp === "move_branch") {
          void onExecuteAction({
            action: "move_branch",
            target: config.sourceBranch,
            startPoint: config.targetSha
          });
        } else if (activeOp === "merge") {
          void onExecuteAction({
            action: "merge",
            target: src,
            intoBranch: dst,
            noFf: useNoFf
          });
        } else if (activeOp === "rebase") {
          void onExecuteAction({
            action: "rebase",
            target: src,
            startPoint: dst
          });
        } else if (activeOp === "cherry_pick") {
          void onExecuteAction({
            action: "cherry_pick",
            target: config.sourceSha || config.sourceBranch,
            intoBranch: config.targetBranch || data.currentBranch
          });
        }
      });
    }
  );
}
