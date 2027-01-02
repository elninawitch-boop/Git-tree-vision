import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { renderBranchPillHtml, escapeHtml } from "../.tmp-test/render-helpers.mjs";
import { layoutCanvasGraph } from "../.tmp-test/canvas-layout.mjs";
import {
  BRANCH_COMPACT_PILL_LIMIT,
  buildBranchPickerGroups,
  flattenBranchGroups,
  shouldUseCompactBranchBar,
  updateRecentBranches
} from "../.tmp-test/branch-picker.mjs";
import {
  extractStandaloneTokenFromHash,
  resolveSafeHttpRpcEndpoint
} from "../.tmp-test/transport-helpers.mjs";
import {
  WGG_REF_MODIFIER_CLASSES,
  WGG_REQUIRED_SHADOW_SELECTORS,
  WGG_TACTILE_INTERACTIVE_SELECTOR,
  WGG_THEME_VARIABLES,
  animateSpringPress,
  animateSpringRelease,
  instrumentWebGitGraphShadow,
  setHapticEnabled,
  triggerStageRecoil
} from "../.tmp-test/tactile.mjs";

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
    "src/core/data-dir.ts",
    "src/core/state-io.ts",
    "src/core/actions/action-context.ts",
    "src/core/actions/branch-actions.ts",
    "src/core/actions/merge-rebase-actions.ts",
    "src/core/actions/commit-hunk-actions.ts",
    "src/core/actions/worktree-actions.ts",
    "src/core/actions/sync-stash-actions.ts",
    "src/core/actions/index.ts",
    "src/core/types.ts",
    "src/core/token-store.ts",
    "src/core/github-client.ts",
    "src/core/repo-inspect.ts",
    "src/core/canvas-data.ts",
    "src/core/repo-watcher.ts",
    "src/core/repo-lock.ts",
    "src/core/worktree-diff.ts",
    "src/core/worktree-ops.ts",
    "src/core/commit-search.ts",
    "src/core/ai-diff.ts",
    "src/core/ai-diff-parser.ts",
    "src/ui/app.ts",
    "src/ui/remote-view.ts",
    "src/ui/repo-sync.ts",
    "src/ui/graph-context-menu.ts",
    "src/ui/graph-providers.ts",
    "src/ui/branch-picker-ui.ts",
    "src/ui/modals.ts",
    "src/ui/commit-modal.ts",
    "src/ui/ai-draft-panel.ts",
    "src/ui/worktree-diff-ui.ts",
    "src/ui/worktree-modal.ts",
    "src/ui/commit-search-modal.ts",
    "src/ui/canvas.ts",
    "src/ui/canvas-viewport.ts",
    "src/ui/canvas-overview.ts",
    "src/ui/canvas-preview.ts",
    "src/ui/canvas-render.ts",
    "src/ui/canvas-layout.ts",
    "src/ui/render-helpers.ts",
    "src/ui/transport-helpers.ts",
    "src/ui/branch-picker.ts",
    "src/ui/tactile.ts"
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

  it("keeps continuation branch (fix) chain together on lane 1 when a stale child label (vision) points mid-chain", () => {
    const layout = layoutCanvasGraph({
      repoId: "r1",
      repoName: "demo",
      resolvedPath: "/demo",
      currentBranch: "fix",
      detachedHead: false,
      headSha: "f3",
      commits: [
        makeCommit("f3", ["f2"], "fix 3"),
        makeCommit("f2", ["f1"], "fix 2"),
        makeCommit("f1", ["m1"], "fix 1"),
        makeCommit("m1", [], "main root")
      ],
      localBranches: [
        { name: "main", sha: "m1" },
        { name: "fix", sha: "f3" },
        { name: "vision", sha: "f2" }
      ],
      remoteBranches: [],
      tags: [],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    });

    assert.equal(layout.nodeMap.get("m1").lane, 0);
    assert.equal(layout.nodeMap.get("f1").lane, 1);
    assert.equal(layout.nodeMap.get("f2").lane, 1);
    assert.equal(layout.nodeMap.get("f3").lane, 1);
    assert.equal(layout.nodeMap.get("f1").colourIdx, 1);
    assert.equal(layout.nodeMap.get("f3").colourIdx, 1);
  });

  it("prioritizes the checked-out branch over a dormant unpushed sibling sharing the same fork base", () => {
    const baseData = {
      repoId: "r1",
      repoName: "demo",
      resolvedPath: "/demo",
      detachedHead: false,
      commits: [
        makeCommit("v1", ["f2"], "vision 1"),
        makeCommit("f3", ["f2"], "fix 3"),
        makeCommit("f2", ["m1"], "base"),
        makeCommit("m1", [], "main root")
      ],
      localBranches: [
        { name: "main", sha: "m1" },
        { name: "fix", sha: "f3" },
        { name: "vision", sha: "v1" }
      ],
      remoteBranches: [],
      tags: [],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    };

    const onFix = layoutCanvasGraph({ ...baseData, currentBranch: "fix", headSha: "f3" });
    assert.equal(onFix.nodeMap.get("f3").lane, 1);
    assert.equal(onFix.nodeMap.get("f2").lane, 1);
    assert.equal(onFix.nodeMap.get("v1").lane, 2);

    const onVision = layoutCanvasGraph({ ...baseData, currentBranch: "vision", headSha: "v1" });
    assert.equal(onVision.nodeMap.get("v1").lane, 1);
    assert.equal(onVision.nodeMap.get("f2").lane, 1);
    assert.equal(onVision.nodeMap.get("f3").lane, 2);
  });

  it("matches remote branches by branch name rather than path suffix", () => {
    const baseData = {
      repoId: "r1",
      repoName: "demo",
      resolvedPath: "/demo",
      detachedHead: false,
      headSha: "h",
      workingTree: { staged: 0, modified: 1, untracked: 0, total: 1, stashCount: 0 },
      commits: [makeCommit("h", ["m1"], "shared tip"), makeCommit("m1", [], "main root")],
      tags: [],
      inProgress: { kind: null, conflictedFiles: [] },
      undoTop: null
    };

    // Local "fix" only has "origin/team/fix" remotely — it must NOT be treated as remote-tracked.
    const unpushedFix = layoutCanvasGraph({
      ...baseData,
      currentBranch: "fix",
      localBranches: [
        { name: "main", sha: "m1" },
        { name: "fix", sha: "h" },
        { name: "other", sha: "h" }
      ],
      remoteBranches: [{ name: "origin/team/fix", sha: "h" }]
    });
    assert.equal(unpushedFix.nodeMap.get("__WORKTREE__").isForkedWorktree, true);

    // Local "team/fix" DOES match "origin/team/fix" and keeps WORKTREE on its lane.
    const nestedFix = layoutCanvasGraph({
      ...baseData,
      currentBranch: "team/fix",
      localBranches: [
        { name: "main", sha: "m1" },
        { name: "team/fix", sha: "h" },
        { name: "other", sha: "h" }
      ],
      remoteBranches: [{ name: "origin/team/fix", sha: "h" }]
    });
    assert.equal(nestedFix.nodeMap.get("__WORKTREE__").isForkedWorktree, false);
    assert.equal(nestedFix.nodeMap.get("__WORKTREE__").lane, nestedFix.nodeMap.get("h").lane);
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

  it("uses lane colour palette and keeps a fixed 8px dot footprint on HEAD rows", () => {
    const src = fs.readFileSync(
      path.join(rootDir, "vendor/web-git-graph/web/src/web-component.ts"),
      "utf8"
    );
    assert.match(src, /PALETTE\[node\.colour % PALETTE\.length\]/);
    const dotBlock = src.match(/\.lane-dot\s*\{([^}]*)\}/);
    const headDotBlock = src.match(/\.row\.is-head \.lane-dot\s*\{([^}]*)\}/);
    assert.ok(dotBlock && headDotBlock);
    assert.match(dotBlock[1], /width:\s*8px/);
    assert.match(dotBlock[1], /height:\s*8px/);
    assert.match(headDotBlock[1], /width:\s*8px/);
    assert.match(headDotBlock[1], /height:\s*8px/);
  });
});

