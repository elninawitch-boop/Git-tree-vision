import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import {
  GitWorkbenchEngine,
  GIT_ACTION_NAMES,
  buildTerminalLaunch,
  getSharedDataDirLocatorPath,
  isEphemeralDataDir,
  parseDataDir,
  parseExplicitDataDir,
  recordSharedDataDir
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

function createTempEnv({ initRepo = true, withInitialCommit = true } = {}) {
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_BASE, "gtv-"));
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  if (initRepo) {
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.name", "Test User"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    if (withInitialCommit) {
      fs.writeFileSync(path.join(repo, "a.txt"), "a1\n", "utf8");
      fs.writeFileSync(path.join(repo, "b.txt"), "b1\n", "utf8");
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-m", "initial commit"]);
    }
  }

  const engine = new GitWorkbenchEngine(dataDir);
  return {
    root,
    repo,
    dataDir,
    engine,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

function revParse(repo, ref) {
  return git(repo, ["rev-parse", ref]).trim();
}

function statusPorcelain(repo) {
  return git(repo, ["status", "--porcelain=v1"]);
}

function commitFiles(repo, ref = "HEAD") {
  return git(repo, ["show", "--pretty=format:", "--name-only", ref])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

describe("P2-1 partial commit", () => {
  it("commits only selected files and preserves previously staged file", async () => {
    const env = createTempEnv();
    try {
      fs.writeFileSync(path.join(env.repo, "a.txt"), "a2-staged\n", "utf8");
      git(env.repo, ["add", "a.txt"]);
      fs.writeFileSync(path.join(env.repo, "b.txt"), "b2-unstaged\n", "utf8");
      fs.writeFileSync(path.join(env.repo, "c.txt"), "c1-untracked\n", "utf8");

      const res = await env.engine.runGitAction({
        path: env.repo,
        action: "commit",
        message: "partial commit b and c",
        files: ["b.txt", "c.txt"],
        stageAll: false
      });

      assert.equal(res.payload.ok, true);
      assert.deepEqual(commitFiles(env.repo, "HEAD"), ["b.txt", "c.txt"]);
      const status = statusPorcelain(env.repo);
      assert.match(status, /^M  a\.txt$/m);
    } finally {
      env.cleanup();
    }
  });

  it("restores staged index when selected file has no changes", async () => {
    const env = createTempEnv();
    try {
      fs.writeFileSync(path.join(env.repo, "a.txt"), "a2-staged\n", "utf8");
      git(env.repo, ["add", "a.txt"]);

      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "commit",
          message: "should fail empty selection",
          files: ["b.txt"],
          stageAll: false
        })
      );

      const status = statusPorcelain(env.repo);
      assert.match(status, /^M  a\.txt$/m);
    } finally {
      env.cleanup();
    }
  });

  it("restores staged index when pre-commit hook fails", async () => {
    const env = createTempEnv();
    try {
      const hookPath = path.join(env.repo, ".git", "hooks", "pre-commit");
      fs.mkdirSync(path.dirname(hookPath), { recursive: true });
      fs.writeFileSync(hookPath, "#!/bin/sh\necho 'hook blocked' >&2\nexit 1\n", { mode: 0o755 });

      fs.writeFileSync(path.join(env.repo, "a.txt"), "a2-staged\n", "utf8");
      git(env.repo, ["add", "a.txt"]);
      fs.writeFileSync(path.join(env.repo, "b.txt"), "b2-unstaged\n", "utf8");

      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "commit",
          message: "hook should fail",
          files: ["b.txt"],
          stageAll: false
        })
      );

      const status = statusPorcelain(env.repo);
      assert.match(status, /^M  a\.txt$/m);
    } finally {
      env.cleanup();
    }
  });

  it("handles initial commit (no HEAD) with partial file selection", async () => {
    const env = createTempEnv({ withInitialCommit: false });
    try {
      fs.writeFileSync(path.join(env.repo, "x.txt"), "x1\n", "utf8");
      fs.writeFileSync(path.join(env.repo, "y.txt"), "y1\n", "utf8");

      const res = await env.engine.runGitAction({
        path: env.repo,
        action: "commit",
        message: "root partial commit",
        files: ["x.txt"],
        stageAll: false
      });

      assert.equal(res.payload.ok, true);
      assert.deepEqual(commitFiles(env.repo, "HEAD"), ["x.txt"]);
      const status = statusPorcelain(env.repo);
      assert.match(status, /^\?\? y\.txt$/m);
    } finally {
      env.cleanup();
    }
  });
});

