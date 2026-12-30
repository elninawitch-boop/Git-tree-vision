import {
  CANVAS_MAX_ZOOM,
  CANVAS_MIN_ZOOM,
  computeBoxZoomTarget,
  computeOverviewFitTransform,
  type CanvasData,
  type layoutCanvasGraph
} from "./canvas-layout";
import { paletteColor } from "./canvas-render";

export interface CanvasOverviewControllerOptions {
  data: CanvasData;
  layout: ReturnType<typeof layoutCanvasGraph>;
  canvasBody: HTMLElement;
  viewport: HTMLElement;
  minimapWrap: HTMLElement;
  minimapCard: HTMLElement;
  minimapCanvas: HTMLCanvasElement;
  minimapExpandBtn: HTMLElement;
  overviewLayer: HTMLElement;
  overviewCanvas: HTMLCanvasElement;
  boxZoomRect: HTMLElement;
  getZoom: () => number;
  getIsDark: () => boolean;
  getSelectedOid: () => string | null;
  getFilterMatchOids: () => ReadonlySet<string> | null;
  getOverviewMode: () => boolean;
  getMinimapOpen: () => boolean;
  setOverviewMode: (open: boolean) => void;
  setGestureActive: (active: boolean) => void;
  applyZoomAndScroll: (zoom: number, scrollLeft: number, scrollTop: number) => void;
  animateCameraTo: (zoom: number, scrollLeft: number, scrollTop: number, durationMs?: number) => void;
}

export interface CanvasOverviewController {
  draw: () => void;
  scheduleDraw: () => void;
  resizeAndDraw: () => void;
  syncModeVisibility: () => void;
  dispose: () => void;
}

interface ThemeColors {
  bg: string;
  raised: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
}

function readThemeColors(): ThemeColors {
  const s = getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string) => s.getPropertyValue(name).trim() || fallback;
  return {
    bg: pick("--wb-bg", "#ffffff"),
    raised: pick("--wb-raised", "#f8fafc"),
    border: pick("--wb-border", "#cbd5e1"),
    text: pick("--wb-text", "#0f172a"),
    muted: pick("--wb-muted", "#64748b"),
    accent: pick("--wb-accent", "#2563eb")
  };
}

function drawCubic(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): void {
  ctx.beginPath();
  if (Math.abs(y1 - y2) < 0.5) {
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
  } else {
    const dx = Math.max(8, (x2 - x1) * 0.52);
    ctx.moveTo(x1, y1);
    ctx.bezierCurveTo(x1 + dx, y1, x2 - dx, y2, x2, y2);
  }
  ctx.stroke();
}

function drawRoundedPill(
  ctx: CanvasRenderingContext2D,
  text: string,
  centerX: number,
  centerY: number,
  bg: string,
  fg: string,
  border: string,
  canvasW: number
): void {
  ctx.font = "600 10px system-ui, -apple-system, sans-serif";
  const maxText = text.length > 20 ? `${text.slice(0, 19)}…` : text;
  const padX = 6;
  const h = 16;
  const w = ctx.measureText(maxText).width + padX * 2;
  const r = h / 2;
  const lx = Math.max(4, Math.min(canvasW - w - 4, centerX - w / 2));
  const ly = Math.max(4, centerY - h / 2);

  ctx.beginPath();
  ctx.moveTo(lx + r, ly);
  ctx.lineTo(lx + w - r, ly);
  ctx.quadraticCurveTo(lx + w, ly, lx + w, ly + r);
  ctx.lineTo(lx + w, ly + h - r);
  ctx.quadraticCurveTo(lx + w, ly + h, lx + w - r, ly + h);
  ctx.lineTo(lx + r, ly + h);
  ctx.quadraticCurveTo(lx, ly + h, lx, ly + h - r);
  ctx.lineTo(lx, ly + r);
  ctx.quadraticCurveTo(lx, ly, lx + r, ly);
  ctx.closePath();

  ctx.fillStyle = bg;
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 1.25;
  ctx.stroke();

  ctx.fillStyle = fg;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(maxText, lx + w / 2, ly + h / 2 + 0.5);
}