describe("Task 2.1 standalone HTTP transport helpers", () => {
  it("extracts standalone token from URL hash fragment", () => {
    assert.equal(extractStandaloneTokenFromHash("#token=abc123"), "abc123");
    assert.equal(extractStandaloneTokenFromHash("#foo=1&token=xyz789"), "xyz789");
    assert.equal(extractStandaloneTokenFromHash(""), undefined);
    assert.equal(extractStandaloneTokenFromHash("#token=   "), undefined);
  });

  it("allows only same-origin relative RPC endpoints on http/https", () => {
    assert.equal(resolveSafeHttpRpcEndpoint("/api/rpc", "http:"), "/api/rpc");
    assert.equal(resolveSafeHttpRpcEndpoint("/custom/rpc", "https:"), "/custom/rpc");
    assert.equal(resolveSafeHttpRpcEndpoint("https://evil.com/rpc", "http:"), "/api/rpc");
    assert.equal(resolveSafeHttpRpcEndpoint("//evil.com/rpc", "http:"), "/api/rpc");
    assert.equal(resolveSafeHttpRpcEndpoint("/api\\evil", "http:"), "/api/rpc");
    assert.equal(resolveSafeHttpRpcEndpoint("/custom/rpc", "file:"), "/api/rpc");
    assert.equal(resolveSafeHttpRpcEndpoint(undefined, "http:"), "/api/rpc");
  });
});