describe("P2-3 destructive and branch operations", () => {
  it("supports merge fast-forward, --no-ff, conflict abort, and rejects continue while conflicted", async () => {
    const env = createTempEnv();
    try {
      // Fast-forward merge
      git(env.repo, ["checkout", "-b", "ff-branch"]);
      fs.writeFileSync(path.join(env.repo, "ff.txt"), "ff\n", "utf8");
      git(env.repo, ["add", "ff.txt"]);
      git(env.repo, ["commit", "-m", "ff commit"]);
      const ffSha = revParse(env.repo, "ff-branch");
      git(env.repo, ["checkout", "main"]);

      const ffRes = await env.engine.runGitAction({
        path: env.repo,
        action: "merge",
        target: "ff-branch",
        noFf: false
      });
      assert.equal(ffRes.payload.ok, true);
      assert.equal(revParse(env.repo, "HEAD"), ffSha);
      assert.equal(git(env.repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ").length, 2);

      // --no-ff merge
      git(env.repo, ["checkout", "-b", "noff-branch"]);
      fs.writeFileSync(path.join(env.repo, "noff.txt"), "noff\n", "utf8");
      git(env.repo, ["add", "noff.txt"]);
      git(env.repo, ["commit", "-m", "noff commit"]);
      git(env.repo, ["checkout", "main"]);

      const noFfRes = await env.engine.runGitAction({
        path: env.repo,
        action: "merge",
        target: "noff-branch",
        noFf: true
      });
      assert.equal(noFfRes.payload.ok, true);
      assert.equal(git(env.repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ").length, 3);

      // Conflict merge -> continue fails -> abort restores clean tree
      git(env.repo, ["checkout", "-b", "conflict-merge"]);
      fs.writeFileSync(path.join(env.repo, "a.txt"), "from branch\n", "utf8");
      git(env.repo, ["add", "a.txt"]);
      git(env.repo, ["commit", "-m", "branch edit a"]);
      git(env.repo, ["checkout", "main"]);
      fs.writeFileSync(path.join(env.repo, "a.txt"), "from main\n", "utf8");
      git(env.repo, ["add", "a.txt"]);
      git(env.repo, ["commit", "-m", "main edit a"]);

      const conflictRes = await env.engine.runGitAction({
        path: env.repo,
        action: "merge",
        target: "conflict-merge"
      });
      assert.equal(conflictRes.payload.ok, false);
      assert.equal(conflictRes.payload.conflict, true);
      assert.equal(conflictRes.payload.inProgress?.kind, "merge");

      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "continue_in_progress"
        })
      );

      const abortRes = await env.engine.runGitAction({
        path: env.repo,
        action: "abort_in_progress"
      });
      assert.equal(abortRes.payload.ok, true);
      assert.equal(statusPorcelain(env.repo).trim(), "");
    } finally {
      env.cleanup();
    }
  });

  it("supports clean rebase, undo_canvas_action, and conflict abort", async () => {
    const env = createTempEnv();
    try {
      git(env.repo, ["checkout", "-b", "feat"]);
      fs.writeFileSync(path.join(env.repo, "feat.txt"), "feat\n", "utf8");
      git(env.repo, ["add", "feat.txt"]);
      git(env.repo, ["commit", "-m", "feat commit"]);
      const preRebaseSha = revParse(env.repo, "feat");

      git(env.repo, ["checkout", "main"]);
      fs.writeFileSync(path.join(env.repo, "main.txt"), "main\n", "utf8");
      git(env.repo, ["add", "main.txt"]);
      git(env.repo, ["commit", "-m", "main commit"]);

      git(env.repo, ["checkout", "feat"]);
      const rebaseRes = await env.engine.runGitAction({
        path: env.repo,
        action: "rebase",
        target: "feat",
        startPoint: "main"
      });
      assert.equal(rebaseRes.payload.ok, true);
      assert.notEqual(revParse(env.repo, "feat"), preRebaseSha);

      const undoRes = await env.engine.runGitAction({
        path: env.repo,
        action: "undo_canvas_action"
      });
      assert.equal(undoRes.payload.ok, true);
      assert.equal(revParse(env.repo, "feat"), preRebaseSha);

      // Rebase conflict -> abort
      git(env.repo, ["checkout", "-b", "feat-conflict", preRebaseSha]);
      fs.writeFileSync(path.join(env.repo, "a.txt"), "feat conflict\n", "utf8");
      git(env.repo, ["add", "a.txt"]);
      git(env.repo, ["commit", "-m", "feat edit a"]);

      git(env.repo, ["checkout", "main"]);
      fs.writeFileSync(path.join(env.repo, "a.txt"), "main conflict\n", "utf8");
      git(env.repo, ["add", "a.txt"]);
      git(env.repo, ["commit", "-m", "main edit a"]);

      git(env.repo, ["checkout", "feat-conflict"]);
      const conflictRes = await env.engine.runGitAction({
        path: env.repo,
        action: "rebase",
        target: "feat-conflict",
        startPoint: "main"
      });
      assert.equal(conflictRes.payload.ok, false);
      assert.equal(conflictRes.payload.conflict, true);
      assert.equal(conflictRes.payload.inProgress?.kind, "rebase");

      const abortRes = await env.engine.runGitAction({
        path: env.repo,
        action: "abort_in_progress"
      });
      assert.equal(abortRes.payload.ok, true);
      assert.equal(statusPorcelain(env.repo).trim(), "");
    } finally {
      env.cleanup();
    }
  });

  it("cherry_pick rejects ancestor commit and aborts on conflict", async () => {
    const env = createTempEnv();
    try {
      const headSha = revParse(env.repo, "HEAD");
      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "cherry_pick",
          target: headSha
        })
      );

      git(env.repo, ["checkout", "-b", "side"]);
      fs.writeFileSync(path.join(env.repo, "a.txt"), "side edit\n", "utf8");
      git(env.repo, ["add", "a.txt"]);
      git(env.repo, ["commit", "-m", "side edit a"]);
      const sideSha = revParse(env.repo, "HEAD");

      git(env.repo, ["checkout", "main"]);
      fs.writeFileSync(path.join(env.repo, "a.txt"), "main edit\n", "utf8");
      git(env.repo, ["add", "a.txt"]);
      git(env.repo, ["commit", "-m", "main edit a"]);

      const conflictRes = await env.engine.runGitAction({
        path: env.repo,
        action: "cherry_pick",
        target: sideSha
      });
      assert.equal(conflictRes.payload.ok, false);
      assert.equal(conflictRes.payload.conflict, true);
      assert.equal(conflictRes.payload.inProgress?.kind, "cherry-pick");

      const abortRes = await env.engine.runGitAction({
        path: env.repo,
        action: "abort_in_progress"
      });
      assert.equal(abortRes.payload.ok, true);
      assert.equal(statusPorcelain(env.repo).trim(), "");
    } finally {
      env.cleanup();
    }
  });

  it("move_branch refuses dirty worktree on current branch and supports undo when clean", async () => {
    const env = createTempEnv();
    try {
      const firstSha = revParse(env.repo, "HEAD");
      fs.writeFileSync(path.join(env.repo, "a.txt"), "a2\n", "utf8");
      git(env.repo, ["add", "a.txt"]);
      git(env.repo, ["commit", "-m", "second commit"]);
      const secondSha = revParse(env.repo, "HEAD");

      // Dirty worktree -> refuse
      fs.writeFileSync(path.join(env.repo, "b.txt"), "dirty\n", "utf8");
      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "move_branch",
          target: "main",
          startPoint: firstSha
        })
      );
      assert.equal(revParse(env.repo, "main"), secondSha);

      // Clean worktree -> move and undo
      git(env.repo, ["checkout", "--", "b.txt"]);
      const moveRes = await env.engine.runGitAction({
        path: env.repo,
        action: "move_branch",
        target: "main",
        startPoint: firstSha
      });
      assert.equal(moveRes.payload.ok, true);
      assert.equal(revParse(env.repo, "main"), firstSha);

      const undoRes = await env.engine.runGitAction({
        path: env.repo,
        action: "undo_canvas_action"
      });
      assert.equal(undoRes.payload.ok, true);
      assert.equal(revParse(env.repo, "main"), secondSha);
    } finally {
      env.cleanup();
    }
  });

  it("delete_branch protects current and unmerged branches unless forced", async () => {
    const env = createTempEnv();
    try {
      // Cannot delete current branch
      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "delete_branch",
          target: "main"
        })
      );

      git(env.repo, ["checkout", "-b", "unmerged"]);
      fs.writeFileSync(path.join(env.repo, "u.txt"), "unmerged\n", "utf8");
      git(env.repo, ["add", "u.txt"]);
      git(env.repo, ["commit", "-m", "unmerged commit"]);
      git(env.repo, ["checkout", "main"]);

      // Cannot delete unmerged without force
      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "delete_branch",
          target: "unmerged"
        })
      );

      // Deletes with force: true
      const delRes = await env.engine.runGitAction({
        path: env.repo,
        action: "delete_branch",
        target: "unmerged",
        force: true
      });
      assert.equal(delRes.payload.ok, true);
      const branches = git(env.repo, ["branch", "--list", "unmerged"]).trim();
      assert.equal(branches, "");
    } finally {
      env.cleanup();
    }
  });
});

