import {
  filterVisibleCanvasItems,
  type CanvasData,
  type PositionedNode,
  type layoutCanvasGraph
} from "./canvas-layout";
import {
  buildCanvasRefIndex,
  computeCanvasNodeSignature,
  cubicPath,
  paletteColor,
  renderCanvasNodeInnerHtml,
  type CanvasRenderViewState
} from "./canvas-render";

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_NODE_POOL_SIZE = 120;
const MAX_EDGE_POOL_SIZE = 240;

export interface CanvasViewportPoolOptions {
  data: CanvasData;
  layout: ReturnType<typeof layoutCanvasGraph>;
  viewport: HTMLElement;
  edgesLayer: SVGGElement;
  overlay: HTMLElement;
  getZoom: () => number;
  getIsDark: () => boolean;
  getSelectedOid: () => string | null;
  getPairSource: () => CanvasRenderViewState["pairSource"];
  getPinnedOids: () => ReadonlySet<string>;
  getActiveDragOid: () => string | null;
  getFilterMatchOids: () => ReadonlySet<string> | null;
  getHoverTargetOid: () => string | null;
  getLocateFlashOid?: () => string | null;
}

export interface CanvasViewportPool {
  syncNow: () => void;
  scheduleSync: () => void;
  updateFilterVisuals: () => void;
  updateSelectionVisuals: () => void;
  getMountedNodeCount: () => number;
  dispose: () => void;
}

