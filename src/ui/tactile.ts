/* ==========================================================
   HOOKE'S LAW SPRING SOLVER + TACTILE FORCE FEEDBACK ENGINE
   ========================================================== */

let audioCtx: AudioContext | null = null;
let hapticEnabled = true;

export function isHapticEnabled(): boolean {
  return hapticEnabled;
}

export function setHapticEnabled(enabled: boolean): void {
  hapticEnabled = enabled;
}

function ensureAudio(): AudioContext | null {
  if (!hapticEnabled) return null;
  try {
    if (!audioCtx) {
      const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctor) audioCtx = new Ctor();
    }
    if (audioCtx && audioCtx.state === "suspended") {
      void audioCtx.resume();
    }
    return audioCtx;
  } catch {
    return null;
  }
}

export type ForceKind = "press" | "release" | "branch-lock" | "error";

/**
 * Synthesizes an ultra-short low-frequency mechanical transient ("Taptic Engine" thump)
 * paired with navigator.vibrate where hardware supports it.
 */
export function triggerForceFeedback(kind: ForceKind = "press"): void {
  if (!hapticEnabled) return;

  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      if (kind === "branch-lock") navigator.vibrate([12, 18, 16]);
      else if (kind === "error") navigator.vibrate([22, 30, 22]);
      else if (kind === "press") navigator.vibrate(8);
      else navigator.vibrate(4);
    }
  } catch {
    // ignore
  }

  const ctx = ensureAudio();
  if (!ctx) return;

  try {
    const now = ctx.currentTime;

    if (kind === "press") {
      // Crisp 9ms low-end taptic tap (155Hz -> 48Hz)
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(155, now);
      osc.frequency.exponentialRampToValueAtTime(48, now + 0.014);

      gain.gain.setValueAtTime(0.16, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.015);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.016);
    } else if (kind === "release") {
      // Subtle 7ms spring snap-back tick (210Hz -> 95Hz)
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(210, now);
      osc.frequency.exponentialRampToValueAtTime(95, now + 0.009);

      gain.gain.setValueAtTime(0.075, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.01);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.011);
    } else if (kind === "branch-lock") {
      // Distinct 2-stage mechanical detent lock when branch checkout succeeds
      const osc1 = ctx.createOscillator();
      const g1 = ctx.createGain();
      osc1.type = "triangle";
      osc1.frequency.setValueAtTime(120, now);
      osc1.frequency.exponentialRampToValueAtTime(58, now + 0.02);
      g1.gain.setValueAtTime(0.18, now);
      g1.gain.exponentialRampToValueAtTime(0.001, now + 0.022);
      osc1.connect(g1);
      g1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.024);

      const osc2 = ctx.createOscillator();
      const g2 = ctx.createGain();
      osc2.type = "sine";
      osc2.frequency.setValueAtTime(320, now + 0.026);
      osc2.frequency.exponentialRampToValueAtTime(190, now + 0.052);
      g2.gain.setValueAtTime(0.12, now + 0.026);
      g2.gain.exponentialRampToValueAtTime(0.001, now + 0.055);
      osc2.connect(g2);
      g2.connect(ctx.destination);
      osc2.start(now + 0.026);
      osc2.stop(now + 0.058);
    } else if (kind === "error") {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(110, now);
      osc.frequency.linearRampToValueAtTime(72, now + 0.06);
      gain.gain.setValueAtTime(0.1, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.065);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.07);
    }
  } catch {
    // ignore audio errors
  }
}

/**
 * Solves an under-damped Hooke's law spring from `fromScale` -> 1.0
 * Tuned for a slightly slower, cushy elastic bounce.
 */
function buildSpringReleaseKeyframes(fromScale = 0.9, initialVelocity = 2.6): Keyframe[] {
  const stiffness = 340;
  const damping = 13.5;
  const mass = 1.0;
  const dt = 1 / 60;

  let x = fromScale - 1; // displacement from rest (1.0)
  let v = initialVelocity;
  const frames: Keyframe[] = [];

  for (let i = 0; i <= 36; i++) {
    const s = 1 + x;
    const ty = Math.max(-1.2, Math.min(1.5, -x * 7));
    frames.push({
      transform: `scale(${s.toFixed(4)}) translateY(${ty.toFixed(2)}px)`
    });
    const force = -stiffness * x - damping * v;
    const a = force / mass;
    v += a * dt;
    x += v * dt;
  }
  frames.push({ transform: "scale(1) translateY(0px)" });
  return frames;
}