describe("P1-2 run_terminal_command removed", () => {
  it("excludes run_terminal_command from GIT_ACTION_NAMES and rejects execution", async () => {
    assert.equal(GIT_ACTION_NAMES.includes("run_terminal_command"), false);
    const env = createTempEnv();
    try {
      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "run_terminal_command",
          command: "echo should-not-run"
        })
      );
    } finally {
      env.cleanup();
    }
  });
});

describe("P2-2 token handling", () => {
  it("stores default save_token in session memory only", async () => {
    const prevEnvToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    const env = createTempEnv({ initRepo: false });
    try {
      const token = "ghp_session_only_test_token_12345";
      const res = await env.engine.remoteGitHubOp({ op: "save_token", token });
      assert.equal(res.payload.ok, true);
      assert.equal(res.payload.persisted, false);
      assert.equal(res.payload.tokenSource, "session");
      assert.equal(res.payload.hasGithubToken, true);
      assert.equal(env.engine.getStateSnapshot().githubToken, undefined);
      assert.equal(fs.existsSync(env.engine.secretsFile), false);
      if (fs.existsSync(env.engine.stateFile)) {
        const stateRaw = fs.readFileSync(env.engine.stateFile, "utf8");
        assert.equal(stateRaw.includes(token), false);
      }
    } finally {
      if (prevEnvToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevEnvToken;
      env.cleanup();
    }
  });

  it("persists token to secrets.json when persist is true, never state.json", async () => {
    const prevEnvToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    const env = createTempEnv({ initRepo: false });
    try {
      const token = "ghp_persisted_secret_token_67890";
      const res = await env.engine.remoteGitHubOp({ op: "save_token", token, persist: true });
      assert.equal(res.payload.ok, true);
      assert.equal(res.payload.persisted, true);
      assert.equal(res.payload.tokenSource, "secrets");
      assert.equal(fs.existsSync(env.engine.secretsFile), true);
      assert.equal(fs.readFileSync(env.engine.secretsFile, "utf8").includes(token), true);
      if (fs.existsSync(env.engine.stateFile)) {
        assert.equal(fs.readFileSync(env.engine.stateFile, "utf8").includes(token), false);
      }

      const reloaded = new GitWorkbenchEngine(env.dataDir);
      const bundle = await reloaded.getInitialBundle();
      assert.equal(bundle.hasGithubToken, true);
      assert.equal(reloaded.getStateSnapshot().githubToken, undefined);
      if (fs.existsSync(reloaded.stateFile)) {
        assert.equal(fs.readFileSync(reloaded.stateFile, "utf8").includes(token), false);
      }
    } finally {
      if (prevEnvToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevEnvToken;
      env.cleanup();
    }
  });

  it("scrubs legacy githubToken from state.json into memory without creating secrets.json", async () => {
    const prevEnvToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    const env = createTempEnv({ initRepo: false });
    try {
      const legacyToken = "ghp_legacy_state_token_abcde";
      fs.writeFileSync(
        path.join(env.dataDir, "state.json"),
        JSON.stringify({
          activeMode: "remote",
          recentPaths: [],
          activeRemote: "GIS-Info/web-git-graph",
          recentRemotes: ["GIS-Info/web-git-graph"],
          githubToken: legacyToken,
          repoIdMap: {},
          canvasUndoMap: {}
        }),
        "utf8"
      );

      const migrated = new GitWorkbenchEngine(env.dataDir);
      assert.equal(migrated.getStateSnapshot().githubToken, undefined);
      assert.equal(fs.existsSync(migrated.secretsFile), false);
      const stateAfter = fs.readFileSync(migrated.stateFile, "utf8");
      assert.equal(stateAfter.includes(legacyToken), false);
      const bundle = await migrated.getInitialBundle();
      assert.equal(bundle.hasGithubToken, true);
    } finally {
      if (prevEnvToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevEnvToken;
      env.cleanup();
    }
  });

  it("deletes secrets.json when clearing token", async () => {
    const prevEnvToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    const env = createTempEnv({ initRepo: false });
    try {
      await env.engine.remoteGitHubOp({ op: "save_token", token: "ghp_to_clear_99999", persist: true });
      assert.equal(fs.existsSync(env.engine.secretsFile), true);

      const cleared = await env.engine.remoteGitHubOp({ op: "save_token", token: "" });
      assert.equal(cleared.payload.ok, true);
      assert.equal(cleared.payload.persisted, false);
      assert.equal(fs.existsSync(env.engine.secretsFile), false);
    } finally {
      if (prevEnvToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevEnvToken;
      env.cleanup();
    }
  });

  it("reads GITHUB_TOKEN env var without writing secrets.json", async () => {
    const prevEnvToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_env_var_token_54321";
    const env = createTempEnv({ initRepo: false });
    try {
      const bundle = await env.engine.getInitialBundle();
      assert.equal(bundle.hasGithubToken, true);
      assert.equal(fs.existsSync(env.engine.secretsFile), false);
    } finally {
      if (prevEnvToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevEnvToken;
      env.cleanup();
    }
  });
});

describe("P3-3 localGraphOp repoPath fallback", () => {
  it("resolves history via repoPath when repositoryId is unknown", async () => {
    const env = createTempEnv();
    try {
      const res = await env.engine.localGraphOp({
        op: "history",
        repositoryId: "repo_unknown_id",
        repoPath: env.repo
      });
      assert.ok(res.data);
      const commits = res.data.commits ?? res.data.entries ?? [];
      assert.ok(Array.isArray(commits) && commits.length >= 1);
    } finally {
      env.cleanup();
    }
  });
});

describe("Task 1.1 undo_canvas_action tip verification", () => {
  it("rejects undo after external commit on merged branch (before dirty check)", async () => {
    const env = createTempEnv();
    try {
      git(env.repo, ["checkout", "-b", "feat-ext"]);
      fs.writeFileSync(path.join(env.repo, "feat-ext.txt"), "feat\n", "utf8");
      git(env.repo, ["add", "feat-ext.txt"]);
      git(env.repo, ["commit", "-m", "feat-ext commit"]);
      git(env.repo, ["checkout", "main"]);

      await env.engine.runGitAction({
        path: env.repo,
        action: "merge",
        target: "feat-ext",
        noFf: true
      });

      // Add a new commit on top of the merge
      fs.writeFileSync(path.join(env.repo, "after.txt"), "after\n", "utf8");
      git(env.repo, ["add", "after.txt"]);
      git(env.repo, ["commit", "-m", "commit after merge"]);
      const tipAfterExternal = revParse(env.repo, "main");

      // Also dirty a tracked file to prove tip check runs before ensureCleanWorktree
      fs.writeFileSync(path.join(env.repo, "a.txt"), "dirty-after\n", "utf8");

      await assert.rejects(
        () =>
          env.engine.runGitAction({
            path: env.repo,
            action: "undo_canvas_action"
          }),
        /又有新提交/
      );
      assert.equal(revParse(env.repo, "main"), tipAfterExternal);
    } finally {
      env.cleanup();
    }
  });

  it("undoes a normal merge and restores pre-merge SHA", async () => {
    const env = createTempEnv();
    try {
      const preMergeSha = revParse(env.repo, "main");
      git(env.repo, ["checkout", "-b", "feat-normal"]);
      fs.writeFileSync(path.join(env.repo, "feat-normal.txt"), "feat\n", "utf8");
      git(env.repo, ["add", "feat-normal.txt"]);
      git(env.repo, ["commit", "-m", "feat-normal commit"]);
      git(env.repo, ["checkout", "main"]);

      await env.engine.runGitAction({
        path: env.repo,
        action: "merge",
        target: "feat-normal",
        noFf: true
      });
      assert.notEqual(revParse(env.repo, "main"), preMergeSha);

      const undoRes = await env.engine.runGitAction({
        path: env.repo,
        action: "undo_canvas_action"
      });
      assert.equal(undoRes.payload.ok, true);
      assert.equal(revParse(env.repo, "main"), preMergeSha);
    } finally {
      env.cleanup();
    }
  });

  it("undoes two consecutive merges sequentially", async () => {
    const env = createTempEnv();
    try {
      const initialSha = revParse(env.repo, "main");

      git(env.repo, ["checkout", "-b", "feat-1"]);
      fs.writeFileSync(path.join(env.repo, "f1.txt"), "1\n", "utf8");
      git(env.repo, ["add", "f1.txt"]);
      git(env.repo, ["commit", "-m", "feat 1"]);

      git(env.repo, ["checkout", "-b", "feat-2", initialSha]);
      fs.writeFileSync(path.join(env.repo, "f2.txt"), "2\n", "utf8");
      git(env.repo, ["add", "f2.txt"]);
      git(env.repo, ["commit", "-m", "feat 2"]);

      git(env.repo, ["checkout", "main"]);
      await env.engine.runGitAction({ path: env.repo, action: "merge", target: "feat-1", noFf: true });
      const afterFirstMergeSha = revParse(env.repo, "main");

      await env.engine.runGitAction({ path: env.repo, action: "merge", target: "feat-2", noFf: true });
      const afterSecondMergeSha = revParse(env.repo, "main");
      assert.notEqual(afterSecondMergeSha, afterFirstMergeSha);

      await env.engine.runGitAction({ path: env.repo, action: "undo_canvas_action" });
      assert.equal(revParse(env.repo, "main"), afterFirstMergeSha);

      await env.engine.runGitAction({ path: env.repo, action: "undo_canvas_action" });
      assert.equal(revParse(env.repo, "main"), initialSha);
    } finally {
      env.cleanup();
    }
  });

  it("rejects undo when a non-current moved branch gained a new commit", async () => {
    const env = createTempEnv();
    try {
      const firstSha = revParse(env.repo, "main");
      git(env.repo, ["checkout", "-b", "side-move"]);
      fs.writeFileSync(path.join(env.repo, "s1.txt"), "s1\n", "utf8");
      git(env.repo, ["add", "s1.txt"]);
      git(env.repo, ["commit", "-m", "side 1"]);
      git(env.repo, ["checkout", "main"]);

      await env.engine.runGitAction({
        path: env.repo,
        action: "move_branch",
        target: "side-move",
        startPoint: firstSha
      });

      git(env.repo, ["checkout", "side-move"]);
      fs.writeFileSync(path.join(env.repo, "s2.txt"), "s2\n", "utf8");
      git(env.repo, ["add", "s2.txt"]);
      git(env.repo, ["commit", "-m", "side new commit"]);
      const sideNewSha = revParse(env.repo, "side-move");
      git(env.repo, ["checkout", "main"]);

      await assert.rejects(
        () =>
          env.engine.runGitAction({
            path: env.repo,
            action: "undo_canvas_action"
          }),
        /又有新提交/
      );
      assert.equal(revParse(env.repo, "side-move"), sideNewSha);
    } finally {
      env.cleanup();
    }
  });

  it("rejects undo with clear error when moved branch was deleted", async () => {
    const env = createTempEnv();
    try {
      const firstSha = revParse(env.repo, "main");
      git(env.repo, ["checkout", "-b", "ephemeral"]);
      fs.writeFileSync(path.join(env.repo, "e1.txt"), "e1\n", "utf8");
      git(env.repo, ["add", "e1.txt"]);
      git(env.repo, ["commit", "-m", "ephemeral 1"]);
      git(env.repo, ["checkout", "main"]);

      await env.engine.runGitAction({
        path: env.repo,
        action: "move_branch",
        target: "ephemeral",
        startPoint: firstSha
      });

      git(env.repo, ["branch", "-D", "ephemeral"]);

      await assert.rejects(
        () =>
          env.engine.runGitAction({
            path: env.repo,
            action: "undo_canvas_action"
          }),
        /不存在|重命名/
      );
    } finally {
      env.cleanup();
    }
  });

  it("rejects legacy undo entries missing resultSha without modifying branch", async () => {
    const env = createTempEnv();
    try {
      const firstSha = revParse(env.repo, "main");
      fs.writeFileSync(path.join(env.repo, "b.txt"), "b2\n", "utf8");
      git(env.repo, ["add", "b.txt"]);
      git(env.repo, ["commit", "-m", "second"]);
      const secondSha = revParse(env.repo, "main");

      const inspected = await env.engine.inspectLocalPath(env.repo);
      assert.ok(inspected.repoId);
      const snapshot = env.engine.getStateSnapshot();
      snapshot.canvasUndoMap[inspected.repoId] = [
        {
          id: "legacy_1",
          label: "旧版撤销记录",
          action: "merge",
          prevBranch: "main",
          prevDetached: false,
          prevHeadSha: firstSha,
          movedBranch: "main",
          prevBranchSha: firstSha,
          createdAt: Date.now()
        }
      ];
      fs.writeFileSync(path.join(env.dataDir, "state.json"), JSON.stringify(snapshot, null, 2), "utf8");

      const reloaded = new GitWorkbenchEngine(env.dataDir);
      await assert.rejects(
        () =>
          reloaded.runGitAction({
            path: env.repo,
            action: "undo_canvas_action"
          }),
        /resultSha|旧版本/
      );
      assert.equal(revParse(env.repo, "main"), secondSha);
    } finally {
      env.cleanup();
    }
  });
});

describe("Task 1.2 state.json cross-process write protection", () => {
  it("merges concurrent-style writes from two engine instances without losing recentPaths or repoIdMap", async () => {
    const envA = createTempEnv();
    const envB = createTempEnv();
    try {
      const sharedDataDir = path.join(envA.root, "shared-data");
      fs.mkdirSync(sharedDataDir, { recursive: true });

      const engineA = new GitWorkbenchEngine(sharedDataDir);
      const engineB = new GitWorkbenchEngine(sharedDataDir);

      const resA = await engineA.inspectLocalPath(envA.repo);
      const resB = await engineB.inspectLocalPath(envB.repo);

      assert.ok(resA.repoId && resB.repoId);
      const onDisk = JSON.parse(fs.readFileSync(path.join(sharedDataDir, "state.json"), "utf8"));
      assert.ok(onDisk.recentPaths.includes(resA.resolvedPath));
      assert.ok(onDisk.recentPaths.includes(resB.resolvedPath));
      assert.equal(onDisk.repoIdMap[resA.repoId], resA.resolvedPath);
      assert.equal(onDisk.repoIdMap[resB.repoId], resB.resolvedPath);
      assert.equal(onDisk.githubToken, undefined);
      assert.equal(fs.existsSync(engineA.stateLockFile), false);
    } finally {
      envA.cleanup();
      envB.cleanup();
    }
  });

  it("takes over a stale state.json.lock older than 5 seconds", async () => {
    const env = createTempEnv();
    try {
      fs.mkdirSync(env.dataDir, { recursive: true });
      fs.writeFileSync(
        env.engine.stateLockFile,
        JSON.stringify({ pid: 999999, createdAt: Date.now() - 10_000 }),
        "utf8"
      );

      const res = await env.engine.inspectLocalPath(env.repo);
      assert.ok(res.repoId);

      const onDisk = JSON.parse(fs.readFileSync(env.engine.stateFile, "utf8"));
      assert.ok(onDisk.recentPaths.includes(res.resolvedPath));
      assert.equal(onDisk.repoIdMap[res.repoId], res.resolvedPath);
      assert.equal(fs.existsSync(env.engine.stateLockFile), false);
    } finally {
      env.cleanup();
    }
  });

  it("serializes concurrent cross-process writes via spawn without corrupting state.json", async () => {
    const env1 = createTempEnv();
    const env2 = createTempEnv();
    const env3 = createTempEnv();
    try {
      const sharedDataDir = path.join(env1.root, "shared-xproc");
      fs.mkdirSync(sharedDataDir, { recursive: true });
      const moduleUrl = pathToFileURL(path.resolve(process.cwd(), ".tmp-test", "git-actions.mjs")).href;

      const childScript = [
        'import { GitWorkbenchEngine } from "' + moduleUrl + '";',
        "const engine = new GitWorkbenchEngine(process.env.GTV_CHILD_DATADIR);",
        "await engine.inspectLocalPath(process.env.GTV_CHILD_REPO);"
      ].join("\n");

      const runChild = (repoDir) =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
            env: {
              ...process.env,
              GTV_CHILD_DATADIR: sharedDataDir,
              GTV_CHILD_REPO: repoDir
            },
            stdio: ["ignore", "pipe", "pipe"]
          });
          let stderr = "";
          child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
          });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`child exited ${code}: ${stderr}`));
          });
        });

      const parentEngine = new GitWorkbenchEngine(sharedDataDir);
      await Promise.all([runChild(env1.repo), runChild(env2.repo), parentEngine.inspectLocalPath(env3.repo)]);

      const onDisk = JSON.parse(fs.readFileSync(path.join(sharedDataDir, "state.json"), "utf8"));
      assert.equal(onDisk.githubToken, undefined);
      assert.equal(Object.keys(onDisk.repoIdMap).length, 3);
      assert.ok(onDisk.recentPaths.includes(path.resolve(env1.repo)));
      assert.ok(onDisk.recentPaths.includes(path.resolve(env2.repo)));
      assert.ok(onDisk.recentPaths.includes(path.resolve(env3.repo)));
      assert.equal(fs.existsSync(parentEngine.stateLockFile), false);
    } finally {
      env1.cleanup();
      env2.cleanup();
      env3.cleanup();
    }
  });
});