function clampVal(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function createCanvasOverviewController(
  opts: CanvasOverviewControllerOptions
): CanvasOverviewController {
  const {
    data,
    layout,
    canvasBody,
    viewport,
    minimapWrap,
    minimapCard,
    minimapCanvas,
    minimapExpandBtn,
    overviewLayer,
    overviewCanvas,
    boxZoomRect
  } = opts;

  const miniCtx = minimapCanvas.getContext("2d");
  const overCtx = overviewCanvas.getContext("2d");

  let disposed = false;
  let drawRaf: number | null = null;
  let altKeyDown = false;
  let altGestureUsed = false;

  let miniW = 196;
  let miniH = 108;
  let overW = 800;
  let overH = 500;
  let dpr = Math.min(2, window.devicePixelRatio || 1);

  interface MiniDragState {
    kind: "scrub" | "box";
    pointerId: number;
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    moved: boolean;
    offsetWorldX: number;
    offsetWorldY: number;
  }

  interface OverDragState {
    pointerId: number;
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    moved: boolean;
  }

  interface ViewportBoxZoomState {
    pointerId: number;
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    moved: boolean;
  }

  let miniDrag: MiniDragState | null = null;
  let overDrag: OverDragState | null = null;
  let overHover: { x: number; y: number } | null = null;
  let vpBoxDrag: ViewportBoxZoomState | null = null;

  const getMiniTransform = () =>
    computeOverviewFitTransform(layout.width, layout.height, miniW, miniH, 8, 3.5);

  const getOverTransform = () => {
    const topPad = 48;
    const base = computeOverviewFitTransform(
      layout.width,
      layout.height,
      overW,
      Math.max(120, overH - topPad),
      26,
      2.4
    );
    return {
      scale: base.scale,
      scaleX: base.scaleX,
      scaleY: base.scaleY,
      offsetX: base.offsetX,
      offsetY: base.offsetY + topPad
    };
  };

  const getDetailViewportWorldRect = () => {
    const z = Math.max(0.1, opts.getZoom());
    const vw = viewport.clientWidth || 800;
    const vh = viewport.clientHeight || 500;
    return {
      left: viewport.scrollLeft / z,
      top: viewport.scrollTop / z,
      width: vw / z,
      height: vh / z
    };
  };

  const getClampedViewportMiniRect = (t: {
    scaleX: number;
    scaleY: number;
    offsetX: number;
    offsetY: number;
  }) => {
    const vr = getDetailViewportWorldRect();
    const visLeft = clampVal(vr.left, 0, layout.width);
    const visRight = clampVal(vr.left + vr.width, visLeft, layout.width);
    const visTop = clampVal(vr.top, 0, layout.height);
    const visBottom = clampVal(vr.top + vr.height, visTop, layout.height);

    const rawX = t.offsetX + visLeft * t.scaleX;
    const rawY = t.offsetY + visTop * t.scaleY;
    const rawW = (visRight - visLeft) * t.scaleX;
    const rawH = (visBottom - visTop) * t.scaleY;

    const rw = Math.min(miniW - 4, Math.max(14, rawW));
    const rh = Math.min(miniH - 4, Math.max(12, rawH));
    const cx = rawX + rawW * 0.5;
    const cy = rawY + rawH * 0.5;
    const rx = clampVal(cx - rw * 0.5, 2, miniW - 2 - rw);
    const ry = clampVal(cy - rh * 0.5, 2, miniH - 2 - rh);
    return { rx, ry, rw, rh };
  };

  const sizeCanvases = () => {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const bodyW = canvasBody.clientWidth || 800;
    const bodyH = canvasBody.clientHeight || 500;

    if (bodyW < 520) {
      miniW = 148;
      miniH = 82;
    } else {
      miniW = 196;
      miniH = 108;
    }
    minimapCanvas.style.width = `${miniW}px`;
    minimapCanvas.style.height = `${miniH}px`;
    minimapCanvas.width = Math.round(miniW * dpr);
    minimapCanvas.height = Math.round(miniH * dpr);

    overW = Math.max(200, bodyW);
    overH = Math.max(160, bodyH);
    overviewCanvas.width = Math.round(overW * dpr);
    overviewCanvas.height = Math.round(overH * dpr);
  };

  const drawMinimap = () => {
    if (!miniCtx || opts.getOverviewMode() || !opts.getMinimapOpen()) return;
    const colors = readThemeColors();
    const isDark = opts.getIsDark();
    const filterMatches = opts.getFilterMatchOids();
    const t = getMiniTransform();
    const { scaleX, scaleY, offsetX, offsetY } = t;

    miniCtx.save();
    miniCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    miniCtx.clearRect(0, 0, miniW, miniH);
    miniCtx.fillStyle = colors.raised;
    miniCtx.fillRect(0, 0, miniW, miniH);

    // Subtle content bounds frame inside minimap
    miniCtx.save();
    miniCtx.strokeStyle = colors.border;
    miniCtx.globalAlpha = 0.55;
    miniCtx.lineWidth = 1;
    miniCtx.setLineDash([3, 3]);
    miniCtx.strokeRect(offsetX, offsetY, layout.width * scaleX, layout.height * scaleY);
    miniCtx.restore();

    // Edges
    miniCtx.lineWidth = layout.edges.length > 500 ? 0.8 : 1.25;
    miniCtx.globalAlpha = 0.72;
    for (const edge of layout.edges) {
      miniCtx.strokeStyle = paletteColor(edge.colourIdx, isDark);
      drawCubic(
        miniCtx,
        offsetX + edge.from.x * scaleX,
        offsetY + edge.from.y * scaleY,
        offsetX + edge.to.x * scaleX,
        offsetY + edge.to.y * scaleY
      );
    }
    miniCtx.globalAlpha = 1;

    // Nodes
    const dotRadius = layout.nodes.length > 300 ? 1.4 : 2.1;
    for (const node of layout.nodes) {
      const mx = offsetX + node.x * scaleX;
      const my = offsetY + node.y * scaleY;
      const isHead = !node.isWorktree && node.commit.oid === data.headSha;
      const isHit = filterMatches !== null && !node.isWorktree && filterMatches.has(node.commit.oid);

      if (isHead) {
        miniCtx.beginPath();
        miniCtx.arc(mx, my, 4.5, 0, Math.PI * 2);
        miniCtx.fillStyle = colors.accent;
        miniCtx.globalAlpha = 0.28;
        miniCtx.fill();
        miniCtx.globalAlpha = 1;
      } else if (isHit) {
        miniCtx.beginPath();
        miniCtx.arc(mx, my, 3.6, 0, Math.PI * 2);
        miniCtx.fillStyle = colors.accent;
        miniCtx.globalAlpha = 0.35;
        miniCtx.fill();
        miniCtx.globalAlpha = 1;
      }

      miniCtx.beginPath();
      miniCtx.arc(mx, my, isHead ? 2.6 : dotRadius, 0, Math.PI * 2);
      miniCtx.fillStyle = isHead
        ? colors.accent
        : filterMatches !== null && !isHit
          ? colors.border
          : paletteColor(node.colourIdx, isDark);
      miniCtx.fill();
    }

    // Tiny branch tip ticks
    for (const br of data.localBranches) {
      const node = layout.nodeMap.get(br.sha);
      if (!node) continue;
      miniCtx.fillStyle = br.name === data.currentBranch ? colors.accent : paletteColor(node.colourIdx, isDark);
      miniCtx.fillRect(offsetX + node.x * scaleX - 2, offsetY + node.y * scaleY - 6, 4, 2.2);
    }

    // Current detail viewport rectangle (clamped strictly inside minimap card)
    const { rx, ry, rw, rh } = getClampedViewportMiniRect(t);

    miniCtx.save();
    miniCtx.fillStyle = colors.accent;
    miniCtx.globalAlpha = 0.14;
    miniCtx.fillRect(rx, ry, rw, rh);
    miniCtx.globalAlpha = 0.95;
    miniCtx.strokeStyle = colors.accent;
    miniCtx.lineWidth = 1.5;
    miniCtx.strokeRect(rx, ry, rw, rh);
    miniCtx.restore();

    // Rubber-band box selection overlay
    if (miniDrag && miniDrag.kind === "box" && miniDrag.moved) {
      const bx = Math.min(miniDrag.startX, miniDrag.curX);
      const by = Math.min(miniDrag.startY, miniDrag.curY);
      const bw = Math.abs(miniDrag.curX - miniDrag.startX);
      const bh = Math.abs(miniDrag.curY - miniDrag.startY);
      miniCtx.save();
      miniCtx.fillStyle = colors.accent;
      miniCtx.globalAlpha = 0.22;
      miniCtx.fillRect(bx, by, bw, bh);
      miniCtx.globalAlpha = 1;
      miniCtx.strokeStyle = colors.accent;
      miniCtx.lineWidth = 1.25;
      miniCtx.setLineDash([4, 2]);
      miniCtx.strokeRect(bx, by, bw, bh);
      miniCtx.restore();
    }

    miniCtx.restore();
  };

  const drawOverview = () => {
    if (!overCtx || !opts.getOverviewMode()) return;
    const colors = readThemeColors();
    const isDark = opts.getIsDark();
    const selectedOid = opts.getSelectedOid();
    const filterMatches = opts.getFilterMatchOids();
    const { scaleX, scaleY, offsetX, offsetY } = getOverTransform();

    overCtx.save();
    overCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    overCtx.clearRect(0, 0, overW, overH);
    overCtx.fillStyle = colors.bg;
    overCtx.fillRect(0, 0, overW, overH);

    // Subtle reference outline of the current detail viewport (clamped to graph bounds, never intercepts dragging)
    const vr = getDetailViewportWorldRect();
    const vLeft = clampVal(vr.left, 0, layout.width);
    const vRight = clampVal(vr.left + vr.width, vLeft, layout.width);
    const vTop = clampVal(vr.top, 0, layout.height);
    const vBottom = clampVal(vr.top + vr.height, vTop, layout.height);
    overCtx.save();
    overCtx.fillStyle = colors.accent;
    overCtx.globalAlpha = 0.08;
    overCtx.fillRect(offsetX + vLeft * scaleX, offsetY + vTop * scaleY, (vRight - vLeft) * scaleX, (vBottom - vTop) * scaleY);
    overCtx.globalAlpha = 0.55;
    overCtx.strokeStyle = colors.accent;
    overCtx.lineWidth = 1.25;
    overCtx.setLineDash([5, 4]);
    overCtx.strokeRect(offsetX + vLeft * scaleX, offsetY + vTop * scaleY, (vRight - vLeft) * scaleX, (vBottom - vTop) * scaleY);
    overCtx.restore();

    // Edges
    overCtx.lineWidth = layout.edges.length > 400 ? 1.4 : 2.6;
    overCtx.lineCap = "round";
    overCtx.globalAlpha = 0.85;
    for (const edge of layout.edges) {
      overCtx.strokeStyle = paletteColor(edge.colourIdx, isDark);
      drawCubic(
        overCtx,
        offsetX + edge.from.x * scaleX,
        offsetY + edge.from.y * scaleY,
        offsetX + edge.to.x * scaleX,
        offsetY + edge.to.y * scaleY
      );
    }
    overCtx.globalAlpha = 1;

    // Nodes
    const dotRadius = layout.nodes.length > 300 ? 2.6 : layout.nodes.length > 100 ? 3.8 : 5.2;
    for (const node of layout.nodes) {
      const ox = offsetX + node.x * scaleX;
      const oy = offsetY + node.y * scaleY;
      const laneCol = paletteColor(node.colourIdx, isDark);
      const isHead = !node.isWorktree && node.commit.oid === data.headSha;
      const isSelected = !node.isWorktree && node.commit.oid === selectedOid;
      const isHit = filterMatches !== null && !node.isWorktree && filterMatches.has(node.commit.oid);

      if (isHead || isSelected) {
        overCtx.beginPath();
        overCtx.arc(ox, oy, dotRadius + 6, 0, Math.PI * 2);
        overCtx.fillStyle = colors.accent;
        overCtx.globalAlpha = 0.24;
        overCtx.fill();
        overCtx.globalAlpha = 1;
      } else if (isHit) {
        overCtx.beginPath();
        overCtx.arc(ox, oy, dotRadius + 4, 0, Math.PI * 2);
        overCtx.fillStyle = colors.accent;
        overCtx.globalAlpha = 0.35;
        overCtx.fill();
        overCtx.globalAlpha = 1;
      }

      overCtx.beginPath();
      overCtx.arc(ox, oy, isHead ? dotRadius + 1.5 : dotRadius, 0, Math.PI * 2);
      overCtx.fillStyle = isHead
        ? colors.accent
        : filterMatches !== null && !isHit
          ? colors.border
          : laneCol;
      overCtx.fill();
      overCtx.strokeStyle = colors.bg;
      overCtx.lineWidth = layout.nodes.length > 300 ? 0.8 : 1.5;
      overCtx.stroke();
    }

    // Compact branch labels clamped inside canvas
    const drawnAtSha = new Set<string>();
    const maxLabels = 24;
    let drawnCount = 0;
    const sortedBranches = data.localBranches.slice().sort((a, b) => {
      if (a.name === data.currentBranch) return -1;
      if (b.name === data.currentBranch) return 1;
      return a.name.localeCompare(b.name);
    });
    for (const br of sortedBranches) {
      if (drawnCount >= maxLabels) break;
      const node = layout.nodeMap.get(br.sha);
      if (!node || drawnAtSha.has(br.sha)) continue;
      drawnAtSha.add(br.sha);
      drawnCount += 1;

      const isCurrent = br.name === data.currentBranch && !data.detachedHead;
      const label = isCurrent ? `HEAD → ${br.name}` : br.name;
      const laneCol = paletteColor(node.colourIdx, isDark);
      const px = offsetX + node.x * scaleX;
      const py = offsetY + node.y * scaleY - (dotRadius + 16);
      drawRoundedPill(
        overCtx,
        label,
        px,
        py,
        isCurrent ? colors.accent : colors.raised,
        isCurrent ? "#ffffff" : colors.text,
        isCurrent ? colors.accent : laneCol,
        overW
      );
    }

    // Hover target preview frame (size of 100% viewport, or smaller when Alt held)
    if (overHover && (!overDrag || !overDrag.moved)) {
      const previewZoom = altKeyDown ? 1.35 : 1.0;
      const vw = viewport.clientWidth || 800;
      const vh = viewport.clientHeight || 500;
      const fw = (vw / previewZoom) * scaleX;
      const fh = (vh / previewZoom) * scaleY;
      overCtx.save();
      overCtx.fillStyle = colors.accent;
      overCtx.globalAlpha = 0.08;
      overCtx.fillRect(overHover.x - fw / 2, overHover.y - fh / 2, fw, fh);
      overCtx.globalAlpha = 0.85;
      overCtx.strokeStyle = colors.accent;
      overCtx.lineWidth = 1.5;
      overCtx.setLineDash([5, 3]);
      overCtx.strokeRect(overHover.x - fw / 2, overHover.y - fh / 2, fw, fh);
      overCtx.restore();
    }

    // Active drag-to-box-zoom rectangle
    if (overDrag && overDrag.moved) {
      const bx = Math.min(overDrag.startX, overDrag.curX);
      const by = Math.min(overDrag.startY, overDrag.curY);
      const bw = Math.abs(overDrag.curX - overDrag.startX);
      const bh = Math.abs(overDrag.curY - overDrag.startY);
      overCtx.save();
      overCtx.fillStyle = colors.accent;
      overCtx.globalAlpha = 0.16;
      overCtx.fillRect(bx, by, bw, bh);
      overCtx.globalAlpha = 1;
      overCtx.strokeStyle = colors.accent;
      overCtx.lineWidth = 1.75;
      overCtx.setLineDash([6, 3]);
      overCtx.strokeRect(bx, by, bw, bh);
      overCtx.restore();
    }

    overCtx.restore();
  };

  const draw = () => {
    if (disposed) return;
    if (opts.getOverviewMode()) {
      drawOverview();
    } else {
      drawMinimap();
    }
  };

  const scheduleDraw = () => {
    if (disposed || drawRaf !== null) return;
    drawRaf = requestAnimationFrame(() => {
      drawRaf = null;
      draw();
    });
  };

  const syncModeVisibility = () => {
    const isOver = opts.getOverviewMode();
    const isMiniOpen = opts.getMinimapOpen();
    overviewLayer.hidden = !isOver;
    minimapWrap.hidden = isOver;
    minimapCard.hidden = !isMiniOpen;
    minimapExpandBtn.hidden = isMiniOpen;
  };

  const resizeAndDraw = () => {
    if (disposed) return;
    sizeCanvases();
    syncModeVisibility();
    draw();
  };

  // --- Minimap pointer events ---
  const onMiniPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = minimapCanvas.getBoundingClientRect();
    const mx = clampVal(e.clientX - rect.left, 0, miniW);
    const my = clampVal(e.clientY - rect.top, 0, miniH);
    try {
      minimapCanvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore if unsupported
    }

    const t = getMiniTransform();
    const { scaleX, scaleY } = t;
    const { rx, ry, rw, rh } = getClampedViewportMiniRect(t);

    const inside = mx >= rx && mx <= rx + rw && my >= ry && my <= ry + rh;
    // Holding Alt ALWAYS forces box-zoom even inside the already-visible blue viewport box!
    const forceBox = e.altKey || !inside;
    if (e.altKey) altGestureUsed = true;

    opts.setGestureActive(true);
    miniDrag = {
      kind: forceBox ? "box" : "scrub",
      pointerId: e.pointerId,
      startX: mx,
      startY: my,
      curX: mx,
      curY: my,
      moved: false,
      offsetWorldX: (mx - (rx + rw * 0.5)) / Math.max(1e-6, scaleX),
      offsetWorldY: (my - (ry + rh * 0.5)) / Math.max(1e-6, scaleY)
    };
  };

  const onMiniPointerMove = (e: PointerEvent) => {
    if (!miniDrag || e.pointerId !== miniDrag.pointerId) return;
    const rect = minimapCanvas.getBoundingClientRect();
    const mx = clampVal(e.clientX - rect.left, 0, miniW);
    const my = clampVal(e.clientY - rect.top, 0, miniH);
    miniDrag.curX = mx;
    miniDrag.curY = my;
    if (Math.hypot(mx - miniDrag.startX, my - miniDrag.startY) >= 5) {
      miniDrag.moved = true;
    }

    if (miniDrag.kind === "scrub") {
      const { scaleX, scaleY, offsetX, offsetY } = getMiniTransform();
      const safeScaleX = Math.max(1e-6, scaleX);
      const safeScaleY = Math.max(1e-6, scaleY);
      const centerWorldX = (mx - offsetX) / safeScaleX - miniDrag.offsetWorldX;
      const centerWorldY = (my - offsetY) / safeScaleY - miniDrag.offsetWorldY;
      const z = opts.getZoom();
      const vw = viewport.clientWidth || 800;
      const vh = viewport.clientHeight || 500;
      const maxSl = Math.max(0, layout.width * z - vw);
      const maxSt = Math.max(0, layout.height * z - vh);
      opts.applyZoomAndScroll(
        z,
        clampVal(centerWorldX * z - vw * 0.5, 0, maxSl),
        clampVal(centerWorldY * z - vh * 0.5, 0, maxSt)
      );
    } else {
      scheduleDraw();
    }
  };

  const endMiniDrag = (e: PointerEvent, commit: boolean) => {
    if (!miniDrag || e.pointerId !== miniDrag.pointerId) return;
    const d = miniDrag;
    miniDrag = null;
    try {
      minimapCanvas.releasePointerCapture(d.pointerId);
    } catch {
      // ignore
    }

    if (commit && d.kind === "box") {
      const { scaleX, scaleY, offsetX, offsetY } = getMiniTransform();
      const safeScaleX = Math.max(1e-6, scaleX);
      const safeScaleY = Math.max(1e-6, scaleY);
      const vw = viewport.clientWidth || 800;
      const vh = viewport.clientHeight || 500;

      if (!d.moved) {
        const wx = clampVal((d.startX - offsetX) / safeScaleX, 0, layout.width);
        const wy = clampVal((d.startY - offsetY) / safeScaleY, 0, layout.height);
        const curZ = opts.getZoom();
        const targetZ = e.altKey
          ? Math.min(CANVAS_MAX_ZOOM, Math.max(1.0, +(curZ + 0.25).toFixed(2)))
          : curZ < 0.95
            ? 1.0
            : curZ;
        const maxSl = Math.max(0, layout.width * targetZ - vw);
        const maxSt = Math.max(0, layout.height * targetZ - vh);
        opts.animateCameraTo(
          targetZ,
          clampVal(wx * targetZ - vw * 0.5, 0, maxSl),
          clampVal(wy * targetZ - vh * 0.5, 0, maxSt)
        );
      } else {
        const x1 = (Math.min(d.startX, d.curX) - offsetX) / safeScaleX;
        const y1 = (Math.min(d.startY, d.curY) - offsetY) / safeScaleY;
        const x2 = (Math.max(d.startX, d.curX) - offsetX) / safeScaleX;
        const y2 = (Math.max(d.startY, d.curY) - offsetY) / safeScaleY;
        const target = computeBoxZoomTarget(
          { x1, y1, x2, y2 },
          vw,
          vh,
          layout.width,
          layout.height
        );
        opts.animateCameraTo(target.zoom, target.scrollLeft, target.scrollTop);
      }
    }

    opts.setGestureActive(false);
    scheduleDraw();
  };

  // --- Full Bird's-Eye Overview pointer events ---
  const onOverPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || !opts.getOverviewMode()) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = overviewCanvas.getBoundingClientRect();
    const ox = clampVal(e.clientX - rect.left, 0, overW);
    const oy = clampVal(e.clientY - rect.top, 0, overH);
    try {
      overviewCanvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (e.altKey) altGestureUsed = true;
    opts.setGestureActive(true);
    overDrag = {
      pointerId: e.pointerId,
      startX: ox,
      startY: oy,
      curX: ox,
      curY: oy,
      moved: false
    };
  };

  const onOverPointerMove = (e: PointerEvent) => {
    const rect = overviewCanvas.getBoundingClientRect();
    const ox = clampVal(e.clientX - rect.left, 0, overW);
    const oy = clampVal(e.clientY - rect.top, 0, overH);
    overHover = { x: ox, y: oy };

    if (overDrag && e.pointerId === overDrag.pointerId) {
      overDrag.curX = ox;
      overDrag.curY = oy;
      if (Math.hypot(ox - overDrag.startX, oy - overDrag.startY) >= 6) {
        overDrag.moved = true;
      }
    }
    if (opts.getOverviewMode()) scheduleDraw();
  };

  const onOverPointerLeave = () => {
    overHover = null;
    if (opts.getOverviewMode()) scheduleDraw();
  };

  const endOverDrag = (e: PointerEvent, commit: boolean) => {
    if (!overDrag || e.pointerId !== overDrag.pointerId) return;
    const d = overDrag;
    overDrag = null;
    try {
      overviewCanvas.releasePointerCapture(d.pointerId);
    } catch {
      // ignore
    }

    if (commit) {
      const { scaleX, scaleY, offsetX, offsetY } = getOverTransform();
      const safeScaleX = Math.max(1e-6, scaleX);
      const safeScaleY = Math.max(1e-6, scaleY);
      const vw = viewport.clientWidth || 800;
      const vh = viewport.clientHeight || 500;

      opts.setOverviewMode(false);
      syncModeVisibility();

      if (!d.moved) {
        const wx = clampVal((d.startX - offsetX) / safeScaleX, 0, layout.width);
        const wy = clampVal((d.startY - offsetY) / safeScaleY, 0, layout.height);
        const targetZ = e.altKey ? Math.min(CANVAS_MAX_ZOOM, 1.35) : 1.0;
        const maxSl = Math.max(0, layout.width * targetZ - vw);
        const maxSt = Math.max(0, layout.height * targetZ - vh);
        opts.animateCameraTo(
          targetZ,
          clampVal(wx * targetZ - vw * 0.5, 0, maxSl),
          clampVal(wy * targetZ - vh * 0.5, 0, maxSt)
        );
      } else {
        const x1 = (Math.min(d.startX, d.curX) - offsetX) / safeScaleX;
        const y1 = (Math.min(d.startY, d.curY) - offsetY) / safeScaleY;
        const x2 = (Math.max(d.startX, d.curX) - offsetX) / safeScaleX;
        const y2 = (Math.max(d.startY, d.curY) - offsetY) / safeScaleY;
        const target = computeBoxZoomTarget(
          { x1, y1, x2, y2 },
          vw,
          vh,
          layout.width,
          layout.height
        );
        opts.animateCameraTo(target.zoom, target.scrollLeft, target.scrollTop);
      }
    }

    opts.setGestureActive(false);
    scheduleDraw();
  };

  // --- Detail Canvas Alt + Box-Zoom, Alt + Click, and Alt/Ctrl + Wheel ---
  const updateBoxZoomRect = (x1: number, y1: number, x2: number, y2: number) => {
    const left = Math.min(x1, x2);
    const top = Math.min(y1, y2);
    const width = Math.abs(x2 - x1);
    const height = Math.abs(y2 - y1);
    boxZoomRect.style.left = `${left}px`;
    boxZoomRect.style.top = `${top}px`;
    boxZoomRect.style.width = `${width}px`;
    boxZoomRect.style.height = `${height}px`;
    boxZoomRect.hidden = false;
  };

  const onViewportPointerDownCapture = (e: PointerEvent) => {
    if (e.button !== 0 || !e.altKey || opts.getOverviewMode()) return;
    e.preventDefault();
    e.stopPropagation();
    altGestureUsed = true;

    const bodyRect = canvasBody.getBoundingClientRect();
    const x = clampVal(e.clientX - bodyRect.left, 0, bodyRect.width);
    const y = clampVal(e.clientY - bodyRect.top, 0, bodyRect.height);

    opts.setGestureActive(true);
    vpBoxDrag = {
      pointerId: e.pointerId,
      startX: x,
      startY: y,
      curX: x,
      curY: y,
      moved: false
    };
  };

  const onWindowPointerMove = (e: PointerEvent) => {
    if (!vpBoxDrag || e.pointerId !== vpBoxDrag.pointerId) return;
    const bodyRect = canvasBody.getBoundingClientRect();
    const x = clampVal(e.clientX - bodyRect.left, 0, bodyRect.width);
    const y = clampVal(e.clientY - bodyRect.top, 0, bodyRect.height);
    vpBoxDrag.curX = x;
    vpBoxDrag.curY = y;
    if (Math.hypot(x - vpBoxDrag.startX, y - vpBoxDrag.startY) >= 6) {
      vpBoxDrag.moved = true;
      updateBoxZoomRect(vpBoxDrag.startX, vpBoxDrag.startY, x, y);
    }
  };

  const endVpBoxZoom = (e: PointerEvent, commit: boolean) => {
    if (!vpBoxDrag || e.pointerId !== vpBoxDrag.pointerId) return;
    const d = vpBoxDrag;
    vpBoxDrag = null;
    boxZoomRect.hidden = true;

    if (commit) {
      const z = opts.getZoom();
      const vw = viewport.clientWidth || 800;
      const vh = viewport.clientHeight || 500;
      if (!d.moved) {
        const wx = (viewport.scrollLeft + d.startX) / z;
        const wy = (viewport.scrollTop + d.startY) / z;
        const targetZ = Math.min(CANVAS_MAX_ZOOM, +(z + 0.25).toFixed(2));
        const maxSl = Math.max(0, layout.width * targetZ - vw);
        const maxSt = Math.max(0, layout.height * targetZ - vh);
        opts.animateCameraTo(
          targetZ,
          clampVal(wx * targetZ - vw * 0.5, 0, maxSl),
          clampVal(wy * targetZ - vh * 0.5, 0, maxSt)
        );
      } else {
        const x1 = (viewport.scrollLeft + Math.min(d.startX, d.curX)) / z;
        const y1 = (viewport.scrollTop + Math.min(d.startY, d.curY)) / z;
        const x2 = (viewport.scrollLeft + Math.max(d.startX, d.curX)) / z;
        const y2 = (viewport.scrollTop + Math.max(d.startY, d.curY)) / z;
        const target = computeBoxZoomTarget(
          { x1, y1, x2, y2 },
          vw,
          vh,
          layout.width,
          layout.height
        );
        opts.animateCameraTo(target.zoom, target.scrollLeft, target.scrollTop);
      }
    }

    opts.setGestureActive(false);
  };

  const onWindowPointerUp = (e: PointerEvent) => {
    endVpBoxZoom(e, true);
  };

  const onWindowPointerCancel = (e: PointerEvent) => {
    endVpBoxZoom(e, false);
  };

  const onViewportWheel = (e: WheelEvent) => {
    if (!(e.altKey || e.ctrlKey) || opts.getOverviewMode()) return;
    e.preventDefault();
    if (e.altKey) altGestureUsed = true;

    const prevZ = opts.getZoom();
    const delta = e.deltaY < 0 ? 0.12 : -0.12;
    const nextZ = clampVal(+(prevZ + delta).toFixed(2), CANVAS_MIN_ZOOM, CANVAS_MAX_ZOOM);
    if (nextZ === prevZ) return;

    const vpRect = viewport.getBoundingClientRect();
    const localX = e.clientX - vpRect.left;
    const localY = e.clientY - vpRect.top;
    const worldX = (viewport.scrollLeft + localX) / prevZ;
    const worldY = (viewport.scrollTop + localY) / prevZ;

    const vw = viewport.clientWidth || 800;
    const vh = viewport.clientHeight || 500;
    const maxSl = Math.max(0, layout.width * nextZ - vw);
    const maxSt = Math.max(0, layout.height * nextZ - vh);
    opts.applyZoomAndScroll(
      nextZ,
      clampVal(worldX * nextZ - localX, 0, maxSl),
      clampVal(worldY * nextZ - localY, 0, maxSt)
    );
  };

  // --- Alt key visual cursor state ---
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Alt" && !isEditableTarget(e.target)) {
      altKeyDown = true;
      canvasBody.classList.add("is-alt-zoom");
      if (opts.getOverviewMode()) scheduleDraw();
    }
  };

  const onKeyUp = (e: KeyboardEvent) => {
    if (e.key === "Alt") {
      if (altGestureUsed) {
        e.preventDefault();
        altGestureUsed = false;
      }
      altKeyDown = false;
      canvasBody.classList.remove("is-alt-zoom");
      if (opts.getOverviewMode()) scheduleDraw();
    }
  };

  const onWindowBlur = () => {
    altKeyDown = false;
    altGestureUsed = false;
    canvasBody.classList.remove("is-alt-zoom");
    if (vpBoxDrag) {
      vpBoxDrag = null;
      boxZoomRect.hidden = true;
      opts.setGestureActive(false);
    }
  };

  minimapCanvas.addEventListener("pointerdown", onMiniPointerDown);
  minimapCanvas.addEventListener("pointermove", onMiniPointerMove);
  minimapCanvas.addEventListener("pointerup", (e) => endMiniDrag(e, true));
  minimapCanvas.addEventListener("pointercancel", (e) => endMiniDrag(e, false));

  overviewCanvas.addEventListener("pointerdown", onOverPointerDown);
  overviewCanvas.addEventListener("pointermove", onOverPointerMove);
  overviewCanvas.addEventListener("pointerleave", onOverPointerLeave);
  overviewCanvas.addEventListener("pointerup", (e) => endOverDrag(e, true));
  overviewCanvas.addEventListener("pointercancel", (e) => endOverDrag(e, false));

  viewport.addEventListener("pointerdown", onViewportPointerDownCapture, { capture: true });
  viewport.addEventListener("wheel", onViewportWheel, { passive: false });
  window.addEventListener("pointermove", onWindowPointerMove);
  window.addEventListener("pointerup", onWindowPointerUp);
  window.addEventListener("pointercancel", onWindowPointerCancel);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onWindowBlur);

  sizeCanvases();
  syncModeVisibility();

  const dispose = () => {
    disposed = true;
    if (drawRaf !== null) {
      cancelAnimationFrame(drawRaf);
      drawRaf = null;
    }
    minimapCanvas.removeEventListener("pointerdown", onMiniPointerDown);
    minimapCanvas.removeEventListener("pointermove", onMiniPointerMove);
    overviewCanvas.removeEventListener("pointerdown", onOverPointerDown);
    overviewCanvas.removeEventListener("pointermove", onOverPointerMove);
    overviewCanvas.removeEventListener("pointerleave", onOverPointerLeave);
    viewport.removeEventListener("pointerdown", onViewportPointerDownCapture, { capture: true });
    viewport.removeEventListener("wheel", onViewportWheel);
    window.removeEventListener("pointermove", onWindowPointerMove);
    window.removeEventListener("pointerup", onWindowPointerUp);
    window.removeEventListener("pointercancel", onWindowPointerCancel);
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onWindowBlur);
  };

  return {
    draw,
    scheduleDraw,
    resizeAndDraw,
    syncModeVisibility,
    dispose
  };
}