const SPRING_FRAMES_STRONG = buildSpringReleaseKeyframes(0.88, 3.0);
const SPRING_FRAMES_NORMAL = buildSpringReleaseKeyframes(0.92, 2.3);
const activeSpringAnims = new WeakMap<HTMLElement, Animation>();

function cancelSpringAnim(el: HTMLElement): void {
  const prev = activeSpringAnims.get(el);
  if (prev) {
    try {
      prev.cancel();
    } catch {
      // ignore
    }
    activeSpringAnims.delete(el);
  }
}

export const WGG_REQUIRED_SHADOW_SELECTORS = [
  ".toolbar",
  ".ref",
  ".ref-select",
  ".icon-button",
  ".menu-item",
  ".action",
  ".branch-control",
  ".tools",
  ".header > .col-date",
  ".header > .col-author",
  ".row > .date",
  ".row > .author"
] as const;

export const WGG_REF_MODIFIER_CLASSES = ["stash", "remote", "tag"] as const;

export const WGG_THEME_VARIABLES = [
  "--wgg-bg",
  "--wgg-panel",
  "--wgg-panel-raised",
  "--wgg-ink",
  "--wgg-muted",
  "--wgg-faint",
  "--wgg-line",
  "--wgg-hover",
  "--wgg-selected"
] as const;

export const WGG_TACTILE_INTERACTIVE_SELECTOR = ".ref, .ref-select, .icon-button, .menu-item, .action";

function spawnRipple(el: HTMLElement, clientX: number, clientY: number): void {
  if (typeof document === "undefined" || typeof el.getBoundingClientRect !== "function") return;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  const ripple = document.createElement("span");
  ripple.className = "tactile-ripple";
  const size = Math.max(rect.width, rect.height) * 0.9;
  ripple.style.width = `${size}px`;
  ripple.style.height = `${size}px`;
  ripple.style.left = `${clientX - rect.left}px`;
  ripple.style.top = `${clientY - rect.top}px`;
  el.appendChild(ripple);
  setTimeout(() => ripple.remove(), 580);
}

export function animateSpringPress(
  el: HTMLElement | null | undefined,
  strong = false,
  clientX?: number,
  clientY?: number
): void {
  if (!el || el.hasAttribute("disabled")) return;
  cancelSpringAnim(el);
  el.classList.add("is-pressed");
  if (typeof el.animate === "function") {
    const targetScale = strong ? 0.88 : 0.92;
    const anim = el.animate(
      [
        { transform: "scale(1) translateY(0px)" },
        { transform: `scale(${targetScale}) translateY(1px)` }
      ],
      {
        duration: 115,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "forwards"
      }
    );
    activeSpringAnims.set(el, anim);
  }
  if (clientX !== undefined && clientY !== undefined) {
    spawnRipple(el, clientX, clientY);
  }
  triggerForceFeedback("press");
}

export function animateSpringRelease(
  el: HTMLElement | null | undefined,
  strong = false,
  withReleaseSound = true
): void {
  if (!el || (!el.classList.contains("is-pressed") && !strong)) return;
  el.classList.remove("is-pressed");
  cancelSpringAnim(el);
  if (typeof el.animate === "function") {
    const anim = el.animate(strong ? SPRING_FRAMES_STRONG : SPRING_FRAMES_NORMAL, {
      duration: 620,
      easing: "linear",
      fill: "forwards"
    });
    activeSpringAnims.set(el, anim);
    anim.onfinish = () => {
      if (activeSpringAnims.get(el) === anim) {
        activeSpringAnims.delete(el);
        try {
          anim.cancel();
        } catch {
          // ignore
        }
      }
    };
  }
  if (withReleaseSound) {
    triggerForceFeedback("release");
  }
}

