import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import {
  GitWorkbenchEngine,
  buildCommitSearchGitArgs,
  buildSingleHunkPatch,
  parseCommitSearchOutput,
  parseUnifiedDiffHunks,
  parseWorktreeListPorcelain
} from "../.tmp-test/git-actions.mjs";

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

function createTempRepo() {
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_BASE, "gtv-v12-"));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Alice"]);
  git(repo, ["config", "user.email", "alice@example.com"]);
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

describe("v1.2 working-tree file Diff & hunk-level staging", () => {
  it("parses multi-hunk patches, no-newline markers, and binary markers purely", () => {
    const patch = [
      "diff --git a/demo.txt b/demo.txt",
      "index 1111111..2222222 100644",
      "--- a/demo.txt",
      "+++ b/demo.txt",
      "@@ -1,3 +1,3 @@",
      " line1",
      "-old2",
      "+new2",
      " line3",
      "@@ -20,2 +20,2 @@",
      " line20",
      "-oldEnd",
      "+newEnd",
      "\\ No newline at end of file",
      ""
    ].join("\n");

    const parsed = parseUnifiedDiffHunks(patch);
    assert.equal(parsed.binary, false);
    assert.equal(parsed.hunks.length, 2);
    assert.equal(parsed.hunks[0].lines[1].type, "del");
    assert.equal(parsed.hunks[0].lines[1].oldLine, 2);
    assert.equal(parsed.hunks[0].lines[2].type, "add");
    assert.equal(parsed.hunks[0].lines[2].newLine, 2);
    assert.equal(parsed.hunks[1].lines[3].type, "meta");

    const single = buildSingleHunkPatch(parsed.fileHeader, parsed.hunks[0]);
    assert.match(single, /--- a\/demo\.txt/);
    assert.match(single, /\+new2/);
    assert.equal(single.includes("newEnd"), false);

    const binParsed = parseUnifiedDiffHunks(
      "diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n"
    );
    assert.equal(binParsed.binary, true);
    assert.equal(binParsed.hunks.length, 0);
  });

  it("stages/unstages individual hunks and commits only staged hunk", async () => {
    const env = createTempRepo();
    try {
      const lines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`);
      const filePath = path.join(env.repo, "multi.txt");
      fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
      git(env.repo, ["add", "multi.txt"]);
      git(env.repo, ["commit", "-m", "add multi.txt"]);

      // Modify two far-apart regions so git diff produces 2 distinct hunks.
      const modified = [...lines];
      modified[1] = "line-2-UPDATED";
      modified[25] = "line-26-UPDATED";
      fs.writeFileSync(filePath, modified.join("\n") + "\n", "utf8");

      const insp = await env.engine.inspectLocalPath(env.repo);
      const diffRes = await env.engine.localGraphOp({
        op: "worktree_diff",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        path: "multi.txt",
        diffMode: "unstaged"
      });
      assert.equal(diffRes.data.hunks.length, 2);

      // Stage ONLY hunk 0.
      await env.engine.runGitAction({
        path: env.repo,
        action: "stage_hunk",
        filePath: "multi.txt",
        hunkIndex: 0
      });

      const stagedAfter = await env.engine.localGraphOp({
        op: "worktree_diff",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        path: "multi.txt",
        diffMode: "staged"
      });
      const unstagedAfter = await env.engine.localGraphOp({
        op: "worktree_diff",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        path: "multi.txt",
        diffMode: "unstaged"
      });
      assert.equal(stagedAfter.data.hunks.length, 1);
      assert.equal(unstagedAfter.data.hunks.length, 1);

      // Unstage hunk 0 back and re-stage to verify unstage_hunk works.
      await env.engine.runGitAction({
        path: env.repo,
        action: "unstage_hunk",
        filePath: "multi.txt",
        hunkIndex: 0
      });
      const stagedEmpty = await env.engine.localGraphOp({
        op: "worktree_diff",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        path: "multi.txt",
        diffMode: "staged"
      });
      assert.equal(stagedEmpty.data.hunks.length, 0);

      await env.engine.runGitAction({
        path: env.repo,
        action: "stage_hunk",
        filePath: "multi.txt",
        hunkIndex: 0
      });

      // Commit stagedOnly: true -> only line-2-UPDATED should be in HEAD; line-26-UPDATED remains unstaged.
      await env.engine.runGitAction({
        path: env.repo,
        action: "commit",
        message: "commit first hunk only",
        stagedOnly: true
      });
      const committedContent = git(env.repo, ["show", "HEAD:multi.txt"]);
      assert.equal(committedContent.includes("line-2-UPDATED"), true);
      assert.equal(committedContent.includes("line-26-UPDATED"), false);
      const remainingDiff = git(env.repo, ["diff", "--", "multi.txt"]);
      assert.equal(remainingDiff.includes("line-26-UPDATED"), true);

      // Stage & unstage untracked file and leading-dash filename safely.
      const dashFile = path.join(env.repo, "-weird.txt");
      fs.writeFileSync(dashFile, "dash-content\n", "utf8");
      const untrackedDiff = await env.engine.localGraphOp({
        op: "worktree_diff",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        path: "-weird.txt",
        diffMode: "untracked"
      });
      assert.equal(untrackedDiff.data.hunks.length, 1);

      await env.engine.runGitAction({
        path: env.repo,
        action: "stage_file",
        filePath: "-weird.txt"
      });
      assert.match(git(env.repo, ["status", "--porcelain=v1"]), /^A  -weird\.txt$/m);
      await env.engine.runGitAction({
        path: env.repo,
        action: "unstage_file",
        filePath: "-weird.txt"
      });
      assert.match(git(env.repo, ["status", "--porcelain=v1"]), /^\?\? -weird\.txt$/m);

      // Reject path traversal.
      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "stage_file",
          filePath: "../escape.txt"
        })
      );

      // B5 #5: explicit error when attempting stage_hunk on an untracked file.
      await assert.rejects(
        () =>
          env.engine.runGitAction({
            path: env.repo,
            action: "stage_hunk",
            filePath: "-weird.txt",
            hunkIndex: 0
          }),
        /未跟踪新文件/
      );
    } finally {
      env.cleanup();
    }
  });

  it("rejects stale diffHash and concurrent duplicate hunk staging without staging wrong hunk (B1)", async () => {
    const env = createTempRepo();
    try {
      const lines = Array.from({ length: 60 }, (_, i) => `L${i + 1}`);
      const filePath = path.join(env.repo, "four.txt");
      fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
      git(env.repo, ["add", "four.txt"]);
      git(env.repo, ["commit", "-m", "add four.txt"]);

      const mod = [...lines];
      mod[1] = "MARK_A";
      mod[18] = "MARK_B";
      mod[35] = "MARK_C";
      mod[52] = "MARK_D";
      fs.writeFileSync(filePath, mod.join("\n") + "\n", "utf8");

      const insp = await env.engine.inspectLocalPath(env.repo);
      const diff0 = await env.engine.localGraphOp({
        op: "worktree_diff",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        path: "four.txt",
        diffMode: "unstaged"
      });
      assert.equal(diff0.data.hunks.length, 4);
      assert.ok(diff0.data.diffHash);

      // Stage hunk 0 with diff0.diffHash -> succeeds (MARK_A).
      await env.engine.runGitAction({
        path: env.repo,
        action: "stage_hunk",
        filePath: "four.txt",
        hunkIndex: 0,
        diffHash: diff0.data.diffHash,
        expectedHeader: diff0.data.hunks[0].header
      });

      // Stale click on old hunk 1 (MARK_B) with old diff0.diffHash MUST reject instead of staging MARK_C!
      await assert.rejects(
        () =>
          env.engine.runGitAction({
            path: env.repo,
            action: "stage_hunk",
            filePath: "four.txt",
            hunkIndex: 1,
            diffHash: diff0.data.diffHash,
            expectedHeader: diff0.data.hunks[1].header
          }),
        /文件差异已变化/
      );
      const stagedCheck = git(env.repo, ["diff", "--cached", "--", "four.txt"]);
      assert.equal(stagedCheck.includes("MARK_A"), true);
      assert.equal(stagedCheck.includes("MARK_C"), false);

      // Reset index and fire 5 concurrent stage_hunk(0, freshHash) calls: exactly 1 must succeed.
      git(env.repo, ["reset", "--quiet", "HEAD", "--", "four.txt"]);
      const diffFresh = await env.engine.localGraphOp({
        op: "worktree_diff",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        path: "four.txt",
        diffMode: "unstaged"
      });
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          env.engine.runGitAction({
            path: env.repo,
            action: "stage_hunk",
            filePath: "four.txt",
            hunkIndex: 0,
            diffHash: diffFresh.data.diffHash,
            expectedHeader: diffFresh.data.hunks[0].header
          })
        )
      );
      const okCount = results.filter((r) => r.status === "fulfilled").length;
      assert.equal(okCount, 1);
      const stagedAfterRace = git(env.repo, ["diff", "--cached", "--", "four.txt"]);
      assert.equal(stagedAfterRace.includes("MARK_A"), true);
      assert.equal(stagedAfterRace.includes("MARK_B"), false);
      assert.equal(stagedAfterRace.includes("MARK_C"), false);
    } finally {
      env.cleanup();
    }
  });
});

describe("v1.2 Git Worktree management", () => {
  it("parses git worktree list --porcelain accurately", () => {
    const sample = [
      "worktree /repos/main",
      "HEAD 1111111111111111111111111111111111111111",
      "branch refs/heads/main",
      "",
      "worktree /repos/feat",
      "HEAD 2222222222222222222222222222222222222222",
      "branch refs/heads/feat/wt",
      "locked user busy",
      "",
      "worktree /repos/stale",
      "HEAD 3333333333333333333333333333333333333333",
      "detached",
      "prunable gitdir file points to non-existent location"
    ].join("\n");

    const items = parseWorktreeListPorcelain(sample, "/repos/feat");
    assert.equal(items.length, 3);
    assert.equal(items[0].isMain, true);
    assert.equal(items[0].branch, "main");
    assert.equal(items[1].isCurrent, true);
    assert.equal(items[1].locked, true);
    assert.equal(items[1].lockReason, "user busy");
    assert.equal(items[2].detached, true);
    assert.equal(items[2].prunable, true);
  });

  it("creates, inspects, protects main, removes linked worktree, and prunes", async () => {
    const env = createTempRepo();
    const linkedPath = path.join(env.root, "wt-parallel");
    try {
      fs.writeFileSync(path.join(env.repo, "a.txt"), "hello\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "initial"]);

      const insp1 = await env.engine.inspectLocalPath(env.repo);
      assert.equal(insp1.worktreeCount, 1);

      const addRes = await env.engine.runGitAction({
        path: env.repo,
        action: "worktree_add",
        worktreePath: linkedPath,
        target: "feat/parallel",
        createBranch: true
      });
      assert.equal(addRes.payload.ok, true);
      assert.equal(addRes.payload.local.worktreeCount, 2);

      const listRes = await env.engine.localGraphOp({
        op: "worktrees",
        repositoryId: insp1.repoId,
        repoPath: env.repo
      });
      assert.equal(listRes.data.worktrees.length, 2);
      assert.equal(listRes.data.worktrees[1].branch, "feat/parallel");

      // Protect main worktree and unregistered directory.
      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "worktree_remove",
          worktreePath: env.repo
        })
      );
      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "worktree_remove",
          worktreePath: path.join(env.root, "not-a-worktree")
        })
      );

      // Remove linked worktree cleanly.
      const rmRes = await env.engine.runGitAction({
        path: env.repo,
        action: "worktree_remove",
        worktreePath: linkedPath
      });
      assert.equal(rmRes.payload.ok, true);
      assert.equal(rmRes.payload.local.worktreeCount, 1);

      // Prune succeeds cleanly.
      const pruneRes = await env.engine.runGitAction({
        path: env.repo,
        action: "worktree_prune"
      });
      assert.equal(pruneRes.payload.ok, true);
    } finally {
      try {
        git(env.repo, ["worktree", "remove", "--force", linkedPath]);
      } catch {
        // already removed
      }
      env.cleanup();
    }
  });
});

describe("v1.2 Commit search & filter", () => {
  it("builds safe git log args and parses output purely", () => {
    const args = buildCommitSearchGitArgs({
      text: "fix bug",
      author: "Alice",
      filePath: "src/app.ts",
      ref: "main",
      limit: 20
    });
    assert.equal(args.includes("--no-optional-locks"), true);
    assert.equal(args.includes("--literal-pathspecs"), true);
    assert.equal(args.includes("--grep=fix bug"), true);
    assert.equal(args.includes("--author=Alice"), true);
    assert.equal(args.includes("main"), true);
    assert.deepEqual(args.slice(-2), ["--", "src/app.ts"]);

    assert.throws(() => buildCommitSearchGitArgs({ ref: "--exec=oops" }));

    const parsed = parseCommitSearchOutput(
      "abc\tp1 p2\tAlice\talice@example.com\t2026-12-29T00:00:00Z\tfeat: hi\tHEAD -> main, tag: v1.0\n"
    );
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0].parents, ["p1", "p2"]);
    assert.deepEqual(parsed[0].refs, ["HEAD -> main", "tag: v1.0"]);
  });

  it("filters commits by text, SHA prefix, author, filePath, and rejects unsafe input", async () => {
    const env = createTempRepo();
    try {
      fs.writeFileSync(path.join(env.repo, "alpha.txt"), "1\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "feat: alpha init"]);

      git(env.repo, ["config", "user.name", "Bob"]);
      git(env.repo, ["config", "user.email", "bob@example.com"]);
      fs.writeFileSync(path.join(env.repo, "beta.txt"), "2\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "fix: beta patch"]);
      const bobSha = git(env.repo, ["rev-parse", "HEAD"]).trim();

      const insp = await env.engine.inspectLocalPath(env.repo);

      const byText = await env.engine.localGraphOp({
        op: "search_commits",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        filter: { text: "alpha" }
      });
      assert.equal(byText.data.commits.length, 1);
      assert.equal(byText.data.commits[0].subject, "feat: alpha init");

      const byAuthor = await env.engine.localGraphOp({
        op: "search_commits",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        filter: { author: "Bob" }
      });
      assert.equal(byAuthor.data.commits.length, 1);
      assert.equal(byAuthor.data.commits[0].oid, bobSha);

      const byFile = await env.engine.localGraphOp({
        op: "search_commits",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        filter: { filePath: "alpha.txt" }
      });
      assert.equal(byFile.data.commits.length, 1);
      assert.equal(byFile.data.commits[0].subject, "feat: alpha init");

      const bySha = await env.engine.localGraphOp({
        op: "search_commits",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        filter: { text: bobSha.slice(0, 7) }
      });
      assert.equal(bySha.data.commits[0]?.oid, bobSha);

      await assert.rejects(() =>
        env.engine.localGraphOp({
          op: "search_commits",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          filter: { filePath: "../secret.txt" }
        })
      );

      // B3: commit subject containing literal tab must NOT spill into refs.
      fs.writeFileSync(path.join(env.repo, "tab.txt"), "t\n", "utf8");
      git(env.repo, ["add", "tab.txt"]);
      git(env.repo, ["commit", "-m", "feat: fix\tindent alignment"]);
      const byTab = await env.engine.localGraphOp({
        op: "search_commits",
        repositoryId: insp.repoId,
        repoPath: env.repo,
        filter: { text: "indent alignment" }
      });
      assert.equal(byTab.data.commits.length, 1);
      assert.equal(byTab.data.commits[0].subject, "feat: fix\tindent alignment");
      assert.equal(byTab.data.commits[0].refs.includes("indent alignment"), false);

      // B5 #2: nonexistent ref surfaces error instead of silent empty array.
      await assert.rejects(() =>
        env.engine.localGraphOp({
          op: "search_commits",
          repositoryId: insp.repoId,
          repoPath: env.repo,
          filter: { ref: "refs/heads/does-not-exist-xyz" }
        })
      );
    } finally {
      env.cleanup();
    }
  });
});

describe("B2 concurrent merge serialization & B4 continue undo & B5 worktreeCount", () => {
  it("serializes single-engine concurrent merges to different target branches with zero cross-branch mistakes (B2)", async () => {
    const env = createTempRepo();
    try {
      fs.writeFileSync(path.join(env.repo, "base.txt"), "base\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "base"]);

      for (let round = 0; round < 4; round++) {
        const tA = `tA-${round}`;
        const tB = `tB-${round}`;
        const sA = `sA-${round}`;
        const sB = `sB-${round}`;

        git(env.repo, ["branch", tA, "main"]);
        git(env.repo, ["branch", tB, "main"]);

        git(env.repo, ["checkout", "-b", sA, "main"]);
        fs.writeFileSync(path.join(env.repo, `${sA}.txt`), sA, "utf8");
        git(env.repo, ["add", "."]);
        git(env.repo, ["commit", "-m", sA]);

        git(env.repo, ["checkout", "-b", sB, "main"]);
        fs.writeFileSync(path.join(env.repo, `${sB}.txt`), sB, "utf8");
        git(env.repo, ["add", "."]);
        git(env.repo, ["commit", "-m", sB]);

        git(env.repo, ["checkout", "main"]);

        const [r1, r2] = await Promise.all([
          env.engine.runGitAction({ path: env.repo, action: "merge", target: sA, intoBranch: tA }),
          env.engine.runGitAction({ path: env.repo, action: "merge", target: sB, intoBranch: tB })
        ]);
        assert.equal(r1.payload.ok, true);
        assert.equal(r2.payload.ok, true);

        const isAncestor = (a, b) => {
          try {
            git(env.repo, ["merge-base", "--is-ancestor", a, b]);
            return true;
          } catch {
            return false;
          }
        };
        assert.equal(isAncestor(sA, tA), true, `round ${round}: ${sA} must be in ${tA}`);
        assert.equal(isAncestor(sB, tA), false, `round ${round}: ${sB} must NOT be in ${tA}`);
        assert.equal(isAncestor(sB, tB), true, `round ${round}: ${sB} must be in ${tB}`);
        assert.equal(isAncestor(sA, tB), false, `round ${round}: ${sA} must NOT be in ${tB}`);
      }
    } finally {
      env.cleanup();
    }
  });

  it("serializes 4 independent OS processes merging into main with zero false conflicts (B2)", async () => {
    const env = createTempRepo();
    try {
      fs.writeFileSync(path.join(env.repo, "base.txt"), "base\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "base"]);

      const branches = ["proc-1", "proc-2", "proc-3", "proc-4"];
      for (const br of branches) {
        git(env.repo, ["checkout", "-b", br, "main"]);
        fs.writeFileSync(path.join(env.repo, `${br}.txt`), `${br}\n`, "utf8");
        git(env.repo, ["add", "."]);
        git(env.repo, ["commit", "-m", `add ${br}`]);
      }
      git(env.repo, ["checkout", "main"]);

      const moduleUrl = pathToFileURL(path.resolve(process.cwd(), ".tmp-test", "git-actions.mjs")).href;
      const runWorker = (br, idx) =>
        new Promise((resolve, reject) => {
          const workerDataDir = path.join(env.root, `data-worker-${idx}`);
          fs.mkdirSync(workerDataDir, { recursive: true });
          const script = [
            `import { GitWorkbenchEngine } from ${JSON.stringify(moduleUrl)};`,
            `const e = new GitWorkbenchEngine(${JSON.stringify(workerDataDir)});`,
            `const r = await e.runGitAction({ path: ${JSON.stringify(env.repo)}, action: "merge", target: ${JSON.stringify(br)}, intoBranch: "main" });`,
            `e.dispose();`,
            `console.log(JSON.stringify({ ok: r.payload.ok, conflict: Boolean(r.payload.conflict) }));`
          ].join(" ");
          const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true
          });
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => (out += d.toString("utf8")));
          child.stderr.on("data", (d) => (err += d.toString("utf8")));
          child.on("close", (code) => {
            if (code !== 0) reject(new Error(`Worker ${br} exited ${code}: ${err}`));
            else resolve(JSON.parse(out.trim().split(/\r?\n/).pop() || "{}"));
          });
        });

      const workerResults = await Promise.all(branches.map((br, i) => runWorker(br, i)));
      for (const wr of workerResults) {
        assert.equal(wr.ok, true);
        assert.equal(wr.conflict, false);
      }
      assert.equal(git(env.repo, ["status", "--porcelain=v1"]).trim(), "");
      for (const br of branches) {
        assert.equal(fs.existsSync(path.join(env.repo, `${br}.txt`)), true);
      }
      assert.equal(fs.existsSync(path.join(env.repo, ".git", "gtv-op.lock")), false);
    } finally {
      env.cleanup();
    }
  });

  it("records undo entry after continue_in_progress completes a conflicted merge (B4)", async () => {
    const env = createTempRepo();
    try {
      fs.writeFileSync(path.join(env.repo, "shared.txt"), "base\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "base"]);
      const mainBeforeSha = git(env.repo, ["rev-parse", "HEAD"]).trim();

      git(env.repo, ["checkout", "-b", "topic"]);
      fs.writeFileSync(path.join(env.repo, "shared.txt"), "from topic\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "topic edit"]);

      git(env.repo, ["checkout", "main"]);
      fs.writeFileSync(path.join(env.repo, "shared.txt"), "from main\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "main edit"]);
      const preMergeSha = git(env.repo, ["rev-parse", "HEAD"]).trim();
      assert.notEqual(preMergeSha, mainBeforeSha);

      const mergeRes = await env.engine.runGitAction({
        path: env.repo,
        action: "merge",
        target: "topic"
      });
      assert.equal(mergeRes.payload.conflict, true);

      // Resolve conflict, stage, and continue.
      fs.writeFileSync(path.join(env.repo, "shared.txt"), "resolved\n", "utf8");
      await env.engine.runGitAction({
        path: env.repo,
        action: "stage_file",
        filePath: "shared.txt"
      });
      const contRes = await env.engine.runGitAction({
        path: env.repo,
        action: "continue_in_progress"
      });
      assert.equal(contRes.payload.ok, true);

      const parents = git(env.repo, ["log", "-1", "--format=%P"]).trim().split(" ");
      assert.equal(parents.length, 2);

      // Undo must restore HEAD cleanly back to preMergeSha.
      const undoRes = await env.engine.runGitAction({
        path: env.repo,
        action: "undo_canvas_action"
      });
      assert.equal(undoRes.payload.ok, true);
      assert.equal(git(env.repo, ["rev-parse", "HEAD"]).trim(), preMergeSha);
    } finally {
      env.cleanup();
    }
  });

  it("excludes deleted prunable worktree directories from worktreeCount (B5 #1)", async () => {
    const env = createTempRepo();
    const wtPath = path.join(env.root, "wt-deleted");
    try {
      fs.writeFileSync(path.join(env.repo, "a.txt"), "1\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "init"]);

      await env.engine.runGitAction({
        path: env.repo,
        action: "worktree_add",
        worktreePath: wtPath,
        target: "feat/ghost",
        createBranch: true
      });
      const inspLive = await env.engine.inspectLocalPath(env.repo);
      assert.equal(inspLive.worktreeCount, 2);

      // Simulate user deleting worktree folder externally without git worktree remove.
      fs.rmSync(wtPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      const inspPrunable = await env.engine.inspectLocalPath(env.repo);
      assert.equal(inspPrunable.worktreeCount, 1);
    } finally {
      try {
        git(env.repo, ["worktree", "prune"]);
      } catch {
        // ignore
      }
      env.cleanup();
    }
  });
});
