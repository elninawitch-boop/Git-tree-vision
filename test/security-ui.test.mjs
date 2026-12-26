import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { renderBranchPillHtml, escapeHtml } from "../.tmp-test/render-helpers.mjs";
import { layoutCanvasGraph } from "../.tmp-test/canvas-layout.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

describe("P1-1 HTML attribute & content escaping", () => {
  it("escapes double quotes in renderBranchPillHtml to prevent attribute injection", () => {
    const payload = 'x"onmouseover="alert(1)';
    const html = renderBranchPillHtml({ name: payload, isCurrent: false });

    assert.equal(html.includes("&quot;"), true);
    assert.equal(html.includes('"onmouseover='), false);
    assert.equal(/\sonmouseover=/i.test(html), false);
  });

  it("escapes HTML tags and single quotes in escapeHtml and renderBranchPillHtml", () => {
    const imgPayload = "<img src=x onerror=alert(1)>";
    const escapedImg = escapeHtml(imgPayload);
    assert.equal(escapedImg, "&lt;img src=x onerror=alert(1)&gt;");

    const pillImg = renderBranchPillHtml({ name: imgPayload, isCurrent: false });
    assert.equal(pillImg.includes("<img"), false);
    assert.equal(pillImg.includes("&lt;img"), true);

    assert.equal(escapeHtml("'single'"), "&#39;single&#39;");
  });
});

describe("Core & UI host decoupling", () => {
  const decoupledFiles = [
    "src/core/git-actions.ts",
    "src/ui/app.ts",
    "src/ui/canvas.ts",
    "src/ui/canvas-layout.ts",
    "src/ui/render-helpers.ts"
  ];

  for (const relPath of decoupledFiles) {
    it(`${relPath} has zero imports from @modelcontextprotocol/ or zod`, () => {
      const fullPath = path.join(rootDir, relPath);
      const source = fs.readFileSync(fullPath, "utf8");
      const importRegex = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](@modelcontextprotocol\/[^"']*|zod(?:\/[^"']*)?)["']/g;
      const matches = [...source.matchAll(importRegex)].map((m) => m[1]);
      assert.deepEqual(matches, []);
    });
  }
});

