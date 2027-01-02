import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  computeRepoVersion,
  hasRepoVersionChanged,
  prioritizeDirtyStatusPaths,
  RepoWatcher,
  resolveGitDirs
} from "../.tmp-test/repo-watcher.mjs";
import {
  POLL_BACKOFF_SCHEDULE_MS,
  computeNextPollIntervalMs
} from "../.tmp-test/repo-sync.mjs";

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
  const root = fs.mkdtempSync(path.join(TMP_BASE, "gtv-watch-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Watch Test"]);
  git(repo, ["config", "user.email", "watch@example.com"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# Watch Test\n", "utf8");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "initial"]);
  return {
    root,
    repo,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

describe("Task 2.2 RepoWatcher & version fingerprint", () => {
  it("computes lightweight version snapshots and detects commits, branches, and dirty changes", async () => {
    const env = createTempRepo();
    try {
      const v0 = await computeRepoVersion(env.repo);
      assert.ok(v0);
      assert.equal(v0.branch, "main");
      assert.equal(v0.workingTreeTotal, 0);
      assert.equal(hasRepoVersionChanged(v0, v0), false);

      // Working tree edit
      fs.writeFileSync(path.join(env.repo, "dirty.txt"), "hello\n", "utf8");
      const vDirty = await computeRepoVersion(env.repo);
      assert.ok(vDirty);
      assert.equal(vDirty.workingTreeTotal, 1);
      assert.equal(hasRepoVersionChanged(v0, vDirty), true);

      // Commit clears dirty file and advances HEAD
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "add dirty"]);
      const vCommit = await computeRepoVersion(env.repo);
      assert.ok(vCommit);
      assert.notEqual(vCommit.headSha, v0.headSha);
      assert.equal(vCommit.workingTreeTotal, 0);
      assert.equal(hasRepoVersionChanged(vDirty, vCommit), true);

      // Branch switch updates branch name & version
      git(env.repo, ["checkout", "-b", "feat/watch-branch"]);
      const vBranch = await computeRepoVersion(env.repo);
      assert.ok(vBranch);
      assert.equal(vBranch.branch, "feat/watch-branch");
      assert.equal(hasRepoVersionChanged(vCommit, vBranch), true);
    } finally {
      env.cleanup();
    }
  });

  it("triggers once on external commit/branch change and coalesces rapid writes", async () => {
    const env = createTempRepo();
    const watcher = new RepoWatcher({ debounceMs: 120 });
    let count = 0;
    try {
      await watcher.watch(env.repo, () => {
        count += 1;
      });
      await sleep(80);

      // External commit
      fs.writeFileSync(path.join(env.repo, "a.txt"), "1\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "external commit"]);
      const gotFirst = await waitFor(() => count >= 1, 3500);
      assert.equal(gotFirst, true);

      // Rapid burst of 10 ref writes should coalesce into 1 debounced event
      await sleep(200);
      const beforeBurst = count;
      for (let i = 0; i < 10; i++) {
        git(env.repo, ["branch", "-f", `burst-${i}`, "HEAD"]);
      }
      await sleep(450);
      assert.equal(count - beforeBurst, 1);

      // Dispose stops all further callbacks
      watcher.dispose();
      const afterDispose = count;
      git(env.repo, ["commit", "--allow-empty", "-m", "after dispose"]);
      await sleep(350);
      assert.equal(count, afterDispose);
    } finally {
      watcher.dispose();
      env.cleanup();
    }
  });

  it("mutes intermediate fs events during withMuted and emits once after", async () => {
    const env = createTempRepo();
    const watcher = new RepoWatcher({ debounceMs: 100 });
    let count = 0;
    try {
      await watcher.watch(env.repo, () => {
        count += 1;
      });
      await sleep(80);

      await watcher.withMuted(async () => {
        git(env.repo, ["branch", "muted-a", "HEAD"]);
        git(env.repo, ["branch", "muted-b", "HEAD"]);
        git(env.repo, ["commit", "--allow-empty", "-m", "muted commit"]);
        await sleep(260);
        assert.equal(count, 0);
      }, true);

      const gotAfter = await waitFor(() => count >= 1, 2000);
      assert.equal(gotAfter, true);
      await sleep(250);
      assert.equal(count, 1);
    } finally {
      watcher.dispose();
      env.cleanup();
    }
  });

  it("watches linked git worktrees where .git is a file pointing to the gitdir", async () => {
    const env = createTempRepo();
    const worktreePath = path.join(env.root, "wt-feat");
    const watcher = new RepoWatcher({ debounceMs: 120 });
    let count = 0;
    try {
      git(env.repo, ["worktree", "add", "-b", "wt-branch", worktreePath]);
      assert.equal(fs.statSync(path.join(worktreePath, ".git")).isFile(), true);

      const dirs = await resolveGitDirs(worktreePath);
      assert.ok(dirs);
      assert.notEqual(dirs.gitDir, dirs.commonDir);

      await watcher.watch(worktreePath, () => {
        count += 1;
      });
      await sleep(80);

      fs.writeFileSync(path.join(worktreePath, "wt.txt"), "worktree change\n", "utf8");
      git(worktreePath, ["add", "."]);
      git(worktreePath, ["commit", "-m", "worktree commit"]);

      const gotWtEvent = await waitFor(() => count >= 1, 3500);
      assert.equal(gotWtEvent, true);
    } finally {
      watcher.dispose();
      try {
        git(env.repo, ["worktree", "remove", "--force", worktreePath]);
      } catch {
        // ignore if already removed
      }
      env.cleanup();
    }
  });

  it("detects pure working-tree saves and repeated same-length edits to already-dirty files (W1)", async () => {
    const env = createTempRepo();
    const watcher = new RepoWatcher({ debounceMs: 100 });
    let count = 0;
    try {
      const tracked = path.join(env.repo, "tracked.txt");
      fs.writeFileSync(tracked, "aaaa\n", "utf8");
      git(env.repo, ["add", "tracked.txt"]);
      git(env.repo, ["commit", "-m", "add tracked"]);

      const untracked = path.join(env.repo, "notes.txt");
      fs.writeFileSync(untracked, "u111\n", "utf8");

      const v0 = await computeRepoVersion(env.repo);
      assert.ok(v0);

      await watcher.watch(env.repo, () => {
        count += 1;
      });
      await sleep(80);

      // First edit to clean tracked file without running any git command
      fs.writeFileSync(tracked, "bbbb\n", "utf8");
      const gotFirst = await waitFor(() => count >= 1, 3500);
      assert.equal(gotFirst, true);
      const v1 = await computeRepoVersion(env.repo);
      assert.ok(v1);
      assert.equal(hasRepoVersionChanged(v0, v1), true);

      // Second edit with the exact same byte length to the already-modified tracked file
      await sleep(180);
      const beforeSecond = count;
      fs.writeFileSync(tracked, "cccc\n", "utf8");
      const gotSecond = await waitFor(() => count > beforeSecond, 3500);
      assert.equal(gotSecond, true);
      const v2 = await computeRepoVersion(env.repo);
      assert.ok(v2);
      assert.equal(hasRepoVersionChanged(v1, v2), true);

      // Edit existing untracked file: version must also change
      fs.writeFileSync(untracked, "u222\n", "utf8");
      const v3 = await computeRepoVersion(env.repo);
      assert.ok(v3);
      assert.equal(hasRepoVersionChanged(v2, v3), true);
    } finally {
      watcher.dispose();
      env.cleanup();
    }
  });

  it("resets muteDepth across watch() switches and keeps unmute(false)/withMuted idle-quiet (W4)", async () => {
    const envA = createTempRepo();
    const envB = createTempRepo();
    const watcher = new RepoWatcher({ debounceMs: 90 });
    let count = 0;
    try {
      await watcher.watch(envA.repo, () => {
        count += 1;
      });
      await sleep(60);

      // Idle withMuted() default must not emit
      await watcher.withMuted(async () => {
        await sleep(30);
      });
      await sleep(220);
      assert.equal(count, 0);

      // unmute(false) with no pending events must not emit
      watcher.mute();
      watcher.unmute(false);
      await sleep(220);
      assert.equal(count, 0);

      // mute() followed by switching repo via watch() must NOT leave the new repo permanently muted
      watcher.mute();
      await watcher.watch(envB.repo, () => {
        count += 1;
      });
      await sleep(60);
      git(envB.repo, ["commit", "--allow-empty", "-m", "after-switch-commit"]);
      const got = await waitFor(() => count >= 1, 3500);
      assert.equal(got, true);
    } finally {
      watcher.dispose();
      envA.cleanup();
      envB.cleanup();
    }
  });

  it("produces byte-identical version when reusing precomputed branch/refs/status outputs (Task 1.3)", async () => {
    const env = createTempRepo();
    try {
      // 1. Clean normal branch
      const directClean = await computeRepoVersion(env.repo);
      const reusedClean = await computeRepoVersion(env.repo, {
        branch: "main",
        showRefOutput: git(env.repo, ["show-ref", "--head"]),
        statusPorcelainZ: git(env.repo, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"])
      });
      assert.equal(reusedClean?.version, directClean?.version);

      // 2. Dirty tracked + untracked files
      fs.writeFileSync(path.join(env.repo, "README.md"), "# Changed\n", "utf8");
      fs.writeFileSync(path.join(env.repo, "extra.txt"), "new\n", "utf8");
      const directDirty = await computeRepoVersion(env.repo);
      const reusedDirty = await computeRepoVersion(env.repo, {
        branch: "main",
        showRefOutput: git(env.repo, ["show-ref", "--head"]),
        statusPorcelainZ: git(env.repo, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"])
      });
      assert.equal(reusedDirty?.version, directDirty?.version);
      assert.equal(reusedDirty?.workingTreeTotal, 2);

      // 3. Detached HEAD
      const headSha = git(env.repo, ["rev-parse", "HEAD"]).trim();
      git(env.repo, ["checkout", "--detach", headSha]);
      const directDetached = await computeRepoVersion(env.repo);
      const reusedDetached = await computeRepoVersion(env.repo, {
        branch: "HEAD",
        showRefOutput: git(env.repo, ["show-ref", "--head"]),
        statusPorcelainZ: git(env.repo, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"])
      });
      assert.equal(reusedDetached?.version, directDetached?.version);
    } finally {
      env.cleanup();
    }
  });

  it("prioritizes tracked dirty files ahead of large untracked sets and detects large-file stat updates (Task 3.4)", async () => {
    // 600 untracked entries followed by 2 tracked edits -> tracked MUST come first
    const parts = [];
    for (let i = 0; i < 600; i++) parts.push(`?? untracked-${i}.txt`);
    parts.push(" M tracked-a.ts", "M  tracked-b.ts");
    const statusZ = parts.join("\0") + "\0";

    const prioritized = prioritizeDirtyStatusPaths(statusZ, 500);
    assert.equal(prioritized.workingTreeTotal, 602);
    assert.equal(prioritized.trackedCount, 2);
    assert.equal(prioritized.untrackedCount, 600);
    assert.equal(prioritized.entries.length, 500);
    assert.equal(prioritized.entries[0].path, "tracked-a.ts");
    assert.equal(prioritized.entries[0].tracked, true);
    assert.equal(prioritized.entries[1].path, "tracked-b.ts");
    assert.equal(prioritized.entries[1].tracked, true);

    const env = createTempRepo();
    try {
      const tracked = path.join(env.repo, "tracked.txt");
      const largeFile = path.join(env.repo, "big.bin");
      fs.writeFileSync(tracked, "v1\n", "utf8");
      fs.writeFileSync(largeFile, "x".repeat(200_000), "utf8");
      git(env.repo, ["add", "tracked.txt", "big.bin"]);
      git(env.repo, ["commit", "-m", "add tracked and big"]);

      for (let i = 0; i < 120; i++) {
        fs.writeFileSync(path.join(env.repo, `u-${i}.tmp`), `u${i}`, "utf8");
      }
      fs.writeFileSync(tracked, "v2\n", "utf8");
      const v1 = await computeRepoVersion(env.repo);
      assert.ok(v1);

      // Content edit to tracked file with identical length must change version
      fs.writeFileSync(tracked, "v3\n", "utf8");
      const v2 = await computeRepoVersion(env.repo);
      assert.ok(v2);
      assert.equal(hasRepoVersionChanged(v1, v2), true);

      // Large (>64KB) file edit falls back to size+mtimeMs stat stamp and changes version
      await sleep(30);
      fs.writeFileSync(largeFile, "y".repeat(200_005), "utf8");
      const v3 = await computeRepoVersion(env.repo);
      assert.ok(v3);
      assert.equal(hasRepoVersionChanged(v2, v3), true);
    } finally {
      env.cleanup();
    }
  });

  it("backs off MCP fallback polling interval cleanly from 2.5s to 5s to 8s cap (Task 3.4)", () => {
    assert.deepEqual([...POLL_BACKOFF_SCHEDULE_MS], [2500, 2500, 2500, 5000, 5000, 8000]);
    assert.equal(computeNextPollIntervalMs(0), 2500);
    assert.equal(computeNextPollIntervalMs(2), 2500);
    assert.equal(computeNextPollIntervalMs(3), 5000);
    assert.equal(computeNextPollIntervalMs(4), 5000);
    assert.equal(computeNextPollIntervalMs(5), 8000);
    assert.equal(computeNextPollIntervalMs(99), 8000);
    assert.equal(computeNextPollIntervalMs(-5), 2500);
  });
});
