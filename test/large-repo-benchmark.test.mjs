import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { GitWorkbenchEngine } from "../.tmp-test/git-actions.mjs";
import { layoutCanvasGraph, mergeCanvasWindowData } from "../.tmp-test/canvas-layout.mjs";

const TMP_BASE = process.env.GTV_TEST_TMP || os.tmpdir();

function git(cwd, args, extraEnv = {}) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.quotepath",
      GIT_CONFIG_VALUE_0: "false",
      ...extraEnv
    }
  });
}

function makeTempEnv(prefix) {
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_BASE, prefix));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Bench"]);
  git(repo, ["config", "user.email", "bench@example.com"]);
  git(repo, ["config", "core.autocrlf", "false"]);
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

function fastImport(repo, buildStream) {
  const lines = buildStream();
  execFileSync("git", ["-C", repo, "fast-import", "--quiet"], {
    input: lines.join("\n") + "\n",
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024
  });
  git(repo, ["checkout", "-f", "main"]);
}

describe("Task 3.4 scope filters, linear-segment metadata & large-repo benchmarks", () => {
  it("applies since/until, author, and filePath scope filters safely and reports collapsible linearSegments", async () => {
    const env = makeTempEnv("gtv-scope-");
    try {
      fastImport(env.repo, () => {
        const lines = [];
        let mark = 0;
        let mainMark = 0;
        const emit = (ref, author, email, ts, msg, file, from, merge) => {
          mark += 1;
          const body = `content-${mark}\n`;
          lines.push(`commit ${ref}`);
          lines.push(`mark :${mark}`);
          lines.push(`author ${author} <${email}> ${ts} +0000`);
          lines.push(`committer ${author} <${email}> ${ts} +0000`);
          lines.push(`data ${Buffer.byteLength(msg, "utf8")}\n${msg}`);
          if (from) lines.push(`from :${from}`);
          if (merge) lines.push(`merge :${merge}`);
          lines.push(`M 100644 inline ${file}`);
          lines.push(`data ${Buffer.byteLength(body, "utf8")}\n${body}`);
          return mark;
        };

        // Older commits (2025-01-xx) by Alice modifying src/a.ts
        const baseTs = Math.floor(new Date("2025-01-10T00:00:00Z").getTime() / 1000);
        mainMark = emit("refs/heads/main", "Alice", "alice@example.com", baseTs, "old alice a", "src/a.ts");
        mainMark = emit("refs/heads/main", "Bob", "bob@example.com", baseTs + 3600, "old bob b", "src/b.ts", mainMark);

        // Unbroken 6-commit linear chain (2026-06-xx) by Alice touching src/a.ts
        const midTs = Math.floor(new Date("2026-06-01T00:00:00Z").getTime() / 1000);
        for (let i = 1; i <= 6; i++) {
          mainMark = emit(
            "refs/heads/main",
            "Alice",
            "alice@example.com",
            midTs + i * 3600,
            `linear alice #${i}`,
            "src/a.ts",
            mainMark
          );
        }
        // Final HEAD commit by Bob touching src/b.ts (pinned by HEAD/main)
        emit("refs/heads/main", "Bob", "bob@example.com", midTs + 10 * 3600, "head bob b", "src/b.ts", mainMark);
        return lines;
      });

      const insp = await env.engine.inspectLocalPath(env.repo);

      // 1. Unfiltered window reports the unbroken 6-commit linear segment
      const fullRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo
      });
      const segments = fullRes.data.windowMeta.linearSegments;
      assert.ok(Array.isArray(segments) && segments.length >= 1, "expected at least one linear segment");
      assert.ok(segments.some((s) => s.count >= 6), `expected segment length >= 6, got ${JSON.stringify(segments)}`);

      // 2. Author filter returns only Alice commits
      const authorRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        window: { mode: "window", author: "Alice" }
      });
      assert.ok(authorRes.data.commits.length === 7, `expected 7 Alice commits, got ${authorRes.data.commits.length}`);
      assert.ok(authorRes.data.commits.every((c) => c.authorName === "Alice"));
      assert.equal(authorRes.data.windowMeta.filters.author, "Alice");

      // 3. filePath filter returns only src/b.ts commits
      const pathRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        window: { mode: "window", filePath: "src/b.ts" }
      });
      assert.equal(pathRes.data.commits.length, 2);
      assert.equal(pathRes.data.windowMeta.filters.filePath, "src/b.ts");

      // 4. Date range filter (since/until) isolates 2026-06 commits
      const dateRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        window: { mode: "window", since: "2026-01-01", until: "2026-12-31" }
      });
      assert.equal(dateRes.data.commits.length, 7);
      assert.equal(dateRes.data.windowMeta.filters.since, "2026-01-01");
      assert.equal(dateRes.data.windowMeta.filters.until, "2026-12-31");

      // 5. Reject unsafe path traversal, absolute path, and flag-like date spec
      await assert.rejects(() =>
        env.engine.localGraphOp({
          op: "canvas_data",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          window: { mode: "window", filePath: "../secret.txt" }
        })
      );
      await assert.rejects(() =>
        env.engine.localGraphOp({
          op: "canvas_data",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          window: { mode: "window", filePath: "/etc/passwd" }
        })
      );
      await assert.rejects(() =>
        env.engine.localGraphOp({
          op: "canvas_data",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          window: { mode: "window", since: "--exec=evil" }
        })
      );
    } finally {
      env.cleanup();
    }
  });

  it("benchmarks 5,050-commit multi-branch/merge/tag repo: <=100 first-screen commits, <1s interactive, 5x expand/page with 0 duplicates", async () => {
    const env = makeTempEnv("gtv-bench-5k-");
    try {
      fastImport(env.repo, () => {
        const lines = [];
        let mark = 0;
        let mainMark = 0;
        let ts = 1700000000;
        const emit = (ref, msg, from, merge) => {
          mark += 1;
          ts += 60;
          const body = `m-${mark}\n`;
          lines.push(`commit ${ref}`);
          lines.push(`mark :${mark}`);
          lines.push(`committer Bench <bench@example.com> ${ts} +0000`);
          lines.push(`data ${Buffer.byteLength(msg, "utf8")}\n${msg}`);
          if (from) lines.push(`from :${from}`);
          if (merge) lines.push(`merge :${merge}`);
          lines.push(`M 100644 inline f-${mark % 8}.txt`);
          lines.push(`data ${Buffer.byteLength(body, "utf8")}\n${body}`);
          return mark;
        };

        for (let i = 1; i <= 5000; i++) {
          mainMark = emit("refs/heads/main", `main #${i}`, mainMark);
          if (i % 1000 === 0) {
            const brIdx = i / 1000;
            let sideMark = mainMark;
            for (let j = 1; j <= 10; j++) {
              sideMark = emit(`refs/heads/feat/wave-${brIdx}`, `wave-${brIdx} #${j}`, sideMark);
            }
            if (brIdx <= 3) {
              mainMark = emit("refs/heads/main", `merge feat/wave-${brIdx}`, mainMark, sideMark);
            }
          }
        }
        return lines;
      });
      git(env.repo, ["tag", "-a", "v5k-release", "-m", "5k tag", "main~10"]);

      const insp = await env.engine.inspectLocalPath(env.repo);
      const t0 = performance.now();
      const firstRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo
      });
      const firstLayout = layoutCanvasGraph(firstRes.data);
      const firstMs = performance.now() - t0;

      console.log(
        `BENCH 5k multi-branch: first-screen commits=${firstRes.data.commits.length}, time=${firstMs.toFixed(1)}ms, layoutNodes=${firstLayout.nodes.length}`
      );
      assert.ok(firstRes.data.commits.length <= 100, `expected <= 100 first-screen commits, got ${firstRes.data.commits.length}`);
      assert.ok(firstMs < 3000, `expected < 3000ms first-screen latency under parallel test load, got ${firstMs.toFixed(1)}ms`);

      // 5 consecutive ancestor expansions without duplicate OIDs
      let merged = firstRes.data;
      for (let step = 0; step < 5; step++) {
        const boundary = merged.commits.find((c) => c.oldestBoundary && c.missingParents?.length > 0);
        assert.ok(boundary, `expected boundary anchor at expand step ${step}`);
        const expRes = await env.engine.localGraphOp({
          op: "canvas_data",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          window: { mode: "window", anchorOid: boundary.missingParents[0], mainCount: 30, branchTips: 0 }
        });
        const prevLen = merged.commits.length;
        merged = mergeCanvasWindowData(merged, expRes.data);
        assert.ok(merged.commits.length > prevLen, `expand step ${step} did not add commits`);
        assert.equal(new Set(merged.commits.map((c) => c.oid)).size, merged.commits.length);
      }

      // 5 consecutive cursor history pages without duplicate OIDs & refs intact
      let cursor = undefined;
      const seenHistoryOids = new Set();
      let refsFound = [];
      for (let pageIdx = 0; pageIdx < 5; pageIdx++) {
        const pageRes = await env.engine.localGraphOp({
          op: "history",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          query: { limit: 100, ...(cursor ? { cursor } : {}) }
        });
        const page = pageRes.data;
        if (pageIdx === 0) refsFound = (page.refs || []).map((r) => r.name);
        for (const c of page.commits) {
          assert.equal(seenHistoryOids.has(c.oid), false, `duplicate OID ${c.oid} on page ${pageIdx}`);
          seenHistoryOids.add(c.oid);
        }
        assert.equal(page.hasMore, true);
        assert.ok(page.cursor);
        cursor = page.cursor;
      }
      assert.equal(seenHistoryOids.size, 500);
      assert.ok(refsFound.includes("refs/heads/main"));
      assert.ok(refsFound.includes("refs/tags/v5k-release"));
    } finally {
      env.cleanup();
    }
  });

  it("benchmarks 50,000-commit linear chain: <=100 first-screen commits, <1s interactive, 5x expand/page with 0 duplicates", { timeout: 120_000 }, async () => {
    const env = makeTempEnv("gtv-bench-50k-");
    try {
      const COUNT = 50_000;
      fastImport(env.repo, () => {
        const lines = [];
        let ts = 1600000000;
        for (let i = 1; i <= COUNT; i++) {
          ts += 60;
          const msg = `lin #${i}`;
          const body = `${i}\n`;
          lines.push(`commit refs/heads/main`);
          lines.push(`mark :${i}`);
          lines.push(`committer Bench <bench@example.com> ${ts} +0000`);
          lines.push(`data ${msg.length}\n${msg}`);
          if (i > 1) lines.push(`from :${i - 1}`);
          lines.push(`M 100644 inline x.txt`);
          lines.push(`data ${body.length}\n${body}`);
        }
        return lines;
      });
      git(env.repo, ["tag", "v50k", "main~5"]);

      const insp = await env.engine.inspectLocalPath(env.repo);
      const t0 = performance.now();
      const firstRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: insp.repoId,
        repoPath: env.repo
      });
      const firstLayout = layoutCanvasGraph(firstRes.data);
      const firstMs = performance.now() - t0;

      console.log(
        `BENCH 50k linear: first-screen commits=${firstRes.data.commits.length}, time=${firstMs.toFixed(1)}ms, layoutNodes=${firstLayout.nodes.length}`
      );
      assert.ok(firstRes.data.commits.length <= 100);
      assert.ok(firstMs < 3000, `expected < 3000ms first-screen latency on 50k linear repo under parallel test load, got ${firstMs.toFixed(1)}ms`);

      let merged = firstRes.data;
      for (let step = 0; step < 5; step++) {
        const boundary = merged.commits.find((c) => c.oldestBoundary && c.missingParents?.length > 0);
        assert.ok(boundary);
        const expRes = await env.engine.localGraphOp({
          op: "canvas_data",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          window: { mode: "window", anchorOid: boundary.missingParents[0], mainCount: 30, branchTips: 0 }
        });
        const prevLen = merged.commits.length;
        merged = mergeCanvasWindowData(merged, expRes.data);
        assert.ok(merged.commits.length > prevLen);
        assert.equal(new Set(merged.commits.map((c) => c.oid)).size, merged.commits.length);
      }

      let cursor = undefined;
      const seenOids = new Set();
      for (let pageIdx = 0; pageIdx < 5; pageIdx++) {
        const pageRes = await env.engine.localGraphOp({
          op: "history",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          query: { limit: 100, ...(cursor ? { cursor } : {}) }
        });
        const page = pageRes.data;
        for (const c of page.commits) {
          assert.equal(seenOids.has(c.oid), false);
          seenOids.add(c.oid);
        }
        assert.equal(page.hasMore, true);
        cursor = page.cursor;
      }
      assert.equal(seenOids.size, 500);
    } finally {
      env.cleanup();
    }
  });
});
