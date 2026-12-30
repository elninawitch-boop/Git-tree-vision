import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";

import { GitWorkbenchEngine } from "../.tmp-test/git-actions.mjs";
import { appendGitGraphLayout, layoutGitGraph } from "../.tmp-test/wgg-layout.mjs";

const TMP_BASE = process.env.GTV_TEST_TMP || os.tmpdir();

function git(cwd, args, input) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    ...(input !== undefined ? { input } : {}),
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.quotepath",
      GIT_CONFIG_VALUE_0: "false"
    }
  });
}

function createFastImportRepo() {
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_BASE, "gtv-page-"));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Alice"]);
  git(repo, ["config", "user.email", "alice@example.com"]);
  git(repo, ["config", "core.autocrlf", "false"]);

  // Build 160 commits quickly via fast-import: main + 2 feature branches (1 merged periodically, 1 unmerged) + annotated tag
  const lines = [];
  let mark = 0;
  let ts = 1700000000;
  const addCommit = (ref, msg, parentMark, mergeMark) => {
    mark += 1;
    ts += 60;
    const body = `commit ${mark}\n`;
    const msgBuf = Buffer.from(msg, "utf8");
    const bodyBuf = Buffer.from(body, "utf8");
    lines.push(`commit ${ref}`);
    lines.push(`mark :${mark}`);
    lines.push(`committer Alice <alice@example.com> ${ts} +0000`);
    lines.push(`data ${msgBuf.length}\n${msg}`);
    if (parentMark) lines.push(`from :${parentMark}`);
    if (mergeMark) lines.push(`merge :${mergeMark}`);
    lines.push(`M 100644 inline file-${mark % 7}.txt`);
    lines.push(`data ${bodyBuf.length}\n${body}`);
    return mark;
  };

  let mainMark = 0;
  let featMergeMark = 0;
  let featOpenMark = 0;
  for (let i = 1; i <= 100; i += 1) {
    mainMark = addCommit("refs/heads/main", `main commit #${i}`, mainMark);
    if (i === 20) {
      featMergeMark = addCommit("refs/heads/feat/merged", "feat/merged #1", mainMark);
    } else if (i > 20 && i < 50 && i % 5 === 0) {
      featMergeMark = addCommit("refs/heads/feat/merged", `feat/merged #${i}`, featMergeMark);
    } else if (i === 50) {
      mainMark = addCommit("refs/heads/main", "merge feat/merged into main", mainMark, featMergeMark);
    }
    if (i === 40) {
      featOpenMark = addCommit("refs/heads/feat/open", "feat/open #1", mainMark);
    } else if (i > 40 && i % 2 === 0 && featOpenMark) {
      featOpenMark = addCommit("refs/heads/feat/open", `feat/open #${i}`, featOpenMark);
    }
  }

  // Ensure total commit count is around 140+
  while (mark < 160) {
    mainMark = addCommit("refs/heads/main", `main tail #${mark}`, mainMark);
  }

  git(repo, ["fast-import", "--quiet"], lines.join("\n") + "\n");
  git(repo, ["checkout", "-f", "main"]);
  git(repo, ["tag", "-a", "v1.0.0", "-m", "Release v1.0.0", "main~10"]);

  const engine = new GitWorkbenchEngine(dataDir);
  return {
    root,
    repo,
    dataDir,
    engine,
    cleanup() {
      engine.dispose();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

describe("Task 3.2 topological cursor pagination & incremental layout", () => {
  it("paginates 7+ pages deterministically with v2 frontier cursors matching git rev-list --date-order --all", async () => {
    const env = createFastImportRepo();
    try {
      const insp = await env.engine.inspectLocalPath(env.repo);
      const expectedOids = git(env.repo, ["rev-list", "--date-order", "--all"])
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      const expectedTagTarget = git(env.repo, ["rev-parse", "v1.0.0^{}"]).trim();

      const allCommits = [];
      const seenOids = new Set();
      let cursor = undefined;
      let pages = 0;

      for (;;) {
        const res = await env.engine.localGraphOp({
          op: "history",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          query: {
            limit: 25,
            includeWorkingTree: false,
            ...(cursor ? { cursor } : {})
          }
        });
        const page = res.data;
        pages += 1;

        for (const c of page.commits) {
          assert.equal(seenOids.has(c.oid), false, `duplicate OID ${c.oid} on page ${pages}`);
          seenOids.add(c.oid);
          allCommits.push(c.oid);
        }

        // Branch & peeled annotated tag refs remain intact on every page
        assert.ok(page.refs.some((r) => r.name === "refs/heads/main"));
        assert.ok(page.refs.some((r) => r.name === "refs/heads/feat/open"));
        const tagRef = page.refs.find((r) => r.name === "refs/tags/v1.0.0");
        assert.ok(tagRef);
        assert.equal(tagRef.target, expectedTagTarget);

        if (!page.hasMore) break;
        assert.ok(page.cursor);
        const decoded = JSON.parse(Buffer.from(page.cursor, "base64url").toString("utf8"));
        assert.equal(decoded.v, 2);
        assert.equal(decoded.r, insp.repoId);
        assert.ok(Array.isArray(decoded.f) && decoded.f.length > 0 && decoded.f.length <= 64);
        assert.equal("offset" in decoded, false);
        assert.equal("skip" in decoded, false);
        assert.equal("timestamp" in decoded, false);
        cursor = page.cursor;
        assert.ok(pages < 20, "pagination loop safety guard triggered");
      }

      assert.ok(pages >= 7, `expected >= 7 pages, got ${pages}`);
      assert.deepEqual(allCommits, expectedOids);
    } finally {
      env.cleanup();
    }
  });

  it("stays stateless across concurrent new commits and fresh engine restart", async () => {
    const env = createFastImportRepo();
    try {
      const insp = await env.engine.inspectLocalPath(env.repo);
      const expectedBefore = git(env.repo, ["rev-list", "--date-order", "--all"])
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);

      const page1Res = await env.engine.localGraphOp({
        op: "history",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        query: { limit: 25, includeWorkingTree: false }
      });
      const page1 = page1Res.data;
      assert.equal(page1.commits.length, 25);
      assert.equal(page1.hasMore, true);
      assert.ok(page1.cursor);

      // Push 2 brand-new commits on main AND restart with a fresh engine instance (no in-memory snapshots)
      for (const n of [1, 2]) {
        fs.writeFileSync(path.join(env.repo, `new-${n}.txt`), `new-${n}\n`, "utf8");
        git(env.repo, ["add", `new-${n}.txt`]);
        git(env.repo, ["commit", "-m", `concurrent commit ${n}`]);
      }

      const freshEngine = new GitWorkbenchEngine(env.dataDir);
      try {
        const page2Res = await freshEngine.localGraphOp({
          op: "history",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          query: { limit: 25, includeWorkingTree: false, cursor: page1.cursor }
        });
        const page2 = page2Res.data;
        assert.equal(page2.commits.length, 25);
        assert.deepEqual(
          page2.commits.map((c) => c.oid),
          expectedBefore.slice(25, 50)
        );
      } finally {
        freshEngine.dispose();
      }
    } finally {
      env.cleanup();
    }
  });

  it("rejects tampered, flag-like, wrong-repo, and legacy v1 cursors", async () => {
    const env = createFastImportRepo();
    try {
      const insp = await env.engine.inspectLocalPath(env.repo);
      const makeBad = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");

      const badCursors = [
        "!!!not-base64!!!",
        makeBad({ v: 1, snapshotId: "abc", offset: 25 }),
        makeBad({ v: 2, r: insp.repoId, a: "", f: ["--all"] }),
        makeBad({ v: 2, r: "other_repo_id", a: "", f: ["a".repeat(40)] })
      ];

      for (const bad of badCursors) {
        await assert.rejects(() =>
          env.engine.localGraphOp({
            op: "history",
            repositoryId: insp.repoId,
            repoPath: env.repo,
            query: { limit: 25, cursor: bad }
          })
        );
      }
    } finally {
      env.cleanup();
    }
  });

  it("matches full layoutGitGraph bit-for-bit across 2,400 commits with fast incremental appends", () => {
    const TOTAL = 2400;
    const PAGE_SIZE = 200;
    const commits = [];
    const sha = (n) => n.toString(16).padStart(40, "0");

    // Generate child-before-parent DAG with branches & merges landing directly on 200-row page boundaries
    for (let i = 0; i < TOTAL; i += 1) {
      const isLast = i === TOTAL - 1;
      const parents = [];
      if (!isLast) {
        parents.push(sha(i + 1));
        if (i > 0 && (i % 200 === 199 || i % 37 === 0) && i + 3 < TOTAL) {
          parents.push(sha(i + 3));
        }
      }
      commits.push({
        oid: sha(i),
        parents,
        message: `commit ${i}`,
        kind: "commit",
        author: { name: "Bench" }
      });
    }

    const full = layoutGitGraph(commits);

    let inc = layoutGitGraph(commits.slice(0, PAGE_SIZE));
    const appendDurations = [];
    for (let offset = PAGE_SIZE; offset < TOTAL; offset += PAGE_SIZE) {
      const slice = commits.slice(offset, offset + PAGE_SIZE);
      const t0 = performance.now();
      inc = appendGitGraphLayout(inc, slice);
      const dt = performance.now() - t0;
      if (offset >= 2000) appendDurations.push(dt);
    }

    assert.equal(inc.laneCount, full.laneCount);
    assert.deepEqual(inc.nodes, full.nodes);
    assert.deepEqual(inc.segments, full.segments);

    const maxTailMs = Math.max(...appendDurations);
    console.log(
      `Incremental layout benchmark (2000+ rows): [${appendDurations.map((v) => v.toFixed(2)).join("ms, ")}ms] (max ${maxTailMs.toFixed(2)}ms)`
    );
    assert.ok(maxTailMs < 50, `expected tail page append < 50ms, got ${maxTailMs.toFixed(2)}ms`);
  });
});