/**
 * Kinetic detent settle on the main stage when switching branches or repos
 */
export function triggerStageRecoil(stageEl: HTMLElement | null | undefined): void {
  triggerForceFeedback("branch-lock");
  if (!stageEl || typeof stageEl.animate !== "function") return;
  cancelSpringAnim(stageEl);
  const anim = stageEl.animate(
    [
      { transform: "translateY(0px) scale(1)" },
      { transform: "translateY(2.5px) scale(0.996)" },
      { transform: "translateY(-1.2px) scale(1.001)" },
      { transform: "translateY(0.4px) scale(1)" },
      { transform: "translateY(0px) scale(1)" }
    ],
    {
      duration: 480,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)"
    }
  );
  activeSpringAnims.set(stageEl, anim);
  anim.onfinish = () => {
    if (activeSpringAnims.get(stageEl) === anim) {
      activeSpringAnims.delete(stageEl);
    }
  };
}

const SPRING_SELECTOR = ".spring-btn, .wb-branch-pill, .wb-ctx-item, .wb-dir-row, .wb-repo-item";

/**
 * Global delegation for spring buttons in document body
 */
export function installDocumentSpringDelegation(): void {
  let activeEl: HTMLElement | null = null;
  let activeStrong = false;

  document.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const target = (e.target as HTMLElement | null)?.closest<HTMLElement>(SPRING_SELECTOR);
    if (!target || target.hasAttribute("disabled")) return;
    if (activeEl && activeEl !== target) {
      animateSpringRelease(activeEl, activeStrong, false);
    }
    activeEl = target;
    activeStrong = target.classList.contains("wb-branch-pill") || target.id === "btn-new-branch";
    animateSpringPress(target, activeStrong, e.clientX, e.clientY);
  });

  const releaseActive = () => {
    if (!activeEl) return;
    const el = activeEl;
    const strong = activeStrong;
    activeEl = null;
    animateSpringRelease(el, strong, true);
  };

  document.addEventListener("pointerup", releaseActive);
  document.addEventListener("pointercancel", releaseActive);
  window.addEventListener("blur", releaseActive);
}

/**
 * Injects pure black/white theme styles + spring tactile physics directly into <web-git-graph>'s open ShadowRoot!
 */
