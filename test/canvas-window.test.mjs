import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { GitWorkbenchEngine } from "../.tmp-test/git-actions.mjs";
import { layoutCanvasGraph, mergeCanvasWindowData } from "../.tmp-test/canvas-layout.mjs";

const TMP_BASE = process.env.GTV_TEST_TMP || os.tmpdir();

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.quotepath",
      GIT_CONFIG_VALUE_0: "false"
    }
  });
}

function createTempRepo({ withCommits = false } = {}) {
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_BASE, "gtv-win-"));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Alice"]);
  git(repo, ["config", "user.email", "alice@example.com"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  const engine = new GitWorkbenchEngine(dataDir);
  if (withCommits) {
    // 60 linear commits on main, recording SHAs at every index (0..59)
    const shas = [];
    for (let i = 0; i < 60; i++) {
      fs.writeFileSync(path.join(repo, "main.txt"), `commit-${i}\n`, "utf8");
      git(repo, ["add", "main.txt"]);
      git(repo, ["commit", "-m", `main commit #${i + 1}`]);
      shas.push(git(repo, ["rev-parse", "HEAD"]).trim());
    }
    // 5 tags across history
    for (let t = 0; t < 5; t++) {
      git(repo, ["tag", `v0.${t + 1}`, shas[t * 10]]);
    }
    // 35 local branches: 20 older merged bookmarks (0..19) + 15 diverged unmerged branches
    for (let i = 0; i < 20; i++) {
      git(repo, ["branch", `old-merged-${String(i).padStart(2, "0")}`, shas[i]]);
    }
    for (let i = 0; i < 15; i++) {
      const baseIdx = i < 5 ? 5 + i : 48 + (i % 10);
      const brName = `side-${String(i).padStart(2, "0")}`;
      git(repo, ["checkout", "-b", brName, shas[baseIdx]]);
      fs.writeFileSync(path.join(repo, `${brName}.txt`), `${brName}\n`, "utf8");
      git(repo, ["add", `${brName}.txt`]);
      git(repo, ["commit", "-m", `${brName} unique commit`]);
    }
    git(repo, ["checkout", "main"]);
    return {
      root,
      repo,
      dataDir,
      engine,
      shas,
      cleanup() {
        engine.dispose();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    };
  }
  return {
    root,
    repo,
    dataDir,
    engine,
    shas: [],
    cleanup() {
      engine.dispose();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

function assertValidLayout(layout, label) {
  const occupied = new Set();
  for (const node of layout.nodes) {
    const key = `${node.col}:${node.lane}`;
    assert.equal(occupied.has(key), false, `${label}: duplicate (col, lane) at ${key}`);
    occupied.add(key);
  }
  for (const edge of layout.edges) {
    assert.ok(
      edge.from.col < edge.to.col,
      `${label}: parent col (${edge.from.col}) must be < child col (${edge.to.col}) for ${edge.from.commit.oid.slice(0, 7)} -> ${edge.to.commit.oid.slice(0, 7)}`
    );
  }
}

describe("Task 3.1 smart canvas windowing & boundary anchors", () => {
  it("returns a continuous 40-commit first-parent spine, boundary flags, and full ref inWindow annotations on a 35-branch repo", async () => {
    const env = createTempRepo({ withCommits: true });
    try {
      const insp = await env.engine.inspectLocalPath(env.repo);
      const res = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo
      });
      const data = res.data;

      // Continuous 40-commit first-parent spine starting at HEAD
      const byOid = new Map(data.commits.map((c) => [c.oid, c]));
      let cur = data.headSha;
      for (let step = 0; step < 39; step++) {
        const node = byOid.get(cur);
        assert.ok(node, `spine commit at step ${step} missing from window`);
        const parentOid = node.parents[0];
        assert.ok(parentOid, `spine commit at step ${step} missing parent`);
        assert.ok(byOid.has(parentOid), `spine broken at step ${step} (${parentOid.slice(0, 7)} missing)`);
        cur = parentOid;
      }
      const oldestSpine = byOid.get(cur);
      assert.ok(oldestSpine);
      assert.equal(oldestSpine.hasHiddenAncestors, true);
      assert.equal(oldestSpine.oldestBoundary, true);
      assert.equal(oldestSpine.missingParents.length, 1);

      // Full local branch list (main + 20 old merged + 15 side = 36 local branches)
      assert.equal(data.localBranches.length, 36);
      assert.ok(data.localBranches.every((b) => typeof b.inWindow === "boolean"));
      const outOfWindowLocals = data.localBranches.filter((b) => !b.inWindow);
      assert.ok(outOfWindowLocals.length > 0, "expected some older/unselected branches to be out of window");
      assert.equal(data.windowMeta.mode, "window");
      assert.equal(data.windowMeta.isAnchored, false);
      assert.equal(data.windowMeta.totalLocalBranches, 36);
      assert.equal(data.windowMeta.outOfWindowLocalCount, outOfWindowLocals.length);
      assert.equal(data.windowMeta.loadedCount, data.commits.length);

      // Layout invariants hold
      const layout = layoutCanvasGraph(data);
      assertValidLayout(layout, "initial smart window");

      // Expand from oldest spine boundary & merge without duplicates
      const expandedRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        window: {
          mode: "window",
          anchorOid: oldestSpine.missingParents[0],
          mainCount: 30,
          branchTips: 0
        }
      });
      const merged = mergeCanvasWindowData(data, expandedRes.data);
      assert.equal(new Set(merged.commits.map((c) => c.oid)).size, merged.commits.length);
      assert.ok(merged.commits.length > data.commits.length);
      assert.ok(merged.commits.some((c) => c.oid === env.shas[0]), "expanded window should include commit #1");

      const prevOldestAfter = merged.commits.find((c) => c.oid === oldestSpine.oid);
      assert.equal(prevOldestAfter.hasHiddenAncestors, false);

      const mergedLayout = layoutCanvasGraph(merged);
      assertValidLayout(mergedLayout, "merged expanded window");

      // Re-anchor at an out-of-window branch and confirm it lands on lane 0
      const targetOut = outOfWindowLocals[0];
      const reanchorRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        window: {
          mode: "window",
          anchorOid: targetOut.sha,
          mainCount: 40,
          branchTips: 4
        }
      });
      const reanchored = reanchorRes.data;
      assert.equal(reanchored.windowMeta.isAnchored, true);
      assert.equal(reanchored.windowMeta.anchorOid, targetOut.sha);
      assert.ok(reanchored.commits.some((c) => c.oid === targetOut.sha));
      assert.equal(reanchored.localBranches.find((b) => b.name === targetOut.name)?.inWindow, true);

      const reanchorLayout = layoutCanvasGraph(reanchored);
      assertValidLayout(reanchorLayout, "re-anchored window");
      assert.equal(reanchorLayout.nodeMap.get(targetOut.sha)?.lane, 0);
    } finally {
      env.cleanup();
    }
  });

  it("rejects invalid or nonexistent anchorOid and handles empty repo cleanly", async () => {
    const env = createTempRepo({ withCommits: false });
    try {
      const insp = await env.engine.inspectLocalPath(env.repo);
      const emptyRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo
      });
      assert.deepEqual(emptyRes.data.commits, []);
      assert.equal(emptyRes.data.windowMeta.mode, "window");
      assert.equal(emptyRes.data.windowMeta.loadedCount, 0);

      await assert.rejects(() =>
        env.engine.localGraphOp({
          op: "canvas_data",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          window: { mode: "window", anchorOid: "--exec=evil" }
        })
      );
      await assert.rejects(() =>
        env.engine.localGraphOp({
          op: "canvas_data",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          window: { mode: "window", anchorOid: "not-hex" }
        })
      );
      await assert.rejects(() =>
        env.engine.localGraphOp({
          op: "canvas_data",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          window: { mode: "window", anchorOid: "a".repeat(40) }
        })
      );
    } finally {
      env.cleanup();
    }
  });

  it("recovers short merged side-branch arcs so merged feature branches stay on separate lanes", async () => {
    const env = createTempRepo({ withCommits: false });
    try {
      fs.writeFileSync(path.join(env.repo, "base.txt"), "init\n", "utf8");
      git(env.repo, ["add", "base.txt"]);
      git(env.repo, ["commit", "-m", "initial commit"]);

      git(env.repo, ["checkout", "-b", "feat/merged-arc"]);
      for (let i = 1; i <= 3; i++) {
        fs.writeFileSync(path.join(env.repo, `arc-${i}.txt`), `${i}\n`, "utf8");
        git(env.repo, ["add", `arc-${i}.txt`]);
        git(env.repo, ["commit", "-m", `merged arc #${i}`]);
      }
      const arcTipSha = git(env.repo, ["rev-parse", "HEAD"]).trim();

      git(env.repo, ["checkout", "main"]);
      fs.writeFileSync(path.join(env.repo, "main-side.txt"), "main\n", "utf8");
      git(env.repo, ["add", "main-side.txt"]);
      git(env.repo, ["commit", "-m", "main diverge commit"]);
      git(env.repo, ["merge", "--no-ff", "feat/merged-arc", "-m", "Merge branch 'feat/merged-arc'"]);

      const insp = await env.engine.inspectLocalPath(env.repo);
      const res = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo
      });
      const data = res.data;
      const mergedBranch = data.localBranches.find((b) => b.name === "feat/merged-arc");
      assert.ok(mergedBranch, "expected feat/merged-arc in localBranches");
      assert.equal(mergedBranch.inWindow, true, "expected merged feature branch tip to be inWindow");
      assert.ok(data.commits.some((c) => c.oid === arcTipSha), "expected merged arc tip commit");

      const layout = layoutCanvasGraph(data);
      assertValidLayout(layout, "merged side-branch arc");
      assert.ok(
        (layout.nodeMap.get(arcTipSha)?.lane ?? 0) > 0,
        `expected merged branch tip on lane > 0, got lane=${layout.nodeMap.get(arcTipSha)?.lane}`
      );
    } finally {
      env.cleanup();
    }
  });
});
