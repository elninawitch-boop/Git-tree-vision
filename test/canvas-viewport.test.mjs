import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CANVAS_MAX_ZOOM,
  CANVAS_MIN_ZOOM,
  computeBoxZoomTarget,
  computeCanvasFilterMatches,
  computeOverviewFitTransform,
  filterVisibleCanvasItems,
  layoutCanvasGraph
} from "../.tmp-test/canvas-layout.mjs";

function makeCommit(oid, parents, subject = oid, authorName = "Dev") {
  return {
    oid,
    parents,
    authorName,
    authorEmail: `${authorName.toLowerCase()}@example.com`,
    authoredAt: "2026-12-30T00:00:00Z",
    committedAt: "2026-12-30T00:00:00Z",
    subject
  };
}

function assertNoCollisionsOrInversions(layout, label) {
  const occupied = new Set();
  for (const node of layout.nodes) {
    const key = `${node.col}:${node.lane}`;
    assert.equal(occupied.has(key), false, `${label}: duplicate (col, lane) at ${key}`);
    occupied.add(key);
  }
  for (const edge of layout.edges) {
    assert.ok(
      edge.from.col < edge.to.col,
      `${label}: parent col (${edge.from.col}) must be < child col (${edge.to.col})`
    );
  }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Task 3.3 canvas layout hardening, culling & box-zoom math", () => {
  it("lays out a 50,000-commit linear chain iteratively without stack overflow", () => {
    const COUNT = 50_000;
    const commits = new Array(COUNT);
    // Newest-first as returned by git log
    for (let i = 0; i < COUNT; i++) {
      const idx = COUNT - 1 - i;
      const oid = `c${String(idx).padStart(6, "0")}`;
      const parents = idx > 0 ? [`c${String(idx - 1).padStart(6, "0")}`] : [];
      commits[i] = makeCommit(oid, parents, `commit #${idx}`);
    }

    const data = {
      repoId: "linear-50k",
      repoName: "linear-50k",
      resolvedPath: "/linear-50k",
      currentBranch: "main",
      detachedHead: false,
      headSha: `c${String(COUNT - 1).padStart(6, "0")}`,
      commits,
      localBranches: [{ name: "main", sha: `c${String(COUNT - 1).padStart(6, "0")}` }],
      remoteBranches: [{ name: "origin/main", sha: `c${String(COUNT - 1).padStart(6, "0")}` }],
      tags: [],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    };

    const t0 = performance.now();
    const layout = layoutCanvasGraph(data);
    const ms = performance.now() - t0;

    assert.equal(layout.nodes.length, COUNT);
    assert.equal(layout.edges.length, COUNT - 1);
    assertNoCollisionsOrInversions(layout, "50k linear chain");
    console.log(`BENCH: 50,000-commit linear layout = ${ms.toFixed(1)}ms`);
  });

  it("lays out a 5,000-commit multi-branch random DAG deterministically with zero collisions or inversions", () => {
    const COUNT = 5_000;
    const rng = mulberry32(42);
    const oldestFirst = [];
    const branchTips = new Map();
    const branchNames = Array.from({ length: 35 }, (_, i) => (i === 0 ? "main" : `feat/b-${i}`));

    for (let i = 0; i < COUNT; i++) {
      const oid = `d${String(i).padStart(5, "0")}`;
      let parents = [];
      const bName = branchNames[i < 35 ? i : Math.floor(rng() * branchNames.length)];
      if (i > 0) {
        const prevTip = branchTips.get(bName) ?? oldestFirst[Math.floor(rng() * oldestFirst.length)].oid;
        parents.push(prevTip);
        if (i > 20 && rng() < 0.12) {
          const otherIdx = Math.floor(rng() * i);
          const otherOid = oldestFirst[otherIdx].oid;
          if (otherOid !== prevTip) parents.push(otherOid);
        }
      }
      oldestFirst.push(makeCommit(oid, parents, `${bName} #${i}`, i % 3 === 0 ? "Alice" : "Bob"));
      branchTips.set(bName, oid);
    }

    const commits = oldestFirst.slice().reverse();
    const localBranches = branchNames.map((name) => ({ name, sha: branchTips.get(name) }));
    const remoteBranches = branchNames
      .slice(0, 20)
      .map((name) => ({ name: `origin/${name}`, sha: branchTips.get(name) }));
    // Add unrelated nested remotes to ensure precomputed hasRemoteFor stays exact
    for (let i = 0; i < 20; i++) {
      remoteBranches.push({ name: `origin/team/nested-${i}`, sha: branchTips.get("main") });
    }

    const data = {
      repoId: "dag-5k",
      repoName: "dag-5k",
      resolvedPath: "/dag-5k",
      currentBranch: "main",
      detachedHead: false,
      headSha: branchTips.get("main"),
      workingTree: { staged: 0, modified: 1, untracked: 0, total: 1, stashCount: 0 },
      commits,
      localBranches,
      remoteBranches,
      tags: [{ name: "v1.0", sha: oldestFirst[2500].oid }],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    };

    const t0 = performance.now();
    const layout1 = layoutCanvasGraph(data);
    const ms = performance.now() - t0;
    const layout2 = layoutCanvasGraph(data);

    assert.equal(layout1.nodes.length, COUNT + 1); // includes __WORKTREE__
    assertNoCollisionsOrInversions(layout1, "5k random DAG");

    // Determinism check across two runs
    assert.equal(layout1.nodes.length, layout2.nodes.length);
    for (let i = 0; i < 200; i += 10) {
      assert.equal(layout1.nodes[i].col, layout2.nodes[i].col);
      assert.equal(layout1.nodes[i].lane, layout2.nodes[i].lane);
    }
    console.log(`BENCH: 5,000-commit random DAG layout = ${ms.toFixed(1)}ms`);
  });

  it("caps mounted nodes below 300 on a 1,200-node layout and always preserves pinned nodes & spanning edges", () => {
    const COLS = 200;
    const LANES = 6;
    const commits = [];
    for (let c = 0; c < COLS; c++) {
      for (let l = 0; l < LANES; l++) {
        const oid = `n-${c}-${l}`;
        const parents = c > 0 ? [`n-${c - 1}-${l}`] : [];
        if (c === 150 && l === 0) parents.push("n-10-5"); // long spanning edge
        commits.push(makeCommit(oid, parents, `node ${c}:${l}`));
      }
    }
    commits.reverse();

    const localBranches = Array.from({ length: LANES }, (_, l) => ({
      name: l === 0 ? "main" : `branch-${l}`,
      sha: `n-${COLS - 1}-${l}`
    }));

    const data = {
      repoId: "cull-1200",
      repoName: "cull-1200",
      resolvedPath: "/cull-1200",
      currentBranch: "main",
      detachedHead: false,
      headSha: `n-${COLS - 1}-0`,
      commits,
      localBranches,
      remoteBranches: [],
      tags: [],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    };

    const layout = layoutCanvasGraph(data);
    assert.equal(layout.nodes.length, COLS * LANES);

    const pinnedOids = new Set(["n-0-0", "n-199-5", "n-5-3"]);
    const cases = [
      { scrollLeft: 0, scrollTop: 0, viewportWidth: 900, viewportHeight: 600, zoom: 0.35 },
      { scrollLeft: 4000, scrollTop: 0, viewportWidth: 1280, viewportHeight: 720, zoom: 0.35 },
      { scrollLeft: 12000, scrollTop: 100, viewportWidth: 1000, viewportHeight: 600, zoom: 0.6 },
      { scrollLeft: 15000, scrollTop: 0, viewportWidth: 900, viewportHeight: 600, zoom: 1.0 },
      { scrollLeft: 30000, scrollTop: 200, viewportWidth: 900, viewportHeight: 600, zoom: 1.0 },
      { scrollLeft: 50000, scrollTop: 0, viewportWidth: 1200, viewportHeight: 800, zoom: 2.0 },
      { scrollLeft: 0, scrollTop: 300, viewportWidth: 400, viewportHeight: 700, zoom: 1.0 },
      { scrollLeft: 8000, scrollTop: 200, viewportWidth: 400, viewportHeight: 700, zoom: 0.5 },
      { scrollLeft: 20000, scrollTop: 400, viewportWidth: 800, viewportHeight: 500, zoom: 1.25 },
      { scrollLeft: 28000, scrollTop: 500, viewportWidth: 1024, viewportHeight: 640, zoom: 0.8 }
    ];

    for (const rect of cases) {
      const slice = filterVisibleCanvasItems(layout, rect, pinnedOids);
      assert.ok(
        slice.nodes.length < 300,
        `expected < 300 mounted nodes for zoom=${rect.zoom} scrollLeft=${rect.scrollLeft}, got ${slice.nodes.length}`
      );
      const oidSet = new Set(slice.nodes.map((n) => n.commit.oid));
      for (const pinned of pinnedOids) {
        assert.equal(oidSet.has(pinned), true, `pinned node ${pinned} must stay mounted`);
      }
    }

    // Long spanning edge (n-10-5 -> n-150-0) should be included when looking at column ~80
    const midX = layout.nodeMap.get("n-80-2").x;
    const midSlice = filterVisibleCanvasItems(layout, {
      scrollLeft: midX - 400,
      scrollTop: 0,
      viewportWidth: 800,
      viewportHeight: 1200,
      zoom: 1.0
    });
    assert.ok(
      midSlice.edges.some((e) => e.from.commit.oid === "n-10-5" && e.to.commit.oid === "n-150-0"),
      "expected spanning edge across viewport to be included"
    );
  });

  it("computes overview fit, repeated box-zoom targets, and full-window filter matches accurately", () => {
    const fit = computeOverviewFitTransform(2000, 800, 400, 200, 20);
    assert.ok(fit.scale > 0 && fit.scale < 1);
    assert.ok(fit.offsetX >= 20 - 0.01);
    assert.ok(fit.offsetY >= 20 - 0.01);

    // Repeated tighter box-zoom inside already-visible area increases zoom monotonically up to CANVAS_MAX_ZOOM
    const z1 = computeBoxZoomTarget({ x1: 200, y1: 100, x2: 1400, y2: 700 }, 800, 500, 4000, 1200);
    const z2 = computeBoxZoomTarget({ x1: 500, y1: 200, x2: 1100, y2: 500 }, 800, 500, 4000, 1200);
    const z3 = computeBoxZoomTarget({ x1: 700, y1: 300, x2: 860, y2: 420 }, 800, 500, 4000, 1200);
    assert.ok(z1.zoom >= CANVAS_MIN_ZOOM && z1.zoom < z2.zoom, `expected z1 (${z1.zoom}) < z2 (${z2.zoom})`);
    assert.ok(z2.zoom < z3.zoom && z3.zoom <= CANVAS_MAX_ZOOM, `expected z2 (${z2.zoom}) < z3 (${z3.zoom}) <= ${CANVAS_MAX_ZOOM}`);

    // Very wide box clamps cleanly to CANVAS_MIN_ZOOM
    const zWide = computeBoxZoomTarget({ x1: 0, y1: 0, x2: 8000, y2: 3000 }, 800, 500, 8000, 3000);
    assert.equal(zWide.zoom, CANVAS_MIN_ZOOM);

    // Regression: wide/flat graph (6800x300) with a tall drag box covering huge empty vertical margin
    // MUST clamp to actual graph bounds and zoom IN (>= 1.2), never collapse to 0.35.
    const zFlat = computeBoxZoomTarget(
      { x1: 2000, y1: -1500, x2: 2800, y2: 2000 },
      1280,
      720,
      6800,
      300
    );
    assert.ok(zFlat.zoom >= 1.2, `expected flat-graph box-zoom >= 1.2, got ${zFlat.zoom}`);

    // Anisotropic minimap fit boosts vertical scale on wide/flat layouts while keeping bounds inside canvas
    const flatFit = computeOverviewFitTransform(6800, 300, 196, 108, 8, 3.5);
    assert.ok(flatFit.scaleY > flatFit.scaleX, `expected scaleY (${flatFit.scaleY}) > scaleX (${flatFit.scaleX})`);
    assert.ok(flatFit.offsetY >= 8 - 0.01);
    assert.ok(flatFit.offsetX >= 8 - 0.01);

    // Full-window filter counts matches across all commits independent of viewport culling
    const commits = Array.from({ length: 1200 }, (_, i) =>
      makeCommit(`m-${i}`, i > 0 ? [`m-${i - 1}`] : [], i === 10 || i === 1190 ? "needle feature" : "normal", i === 55 ? "SpecialAuthor" : "Dev")
    );
    const data = {
      repoId: "f",
      repoName: "f",
      resolvedPath: "/f",
      currentBranch: "main",
      detachedHead: false,
      headSha: "m-1199",
      commits,
      localBranches: [{ name: "topic/alpha", sha: "m-777" }],
      remoteBranches: [],
      tags: [{ name: "v9.9", sha: "m-333" }],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    };
    assert.equal(computeCanvasFilterMatches(data, "   "), null);
    assert.deepEqual([...computeCanvasFilterMatches(data, "needle").matchedOids].sort(), ["m-10", "m-1190"]);
    assert.deepEqual([...computeCanvasFilterMatches(data, "specialauthor").matchedOids], ["m-55"]);
    assert.deepEqual([...computeCanvasFilterMatches(data, "topic/alpha").matchedOids], ["m-777"]);
    assert.deepEqual([...computeCanvasFilterMatches(data, "v9.9").matchedOids], ["m-333"]);
    assert.equal(computeCanvasFilterMatches(data, "needle").totalCommits, 1200);
  });
});