export function createCanvasViewportPool(opts: CanvasViewportPoolOptions): CanvasViewportPool {
  const { data, layout, viewport, edgesLayer, overlay } = opts;
  const refIndex = buildCanvasRefIndex(data);

  const mountedNodes = new Map<string, HTMLElement>();
  const freeNodePool: HTMLElement[] = [];
  const nodeSignatures = new WeakMap<HTMLElement, string>();

  const mountedEdges = new Map<string, SVGPathElement>();
  const freeEdgePool: SVGPathElement[] = [];

  let scheduledRaf: number | null = null;
  let disposed = false;

  const applyNodeStateClasses = (
    el: HTMLElement,
    node: PositionedNode,
    selectedOid: string | null,
    pairSource: CanvasRenderViewState["pairSource"],
    filterMatches: ReadonlySet<string> | null,
    hoverTargetOid: string | null
  ) => {
    const oid = node.commit.oid;
    const isHead = !node.isWorktree && oid === data.headSha;
    const isSelected = !node.isWorktree && oid === selectedOid;
    const isPairCommitSource =
      !node.isWorktree && pairSource?.kind === "commit" && pairSource.sha === oid;
    const isDropTarget = hoverTargetOid === oid;
    const locateFlashOid = opts.getLocateFlashOid?.() ?? null;
    const isLocateFlash = !node.isWorktree && Boolean(locateFlashOid) && oid === locateFlashOid;

    el.classList.toggle("worktree", Boolean(node.isWorktree));
    el.classList.toggle("is-head", isHead);
    el.classList.toggle("is-selected", isSelected);
    el.classList.toggle("ic-pair-source", isPairCommitSource);
    el.classList.toggle("drop-target", isDropTarget);
    el.classList.toggle("is-locate-flash", isLocateFlash);

    if (filterMatches === null) {
      el.classList.remove("is-filter-dim", "is-filter-match");
    } else if (node.isWorktree) {
      el.classList.add("is-filter-dim");
      el.classList.remove("is-filter-match");
    } else {
      const isHit = filterMatches.has(oid);
      el.classList.toggle("is-filter-match", isHit);
      el.classList.toggle("is-filter-dim", !isHit);
    }
  };

  const syncNow = () => {
    if (disposed || !viewport.isConnected) return;

    const zoom = opts.getZoom();
    const isDark = opts.getIsDark();
    const selectedOid = opts.getSelectedOid();
    const pairSource = opts.getPairSource();
    const pinnedOids = opts.getPinnedOids();
    const activeDragOid = opts.getActiveDragOid();
    const filterMatches = opts.getFilterMatchOids();
    const hoverTargetOid = opts.getHoverTargetOid();

    const slice = filterVisibleCanvasItems(
      layout,
      {
        scrollLeft: viewport.scrollLeft,
        scrollTop: viewport.scrollTop,
        viewportWidth: viewport.clientWidth || 800,
        viewportHeight: viewport.clientHeight || 500,
        zoom
      },
      pinnedOids
    );

    const viewSlice = { isDark, pairSource };

    // 1. Reconcile node anchors with OID pooling
    const wantedNodeOids = new Set<string>();
    for (const node of slice.nodes) wantedNodeOids.add(node.commit.oid);

    for (const [oid, el] of mountedNodes) {
      if (!wantedNodeOids.has(oid) && oid !== activeDragOid) {
        el.remove();
        mountedNodes.delete(oid);
        el.classList.remove(
          "worktree",
          "is-head",
          "is-selected",
          "ic-pair-source",
          "drop-target",
          "is-locate-flash",
          "is-filter-dim",
          "is-filter-match"
        );
        if (freeNodePool.length < MAX_NODE_POOL_SIZE) {
          freeNodePool.push(el);
        }
      }
    }

    let nodeFragment: DocumentFragment | null = null;
    for (const node of slice.nodes) {
      const oid = node.commit.oid;
      const color = paletteColor(node.colourIdx, isDark);
      const sig = computeCanvasNodeSignature(node, data, refIndex, viewSlice);

      let el = mountedNodes.get(oid);
      if (el) {
        el.style.left = `${node.x}px`;
        el.style.top = `${node.y}px`;
        el.style.setProperty("--node-color", color);
        applyNodeStateClasses(el, node, selectedOid, pairSource, filterMatches, hoverTargetOid);
        if (oid !== activeDragOid && nodeSignatures.get(el) !== sig) {
          el.innerHTML = renderCanvasNodeInnerHtml(node, data, refIndex, viewSlice);
          nodeSignatures.set(el, sig);
        }
      } else {
        el = freeNodePool.pop() ?? document.createElement("div");
        el.className = "ic-node-anchor";
        el.dataset.nodeOid = oid;
        el.style.left = `${node.x}px`;
        el.style.top = `${node.y}px`;
        el.style.setProperty("--node-color", color);
        applyNodeStateClasses(el, node, selectedOid, pairSource, filterMatches, hoverTargetOid);
        if (nodeSignatures.get(el) !== sig) {
          el.innerHTML = renderCanvasNodeInnerHtml(node, data, refIndex, viewSlice);
          nodeSignatures.set(el, sig);
        }
        mountedNodes.set(oid, el);
        if (!nodeFragment) nodeFragment = document.createDocumentFragment();
        nodeFragment.appendChild(el);
      }
    }
    if (nodeFragment) {
      overlay.appendChild(nodeFragment);
    }

    // 2. Reconcile SVG edges with pooling
    const wantedEdgeKeys = new Set<string>();
    const keyedEdges = slice.edges.map((edge) => {
      const key = `${edge.from.commit.oid}->${edge.to.commit.oid}:${edge.isMergeEdge ? 1 : 0}:${edge.isDashed ? 1 : 0}`;
      wantedEdgeKeys.add(key);
      return { key, edge };
    });

    for (const [key, pathEl] of mountedEdges) {
      if (!wantedEdgeKeys.has(key)) {
        pathEl.remove();
        mountedEdges.delete(key);
        if (freeEdgePool.length < MAX_EDGE_POOL_SIZE) {
          freeEdgePool.push(pathEl);
        }
      }
    }

    let edgeFragment: DocumentFragment | null = null;
    for (const { key, edge } of keyedEdges) {
      const stroke = paletteColor(edge.colourIdx, isDark);
      const d = cubicPath(edge.from.x, edge.from.y, edge.to.x, edge.to.y);
      const cls = edge.isDashed ? "ic-edge dashed" : "ic-edge";

      let pathEl = mountedEdges.get(key);
      if (pathEl) {
        if (pathEl.getAttribute("d") !== d) pathEl.setAttribute("d", d);
        if (pathEl.getAttribute("stroke") !== stroke) pathEl.setAttribute("stroke", stroke);
        if (pathEl.getAttribute("class") !== cls) pathEl.setAttribute("class", cls);
      } else {
        pathEl = freeEdgePool.pop() ?? document.createElementNS(SVG_NS, "path");
        pathEl.setAttribute("class", cls);
        pathEl.setAttribute("d", d);
        pathEl.setAttribute("stroke", stroke);
        mountedEdges.set(key, pathEl);
        if (!edgeFragment) edgeFragment = document.createDocumentFragment();
        edgeFragment.appendChild(pathEl);
      }
    }
    if (edgeFragment) {
      edgesLayer.appendChild(edgeFragment);
    }
  };

  const scheduleSync = () => {
    if (disposed || scheduledRaf !== null) return;
    scheduledRaf = requestAnimationFrame(() => {
      scheduledRaf = null;
      syncNow();
    });
  };

  const updateFilterVisuals = () => {
    const filterMatches = opts.getFilterMatchOids();
    for (const [oid, el] of mountedNodes) {
      if (filterMatches === null) {
        el.classList.remove("is-filter-dim", "is-filter-match");
      } else if (oid === "__WORKTREE__") {
        el.classList.add("is-filter-dim");
        el.classList.remove("is-filter-match");
      } else {
        const isHit = filterMatches.has(oid);
        el.classList.toggle("is-filter-match", isHit);
        el.classList.toggle("is-filter-dim", !isHit);
      }
    }
  };

  const updateSelectionVisuals = () => {
    const selectedOid = opts.getSelectedOid();
    const locateFlashOid = opts.getLocateFlashOid?.() ?? null;
    for (const [oid, el] of mountedNodes) {
      el.classList.toggle("is-selected", oid !== "__WORKTREE__" && oid === selectedOid);
      el.classList.toggle("is-locate-flash", oid !== "__WORKTREE__" && Boolean(locateFlashOid) && oid === locateFlashOid);
    }
  };

  const dispose = () => {
    disposed = true;
    if (scheduledRaf !== null) {
      cancelAnimationFrame(scheduledRaf);
      scheduledRaf = null;
    }
    mountedNodes.clear();
    freeNodePool.length = 0;
    mountedEdges.clear();
    freeEdgePool.length = 0;
  };

  return {
    syncNow,
    scheduleSync,
    updateFilterVisuals,
    updateSelectionVisuals,
    getMountedNodeCount: () => mountedNodes.size,
    dispose
  };
}