describe("state.json lock ownership and timeout diagnostics", () => {
  it("releases its own lock but never unlinks a lock replaced by another owner", () => {
    const env = createTempEnv();
    try {
      env.engine.withStateLock(() => {
        assert.equal(fs.existsSync(env.engine.stateLockFile), true);
      });
      assert.equal(fs.existsSync(env.engine.stateLockFile), false);

      const foreign = JSON.stringify({ token: "other-owner", pid: 12345, createdAt: Date.now() });
      env.engine.withStateLock(() => {
        // Simulate another process having taken over/replaced the lock file.
        fs.writeFileSync(env.engine.stateLockFile, foreign, "utf8");
      });
      assert.equal(fs.readFileSync(env.engine.stateLockFile, "utf8"), foreign);
      fs.rmSync(env.engine.stateLockFile, { force: true });
    } finally {
      env.cleanup();
    }
  });

  it("re-checks stale lock content before unlinking so a freshly replaced lock is not removed", async () => {
    const env = createTempEnv();
    try {
      fs.writeFileSync(
        env.engine.stateLockFile,
        JSON.stringify({ token: "old-owner", pid: 999999, createdAt: Date.now() - 60_000 }),
        "utf8"
      );
      const freshContent = JSON.stringify({ token: "new-owner", pid: 12345, createdAt: Date.now() });
      const origRead = env.engine.readStateLockSnapshot.bind(env.engine);
      let readCalls = 0;
      env.engine.readStateLockSnapshot = (now) => {
        readCalls++;
        if (readCalls === 1) {
          const snap = origRead(now);
          // Between the stale check and the unlink, another process replaces the lock with a fresh one.
          fs.writeFileSync(env.engine.stateLockFile, freshContent, "utf8");
          return snap;
        }
        if (readCalls === 2) {
          // The fresh owner is still alive at this point; only now does it finish and release its lock.
          assert.equal(fs.readFileSync(env.engine.stateLockFile, "utf8"), freshContent);
          fs.rmSync(env.engine.stateLockFile, { force: true });
        }
        return origRead(now);
      };

      let entered = false;
      env.engine.withStateLock(() => {
        entered = true;
      });
      assert.equal(entered, true);
      // If the fresh lock had been wrongly deleted, openSync would have succeeded immediately and readCalls stayed 1.
      assert.ok(readCalls >= 2, `expected to contend on the fresh lock (readCalls=${readCalls})`);
      assert.equal(fs.existsSync(env.engine.stateLockFile), false);
    } finally {
      env.cleanup();
    }
  });

  it("logs state persistence failure to stderr and still persists on a later save", async (t) => {
    const env = createTempEnv();
    const written = [];
    t.mock.method(process.stderr, "write", (chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await env.engine.inspectLocalPath(env.repo);
      const origWithLock = env.engine.withStateLock.bind(env.engine);
      env.engine.withStateLock = () => {
        throw new Error("Timed out waiting for state.json lock");
      };

      env.engine.state.recentPaths = [...env.engine.state.recentPaths, "Z:/unsaved-marker"];
      assert.doesNotThrow(() => env.engine.saveState());
      const logText = written.join("");
      assert.ok(logText.includes("state.json") && logText.includes("Timed out"), `unexpected stderr: ${logText}`);
      const duringFailure = JSON.parse(fs.readFileSync(env.engine.stateFile, "utf8"));
      assert.equal(duringFailure.recentPaths.includes("Z:/unsaved-marker"), false);

      // Restore lock behavior: lastSavedStateJson was not updated on failure, so next save retries.
      env.engine.withStateLock = origWithLock;
      env.engine.saveState();
      const recovered = JSON.parse(fs.readFileSync(env.engine.stateFile, "utf8"));
      assert.ok(recovered.recentPaths.includes("Z:/unsaved-marker"));
    } finally {
      env.cleanup();
    }
  });
});

describe("Task 1.3 buildTerminalLaunch", () => {
  const trickyPath = "C:\\Users\\测试 & %TEMP% !var!\\My Repo";

  it("launches powershell.exe directly with cwd and no cmd.exe or Set-Location when wt.exe is absent", () => {
    const spec = buildTerminalLaunch("win32", trickyPath, { hasWt: false });
    assert.equal(spec.cmd, "powershell.exe");
    assert.deepEqual(spec.args, ["-NoExit"]);
    assert.equal(spec.options.cwd, trickyPath);
    assert.equal(spec.options.detached, true);
    assert.equal(spec.options.stdio, "ignore");
    assert.equal("windowsHide" in spec.options, false);
  });

  it("uses wt.exe -d workDir when Windows Terminal is available", () => {
    const spec = buildTerminalLaunch("win32", trickyPath, { hasWt: true });
    assert.equal(spec.cmd, "wt.exe");
    assert.deepEqual(spec.args, ["-d", trickyPath, "powershell.exe", "-NoExit"]);
    assert.equal(spec.options.cwd, trickyPath);
  });

  it("builds expected specs for macOS and Linux terminal emulators", () => {
    const macSpec = buildTerminalLaunch("darwin", "/tmp/测试 & repo");
    assert.equal(macSpec.cmd, "open");
    assert.deepEqual(macSpec.args, ["-a", "Terminal", "/tmp/测试 & repo"]);
    assert.equal(macSpec.options.cwd, "/tmp/测试 & repo");

    const gnomeSpec = buildTerminalLaunch("linux", "/tmp/repo", { linuxCmd: "gnome-terminal" });
    assert.equal(gnomeSpec.cmd, "gnome-terminal");
    assert.deepEqual(gnomeSpec.args, ["--working-directory", "/tmp/repo"]);

    const konsoleSpec = buildTerminalLaunch("linux", "/tmp/repo", { linuxCmd: "konsole" });
    assert.equal(konsoleSpec.cmd, "konsole");
    assert.deepEqual(konsoleSpec.args, ["--workdir", "/tmp/repo"]);

    const xtermSpec = buildTerminalLaunch("linux", "/tmp/repo", { linuxCmd: "xterm" });
    assert.equal(xtermSpec.cmd, "xterm");
    assert.deepEqual(xtermSpec.args, []);
    assert.equal(xtermSpec.options.cwd, "/tmp/repo");

    const defaultLinuxSpec = buildTerminalLaunch("linux", "/tmp/repo");
    assert.equal(defaultLinuxSpec.cmd, "x-terminal-emulator");
    assert.deepEqual(defaultLinuxSpec.args, []);
  });
});

describe("Shared data directory discovery & live sync", () => {
  it("records locator JSON and resolves shared dataDir with explicit/env precedence", () => {
    const root = fs.mkdtempSync(path.join(TMP_BASE, "gtv-shared-loc-"));
    try {
      const locatorPath = path.join(root, "locator", "data-dir.json");
      const sharedDir = path.join(root, "plugin-data");
      const explicitDir = path.join(root, "explicit-data");
      const envDir = path.join(root, "env-data");
      fs.mkdirSync(sharedDir, { recursive: true });

      const recorded = recordSharedDataDir(sharedDir, {
        locatorPath,
        env: {},
        allowEphemeral: true
      });
      assert.equal(recorded, true);
      assert.equal(parseDataDir([], { locatorPath, env: {} }), path.resolve(sharedDir));
      assert.equal(
        parseDataDir([], { locatorPath, env: { GTV_DATA_DIR: envDir } }),
        path.resolve(envDir)
      );
      assert.equal(
        parseDataDir([`--data_dir=${explicitDir}`], {
          locatorPath,
          env: { GTV_DATA_DIR: envDir }
        }),
        path.resolve(explicitDir)
      );
      assert.equal(parseExplicitDataDir([`--data_dir=${explicitDir}`]), path.resolve(explicitDir));
      assert.equal(parseExplicitDataDir([]), undefined);

      // Missing target directory falls back cleanly to default directory
      fs.rmSync(sharedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      const fallback = parseDataDir([], { locatorPath, env: {} });
      assert.equal(fallback, path.join(os.homedir(), ".gemini", "config", "plugin-data", "git-graph"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("skips ephemeral directories and honors GTV_SKIP_DATA_DIR_LINK", () => {
    const root = fs.mkdtempSync(path.join(TMP_BASE, "gtv-shared-skip-"));
    try {
      const locatorPath = path.join(root, "data-dir.json");
      assert.equal(isEphemeralDataDir(path.join(os.tmpdir(), "some-gtv-dir")), true);
      assert.equal(isEphemeralDataDir(path.join("E:", "repo", ".tmp-verify", "plugin-data")), true);
      assert.equal(isEphemeralDataDir(path.join("E:", "repo", ".tmp-test", "data")), true);

      assert.equal(recordSharedDataDir(root, { locatorPath, env: {} }), false);
      assert.equal(fs.existsSync(locatorPath), false);

      assert.equal(
        recordSharedDataDir(root, {
          locatorPath,
          env: { GTV_SKIP_DATA_DIR_LINK: "1" },
          allowEphemeral: true
        }),
        false
      );
      assert.equal(fs.existsSync(locatorPath), false);

      const winLocator = getSharedDataDirLocatorPath(
        { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
        "win32",
        "C:\\Users\\demo"
      );
      assert.equal(
        winLocator,
        path.join("C:\\Users\\demo\\AppData\\Local", "git-tree-vision", "data-dir.json")
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("refreshes recentRemotes from disk when another engine updates shared state.json", async () => {
    const env = createTempEnv();
    try {
      const engineA = new GitWorkbenchEngine(env.dataDir);
      const engineB = new GitWorkbenchEngine(env.dataDir);

      // Engine B opens a remote repo and persists to shared state.json
      await engineB.getInitialBundle({ remoteRepo: "Lumidarin/agy-capsule", mode: "remote" });

      // Already-running Engine A should see it on getInitialBundle()
      const bundleA = await engineA.getInitialBundle({ path: env.repo, mode: "local" });
      assert.equal(bundleA.recentRemotes.includes("Lumidarin/agy-capsule"), true);
    } finally {
      env.cleanup();
    }
  });
});

describe("W6 annotated and lightweight tag peeling", () => {
  it("resolves annotated tags to their peeled commit SHA across inspection, canvas_data, and history refs", async () => {
    const env = createTempEnv();
    try {
      const headSha = revParse(env.repo, "HEAD");
      git(env.repo, ["tag", "-a", "v1.0.0", "-m", "release v1.0.0"]);
      git(env.repo, ["tag", "v0.1-light"]);

      const tagObjectSha = revParse(env.repo, "v1.0.0");
      const peeledSha = revParse(env.repo, "v1.0.0^{}");
      assert.notEqual(tagObjectSha, headSha);
      assert.equal(peeledSha, headSha);

      const inspection = await env.engine.inspectLocalPath(env.repo);
      assert.equal(inspection.isGitRepo, true);
      const inspAnnotated = inspection.tags?.find((t) => t.name === "v1.0.0");
      const inspLight = inspection.tags?.find((t) => t.name === "v0.1-light");
      assert.equal(inspAnnotated?.sha, headSha.slice(0, 7));
      assert.equal(inspLight?.sha, headSha.slice(0, 7));

      const canvasRes = await env.engine.localGraphOp({
        op: "canvas_data",
        repositoryId: inspection.repoId,
        repoPath: env.repo
      });
      const canvasAnnotated = canvasRes.data.tags.find((t) => t.name === "v1.0.0");
      const canvasLight = canvasRes.data.tags.find((t) => t.name === "v0.1-light");
      assert.equal(canvasAnnotated?.sha, headSha);
      assert.equal(canvasLight?.sha, headSha);

      const historyRes = await env.engine.localGraphOp({
        op: "history",
        repositoryId: inspection.repoId,
        repoPath: env.repo,
        query: { limit: 10 }
      });
      const histAnnotated = historyRes.data.refs.find((r) => r.name === "refs/tags/v1.0.0");
      const histLight = historyRes.data.refs.find((r) => r.name === "refs/tags/v0.1-light");
      assert.equal(histAnnotated?.target, headSha);
      assert.equal(histLight?.target, headSha);
    } finally {
      env.cleanup();
    }
  });
});