describe("Compact searchable branch picker", () => {
  const local = (name, extra = {}) => ({ kind: "local", name, isCurrent: false, ...extra });
  const remote = (name) => ({ kind: "remote", name, isCurrent: false });

  it("switches to compact dropdown bar only above BRANCH_COMPACT_PILL_LIMIT local branches", () => {
    assert.equal(BRANCH_COMPACT_PILL_LIMIT, 6);
    assert.equal(shouldUseCompactBranchBar(1), false);
    assert.equal(shouldUseCompactBranchBar(6), false);
    assert.equal(shouldUseCompactBranchBar(7), true);
    assert.equal(shouldUseCompactBranchBar(50), true);
  });

  it("partitions current / recent / remaining local / remote without duplicates when query is empty", () => {
    const groups = buildBranchPickerGroups(
      [
        local("main", { isCurrent: true }),
        local("fix"),
        local("vision"),
        local("ui(add)"),
        remote("origin/main"),
        remote("origin/fix")
      ],
      ["fix", "fix", "vision"],
      ""
    );
    assert.deepEqual(groups.map((g) => g.key), ["current", "recent", "local", "remote"]);
    assert.deepEqual(groups[1].items.map((i) => i.name), ["fix", "vision"]);
    assert.deepEqual(groups[2].items.map((i) => i.name), ["ui(add)"]);
    const flat = flattenBranchGroups(groups);
    assert.equal(flat.length, 6);
    assert.equal(new Set(flat.map((i) => `${i.kind}:${i.name}`)).size, 6);
  });

  it("ranks exact > prefix > substring matches and filters out non-matches", () => {
    const groups = buildBranchPickerGroups(
      [
        local("feature/search"),
        local("feat"),
        local("feature/user"),
        local("my-feat"),
        remote("origin/feat"),
        local("other")
      ],
      [],
      "FEAT"
    );
    assert.deepEqual(groups.map((g) => g.key), ["local", "remote"]);
    assert.deepEqual(groups[0].items.map((i) => i.name), ["feat", "feature/search", "feature/user", "my-feat"]);
    assert.deepEqual(groups[1].items.map((i) => i.name), ["origin/feat"]);
    assert.equal(flattenBranchGroups(groups).length, 5);
    assert.deepEqual(buildBranchPickerGroups([local("main")], [], "nonexistent").length, 0);
  });

  it("keeps recent branch history deduplicated, bounded, and free of the next branch", () => {
    let recent = updateRecentBranches([], "main", "fix");
    assert.deepEqual(recent, ["main"]);
    recent = updateRecentBranches(recent, "fix", "vision");
    assert.deepEqual(recent, ["fix", "main"]);
    // Switching back to main: current branch excluded, previously left branch promoted
    recent = updateRecentBranches(recent, "vision", "main");
    assert.deepEqual(recent, ["vision", "fix"]);
    // Same-branch re-render must not churn recent list
    assert.deepEqual(updateRecentBranches(recent, "main", "main"), ["vision", "fix"]);
    // Bounded to BRANCH_PICKER_RECENT_MAX (5)
    for (const b of ["a", "b", "c", "d", "e", "f", "g"]) recent = updateRecentBranches(recent, b, "now");
    assert.equal(recent.length, 5);
    assert.equal(recent.includes("now"), false);
  });

  it("reuses spring-btn physics and project easing curve with escaped labels and hidden guard", () => {
    const styles = fs.readFileSync(path.join(rootDir, "src/ui/styles.css"), "utf8");
    const pickerUiSrc = fs.readFileSync(path.join(rootDir, "src/ui/branch-picker-ui.ts"), "utf8");
    const htmlSrc = fs.readFileSync(path.join(rootDir, "app.html"), "utf8");

    assert.match(htmlSrc, /id="branch-picker-popover"[^>]*hidden/);
    assert.match(styles, /\.wb-branch-picker\[hidden\]\s*\{\s*display:\s*none/);
    assert.match(styles, /@keyframes wb-branch-picker-pop/);
    assert.match(styles, /animation:\s*wb-branch-picker-pop 200ms cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/);
    assert.match(styles, /\.wb-branch-picker-trigger\[aria-expanded="true"\]\s+\.wb-branch-caret/);
    assert.match(pickerUiSrc, /class="wb-bp-item spring-btn \$\{active \? "is-active" : ""\}"/);
    assert.match(pickerUiSrc, /escapeHtml\(item\.name\)/);
    assert.match(pickerUiSrc, /runLocalGitAction\("checkout", \{ target: item\.name, createTracking: true \}\)/);
    assert.match(pickerUiSrc, /runLocalGitAction\("checkout", \{ target: item\.name \}\)/);
  });
});

describe("Task 2.5 tactile.ts selector contract & null-safe fallbacks", () => {
  it("matches every required Shadow DOM selector, modifier class, and theme variable in vendored web-component.ts and UPSTREAM.md", () => {
    const componentSrc = fs.readFileSync(
      path.join(rootDir, "vendor/web-git-graph/web/src/web-component.ts"),
      "utf8"
    );
    const upstreamDoc = fs.readFileSync(
      path.join(rootDir, "vendor/web-git-graph/UPSTREAM.md"),
      "utf8"
    );

    const uniqueClasses = new Set();
    for (const sel of WGG_REQUIRED_SHADOW_SELECTORS) {
      assert.equal(
        upstreamDoc.includes(`\`${sel}\``),
        true,
        `UPSTREAM.md is missing documented selector ${sel}`
      );
      for (const m of sel.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        uniqueClasses.add(m[1]);
      }
    }
    for (const mod of WGG_REF_MODIFIER_CLASSES) {
      assert.equal(
        upstreamDoc.includes(`\`.${mod}\``),
        true,
        `UPSTREAM.md is missing documented modifier .${mod}`
      );
      uniqueClasses.add(mod);
    }

    for (const cls of uniqueClasses) {
      const re = new RegExp(`\\.${cls}(?![a-zA-Z0-9_-])`);
      assert.equal(
        re.test(componentSrc),
        true,
        `vendored web-component.ts is missing class selector .${cls}`
      );
    }

    for (const cssVar of WGG_THEME_VARIABLES) {
      assert.equal(
        componentSrc.includes(cssVar),
        true,
        `vendored web-component.ts is missing theme variable ${cssVar}`
      );
      assert.equal(
        upstreamDoc.includes(`\`${cssVar}\``),
        true,
        `UPSTREAM.md is missing theme variable ${cssVar}`
      );
    }

    assert.equal(WGG_TACTILE_INTERACTIVE_SELECTOR, ".ref, .ref-select, .icon-button, .menu-item, .action");
    assert.match(componentSrc, /container(?:-name)?\s*:\s*wgg\b/);
    assert.match(componentSrc, /:host\(\[theme="light"\]\)/);
  });

  it("handles null elements, missing animate(), non-Element event targets, and repeated instrumentation safely", () => {
    setHapticEnabled(false);
    try {
      assert.doesNotThrow(() => instrumentWebGitGraphShadow(null));
      assert.doesNotThrow(() => instrumentWebGitGraphShadow(undefined));
      assert.doesNotThrow(() => instrumentWebGitGraphShadow({ shadowRoot: null }));
      assert.doesNotThrow(() => triggerStageRecoil(null));
      assert.doesNotThrow(() => triggerStageRecoil(undefined));
      assert.doesNotThrow(() => animateSpringPress(null));
      assert.doesNotThrow(() => animateSpringRelease(null, true));

      // Missing el.animate(): falls back cleanly to toggling is-pressed class.
      const classes = new Set();
      const fakeEl = {
        hasAttribute: () => false,
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c)
        }
      };
      assert.doesNotThrow(() => animateSpringPress(fakeEl, false));
      assert.equal(classes.has("is-pressed"), true);
      assert.doesNotThrow(() => animateSpringRelease(fakeEl, false, false));
      assert.equal(classes.has("is-pressed"), false);

      // Mock shadowRoot: injects style once and survives non-Element targets.
      const listeners = new Map();
      const children = [];
      let styleNode = null;
      const mockShadow = {
        children,
        querySelector: (sel) => (sel === "#ag-tactile-shadow-style" ? styleNode : null),
        appendChild: (node) => {
          if (node.id === "ag-tactile-shadow-style") styleNode = node;
          children.push(node);
        },
        addEventListener: (type, fn) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        }
      };

      const prevDocument = globalThis.document;
      globalThis.document = {
        createElement: (tag) => ({ tagName: tag.toUpperCase(), id: "", textContent: "" })
      };
      try {
        instrumentWebGitGraphShadow({ shadowRoot: mockShadow }, () => {
          throw new Error("should not be called for non-Element target");
        });
        // Second call must be a no-op (single injected style).
        instrumentWebGitGraphShadow({ shadowRoot: mockShadow }, () => {});
        assert.equal(children.length, 1);

        // Dispatch events with non-Element targets (no closest()).
        for (const fn of listeners.get("pointerdown") ?? []) {
          assert.doesNotThrow(() => fn({ button: 0, target: {} }));
        }
        for (const fn of listeners.get("click") ?? []) {
          assert.doesNotThrow(() => fn({ target: null, stopPropagation: () => {} }));
        }
      } finally {
        globalThis.document = prevDocument;
      }
    } finally {
      setHapticEnabled(true);
    }
  });
});

describe("Task 2.2 commit-modal split & size budget", () => {
  it("keeps modals.ts < 500 lines, app.ts < 1000 lines, and git-actions.ts < 1000 lines", () => {
    const countLines = (rel) =>
      fs.readFileSync(path.join(rootDir, rel), "utf8").split(/\r?\n/).length;
    assert.ok(countLines("src/ui/modals.ts") < 500, `modals.ts too large: ${countLines("src/ui/modals.ts")}`);
    assert.ok(countLines("src/ui/app.ts") < 1000, `app.ts too large: ${countLines("src/ui/app.ts")}`);
    assert.ok(
      countLines("src/core/git-actions.ts") < 1000,
      `git-actions.ts too large: ${countLines("src/core/git-actions.ts")}`
    );
  });

  it("wires commit-modal controller guards and HTML escaping", () => {
    const src = fs.readFileSync(path.join(rootDir, "src/ui/commit-modal.ts"), "utf8");
    assert.match(src, /export function createCommitModalController/);
    assert.match(src, /let commitBusy = false/);
    assert.match(src, /let hunkActionBusy = false/);
    assert.match(src, /e\.key !== "Escape"/);
    assert.match(src, /escapeHtml\(/);
  });
});
