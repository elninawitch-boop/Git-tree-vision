import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { GitWorkbenchEngine } from "../.tmp-test/git-actions.mjs";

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
  const root = fs.mkdtempSync(path.join(TMP_BASE, "gtv-conc-"));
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

function currentBranch(repo) {
  return git(repo, ["symbolic-ref", "--short", "HEAD"]).trim();
}

function revParse(repo, ref) {
  return git(repo, ["rev-parse", ref]).trim();
}

function isAncestor(repo, a, b) {
  try {
    git(repo, ["merge-base", "--is-ancestor", a, b]);
    return true;
  } catch {
    return false;
  }
}

describe("Task 1.1 concurrent merge serialization & branch restore", () => {
  it(
    "serializes single-engine concurrent merges to different target branches for 20 rounds with zero cross-branch mistakes",
    { timeout: 240_000 },
    async () => {
      const env = createTempRepo();
      try {
        fs.writeFileSync(path.join(env.repo, "base.txt"), "base\n", "utf8");
        git(env.repo, ["add", "."]);
        git(env.repo, ["commit", "-m", "base"]);

        for (let round = 0; round < 20; round++) {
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
          assert.equal(r1.payload.ok, true, `round ${round}: r1 failed: ${r1.payload.message}`);
          assert.equal(r2.payload.ok, true, `round ${round}: r2 failed: ${r2.payload.message}`);

          assert.equal(isAncestor(env.repo, sA, tA), true, `round ${round}: ${sA} must be in ${tA}`);
          assert.equal(isAncestor(env.repo, sB, tA), false, `round ${round}: ${sB} must NOT be in ${tA}`);
          assert.equal(isAncestor(env.repo, sB, tB), true, `round ${round}: ${sB} must be in ${tB}`);
          assert.equal(isAncestor(env.repo, sA, tB), false, `round ${round}: ${sA} must NOT be in ${tB}`);
          assert.equal(currentBranch(env.repo), "main", `round ${round}: HEAD must be restored to main`);
        }
      } finally {
        env.cleanup();
      }
    }
  );

  it(
    "serializes 5 independent OS processes merging into main with zero false conflicts",
    { timeout: 120_000 },
    async () => {
      const env = createTempRepo();
      try {
        fs.writeFileSync(path.join(env.repo, "base.txt"), "base\n", "utf8");
        git(env.repo, ["add", "."]);
        git(env.repo, ["commit", "-m", "base"]);

        const branches = ["proc-1", "proc-2", "proc-3", "proc-4", "proc-5"];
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
          assert.equal(isAncestor(env.repo, br, "main"), true, `${br} must be merged into main`);
          assert.equal(fs.existsSync(path.join(env.repo, `${br}.txt`)), true);
        }
        assert.equal(fs.existsSync(path.join(env.repo, ".git", "MERGE_HEAD")), false);
        assert.equal(fs.existsSync(path.join(env.repo, ".git", "gtv-op.lock")), false);
      } finally {
        env.cleanup();
      }
    }
  );

  it("reports real conflict with non-empty conflictedFiles and restores HEAD cleanly on abort", async () => {
    const env = createTempRepo();
    try {
      const conflictFile = path.join(env.repo, "shared.txt");
      fs.writeFileSync(conflictFile, "base line\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "base"]);

      git(env.repo, ["checkout", "-b", "topic"]);
      fs.writeFileSync(conflictFile, "topic change\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "topic edit"]);

      git(env.repo, ["checkout", "main"]);
      fs.writeFileSync(conflictFile, "main change\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "main edit"]);
      const preMergeSha = revParse(env.repo, "HEAD");

      const conflictRes = await env.engine.runGitAction({
        path: env.repo,
        action: "merge",
        target: "topic"
      });
      assert.equal(conflictRes.payload.ok, false);
      assert.equal(conflictRes.payload.conflict, true);
      assert.equal(conflictRes.payload.inProgress?.kind, "merge");
      assert.ok(conflictRes.payload.inProgress?.conflictedFiles?.length > 0);
      assert.equal(conflictRes.payload.inProgress.conflictedFiles.includes("shared.txt"), true);

      const abortRes = await env.engine.runGitAction({
        path: env.repo,
        action: "abort_in_progress"
      });
      assert.equal(abortRes.payload.ok, true);
      assert.equal(revParse(env.repo, "HEAD"), preMergeSha);
      assert.equal(git(env.repo, ["status", "--porcelain=v1"]).trim(), "");
      assert.equal(fs.existsSync(path.join(env.repo, ".git", "MERGE_HEAD")), false);
      assert.equal(fs.readFileSync(conflictFile, "utf8"), "main change\n");
    } finally {
      env.cleanup();
    }
  });

  it("restores original branch after non-current intoBranch merge success and failure, and supports undo", async () => {
    const env = createTempRepo();
    try {
      fs.writeFileSync(path.join(env.repo, "base.txt"), "base\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "base"]);

      git(env.repo, ["branch", "target-br", "main"]);
      const targetBeforeSha = revParse(env.repo, "target-br");

      git(env.repo, ["checkout", "-b", "source-br", "main"]);
      fs.writeFileSync(path.join(env.repo, "source.txt"), "src\n", "utf8");
      git(env.repo, ["add", "."]);
      git(env.repo, ["commit", "-m", "source commit"]);

      git(env.repo, ["checkout", "main"]);

      // 1. Success path: merges into target-br and restores HEAD to main.
      const okRes = await env.engine.runGitAction({
        path: env.repo,
        action: "merge",
        target: "source-br",
        intoBranch: "target-br"
      });
      assert.equal(okRes.payload.ok, true);
      assert.match(okRes.payload.message, /已切回原分支 main/);
      assert.equal(currentBranch(env.repo), "main");
      assert.equal(isAncestor(env.repo, "source-br", "target-br"), true);

      // 2. Undo reverts target-br back to targetBeforeSha while keeping HEAD on main.
      const undoRes = await env.engine.runGitAction({
        path: env.repo,
        action: "undo_canvas_action"
      });
      assert.equal(undoRes.payload.ok, true);
      assert.equal(revParse(env.repo, "target-br"), targetBeforeSha);
      assert.equal(currentBranch(env.repo), "main");

      // 3. Failure path: merging a nonexistent ref into non-current branch restores main.
      await assert.rejects(() =>
        env.engine.runGitAction({
          path: env.repo,
          action: "merge",
          target: "does-not-exist-ref",
          intoBranch: "target-br"
        })
      );
      assert.equal(currentBranch(env.repo), "main");
      assert.equal(git(env.repo, ["status", "--porcelain=v1"]).trim(), "");
    } finally {
      env.cleanup();
    }
  });
});