export function instrumentWebGitGraphShadow(
  graphEl: HTMLElement | null | undefined,
  onBranchChipClick?: (detail: { refText: string; isRemote: boolean; isTag: boolean; clientX: number; clientY: number }) => void
): void {
  const shadow = graphEl?.shadowRoot;
  if (!shadow || shadow.querySelector("#ag-tactile-shadow-style")) return;

  const style = document.createElement("style");
  style.id = "ag-tactile-shadow-style";
  style.textContent = `
    :host {
      --wgg-bg: #000000 !important;
      --wgg-panel: #000000 !important;
      --wgg-panel-raised: #111115 !important;
      --wgg-ink: #fafafa !important;
      --wgg-muted: #a1a1aa !important;
      --wgg-faint: #63636e !important;
      --wgg-line: #222228 !important;
      --wgg-hover: #111116 !important;
      --wgg-selected: #142038 !important;
      border: 0 !important;
    }
    :host([theme="light"]) {
      --wgg-bg: #ffffff !important;
      --wgg-panel: #ffffff !important;
      --wgg-panel-raised: #f4f4f6 !important;
      --wgg-ink: #09090b !important;
      --wgg-muted: #52525b !important;
      --wgg-faint: #8e8e98 !important;
      --wgg-line: #e4e4e7 !important;
      --wgg-hover: #f4f4f6 !important;
      --wgg-selected: #e8f0fe !important;
      border: 0 !important;
    }
    .toolbar {
      flex-wrap: wrap;
      gap: 6px 10px !important;
    }
    .ref {
      cursor: pointer !important;
      border-radius: 999px !important;
      padding: 0 7px !important;
      transform-origin: center center;
      will-change: transform;
      transition: filter 120ms ease, box-shadow 120ms ease;
    }
    .ref:hover {
      filter: brightness(1.15);
      box-shadow: 0 1px 6px rgba(59, 130, 246, 0.35);
    }
    .ref-select, .icon-button, .menu-item, .action {
      border-radius: 6px !important;
      transform-origin: center center;
      will-change: transform;
    }
    @container wgg (max-width: 760px) {
      .toolbar {
        gap: 6px !important;
        padding: 6px 8px !important;
      }
      .branch-control {
        min-width: 0 !important;
      }
      .tools {
        flex: none;
      }
      .header > .col-date,
      .header > .col-author,
      .row > .date,
      .row > .author {
        display: none !important;
      }
    }
  `;
  shadow.appendChild(style);

  let selectorCheckDone = false;
  let selectorCheckTimer: ReturnType<typeof setTimeout> | null = null;
  let checkObserver: MutationObserver | null = null;
  const hasNonStyleChildren = () =>
    Array.from(shadow.children || []).some((el) => el.tagName !== "STYLE");
  const checkExpectedSelectors = () => {
    if (selectorCheckDone) return;
    if (!hasNonStyleChildren()) return;
    selectorCheckDone = true;
    checkObserver?.disconnect();
    for (const sel of [".toolbar", ".ref-select"]) {
      if (!shadow.querySelector(sel)) {
        console.warn(
          `[git-tree-vision] Expected <web-git-graph> shadow selector missing: ${sel}`
        );
      }
    }
  };
  if (hasNonStyleChildren()) {
    selectorCheckTimer = setTimeout(checkExpectedSelectors, 0);
  } else if (typeof MutationObserver === "function") {
    checkObserver = new MutationObserver(() => {
      if (selectorCheckDone || selectorCheckTimer !== null) return;
      if (!hasNonStyleChildren()) return;
      selectorCheckTimer = setTimeout(checkExpectedSelectors, 0);
    });
    checkObserver.observe(shadow, { childList: true, subtree: true });
    setTimeout(() => {
      if (!selectorCheckDone) {
        selectorCheckDone = true;
        if (selectorCheckTimer !== null) {
          clearTimeout(selectorCheckTimer);
          selectorCheckTimer = null;
        }
        checkObserver?.disconnect();
      }
    }, 5000);
  }

  let pressedShadowEl: HTMLElement | null = null;

  shadow.addEventListener("pointerdown", (ev) => {
    const e = ev as PointerEvent;
    if (e.button !== 0) return;
    const rawTarget = e.target as { closest?: (sel: string) => HTMLElement | null } | null;
    if (!rawTarget || typeof rawTarget.closest !== "function") return;
    const btn = rawTarget.closest(WGG_TACTILE_INTERACTIVE_SELECTOR);
    if (!btn || btn.hasAttribute("disabled")) return;
    pressedShadowEl = btn;
    const isRef = btn.classList.contains("ref") || btn.classList.contains("ref-select");
    animateSpringPress(btn, isRef);
  });

  const releaseShadow = () => {
    if (!pressedShadowEl) return;
    const el = pressedShadowEl;
    pressedShadowEl = null;
    animateSpringRelease(el, el.classList.contains("ref"), true);
  };

  shadow.addEventListener("pointerup", releaseShadow);
  shadow.addEventListener("pointercancel", releaseShadow);

  if (onBranchChipClick) {
    shadow.addEventListener("click", (ev) => {
      const e = ev as MouseEvent;
      const rawTarget = e.target as { closest?: (sel: string) => HTMLElement | null } | null;
      if (!rawTarget || typeof rawTarget.closest !== "function") return;
      const chip = rawTarget.closest(".ref");
      if (!chip) return;
      if (chip.classList.contains("stash")) return;
      e.stopPropagation();
      const titleText = (chip.getAttribute("title") || "").trim();
      const fallbackText = (chip.textContent || "").replace(/^[◇≋↗⑂]\s*/u, "").trim();
      const refText = titleText || fallbackText;
      if (!refText) return;
      onBranchChipClick({
        refText,
        isRemote: chip.classList.contains("remote"),
        isTag: chip.classList.contains("tag"),
        clientX: e.clientX,
        clientY: e.clientY
      });
    });
  }
}
