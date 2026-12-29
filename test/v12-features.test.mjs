import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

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
    } finally {
      env.cleanup();
    }
  });
});