describe("Canvas branch lane separation", () => {
  const makeCommit = (oid, parents, subject = oid) => ({
    oid,
    parents,
    authorName: "Dev",
    authorEmail: "dev@example.com",
    authoredAt: "2026-12-26T00:00:00Z",
    committedAt: "2026-12-26T00:00:00Z",
    subject
  });

  it("places a committed child branch (vision) on a separate lane from parent branch (fix)", () => {
    const layout = layoutCanvasGraph({
      repoId: "r1",
      repoName: "demo",
      resolvedPath: "/demo",
      currentBranch: "vision",
      detachedHead: false,
      headSha: "v1",
      commits: [
        makeCommit("v1", ["f2"], "vision commit"),
        makeCommit("f2", ["f1"], "fix 2"),
        makeCommit("f1", ["m1"], "fix 1"),
        makeCommit("m1", [], "main root")
      ],
      localBranches: [
        { name: "main", sha: "m1" },
        { name: "fix", sha: "f2" },
        { name: "vision", sha: "v1" }
      ],
      remoteBranches: [
        { name: "origin/main", sha: "m1" },
        { name: "origin/fix", sha: "f2" }
      ],
      tags: [],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    });

    const mainNode = layout.nodeMap.get("m1");
    const fix1Node = layout.nodeMap.get("f1");
    const fix2Node = layout.nodeMap.get("f2");
    const visionNode = layout.nodeMap.get("v1");

    assert.equal(mainNode.lane, 0);
    assert.equal(fix1Node.lane, 1);
    assert.equal(fix2Node.lane, 1);
    assert.equal(visionNode.lane, 2);
    assert.notEqual(visionNode.lane, fix2Node.lane);
    assert.notEqual(visionNode.colourIdx, fix2Node.colourIdx);
  });

  it("forks WORKTREE onto its own lane when on a newly created branch (vision) sharing commit with fix", () => {
    const layout = layoutCanvasGraph({
      repoId: "r1",
      repoName: "demo",
      resolvedPath: "/demo",
      currentBranch: "vision",
      detachedHead: false,
      headSha: "6bd298e",
      workingTree: { staged: 0, modified: 4, untracked: 0, total: 4, stashCount: 0 },
      commits: [
        makeCommit("6bd298e", ["m1"], "fix(ci): normalize dist/app.html"),
        makeCommit("m1", [], "main root")
      ],
      localBranches: [
        { name: "main", sha: "m1" },
        { name: "fix", sha: "6bd298e" },
        { name: "vision", sha: "6bd298e" }
      ],
      remoteBranches: [
        { name: "origin/main", sha: "m1" },
        { name: "origin/fix", sha: "6bd298e" }
      ],
      tags: [],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    });

    const fixNode = layout.nodeMap.get("6bd298e");
    const wtNode = layout.nodeMap.get("__WORKTREE__");

    assert.equal(fixNode.lane, 1);
    assert.equal(wtNode.isForkedWorktree, true);
    assert.notEqual(wtNode.lane, fixNode.lane);
    assert.notEqual(wtNode.y, fixNode.y);
    assert.notEqual(wtNode.colourIdx, fixNode.colourIdx);
  });

  it("keeps WORKTREE on fix lane when fix (with remote) is checked out at same commit as dormant vision", () => {
    const layout = layoutCanvasGraph({
      repoId: "r1",
      repoName: "demo",
      resolvedPath: "/demo",
      currentBranch: "fix",
      detachedHead: false,
      headSha: "6bd298e",
      workingTree: { staged: 0, modified: 2, untracked: 0, total: 2, stashCount: 0 },
      commits: [
        makeCommit("6bd298e", ["m1"], "fix commit"),
        makeCommit("m1", [], "main root")
      ],
      localBranches: [
        { name: "main", sha: "m1" },
        { name: "fix", sha: "6bd298e" },
        { name: "vision", sha: "6bd298e" }
      ],
      remoteBranches: [
        { name: "origin/main", sha: "m1" },
        { name: "origin/fix", sha: "6bd298e" }
      ],
      tags: [],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    });

    const fixNode = layout.nodeMap.get("6bd298e");
    const wtNode = layout.nodeMap.get("__WORKTREE__");

    assert.equal(fixNode.lane, 1);
    assert.equal(wtNode.lane, fixNode.lane);
    assert.equal(wtNode.isForkedWorktree, false);
  });

  it("keeps WORKTREE on lane 0 when main is checked out sharing commit with another branch", () => {
    const layout = layoutCanvasGraph({
      repoId: "r1",
      repoName: "demo",
      resolvedPath: "/demo",
      currentBranch: "main",
      detachedHead: false,
      headSha: "m1",
      workingTree: { staged: 0, modified: 1, untracked: 0, total: 1, stashCount: 0 },
      commits: [makeCommit("m1", [], "main root")],
      localBranches: [
        { name: "main", sha: "m1" },
        { name: "other", sha: "m1" }
      ],
      remoteBranches: [],
      tags: [],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    });

    const wtNode = layout.nodeMap.get("__WORKTREE__");
    assert.equal(wtNode.lane, 0);
    assert.equal(wtNode.isForkedWorktree, false);
  });
});

describe("Graph description lane dot indicator", () => {
  it("renders a lane-colored dot inside .subject in web-component.ts", () => {
    const src = fs.readFileSync(
      path.join(rootDir, "vendor/web-git-graph/web/src/web-component.ts"),
      "utf8"
    );
    assert.match(src, /\.lane-dot\s*\{/);
    assert.match(src, /row\.style\.setProperty\("--lane-color",\s*laneColour\)/);
    assert.match(src, /<div class="subject"[^>]*><span class="lane-dot"/);
  });
});
