import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  GitWorkbenchEngine,
  collectWorktreeAiDiffPackage,
  matchSensitiveFilePath,
  runGit
} from "../.tmp-test/git-actions.mjs";
import {
  parseAiCommitDraftResponse,
  parseExcludePatterns
} from "../.tmp-test/ai-diff-parser.mjs";
import {
  applyAiDraftToInputs,
  renderAiDraftResultHtml,
  renderAiPreviewPanelHtml
} from "../.tmp-test/ai-draft-panel.mjs";

const testTmpRoot = process.env.GTV_TEST_TMP || path.join(process.cwd(), ".tmp-test", "repos");

function createTempRepo(name) {
  const dir = path.join(testTmpRoot, `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
    });
  git("init", "-b", "main");
  git("config", "user.name", "AI Diff Test");
  git("config", "user.email", "ai-test@example.com");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const hello = 'world';\n", "utf8");
  git("add", "app.ts");
  git("commit", "-m", "chore: initial");
  return { dir, git };
}

describe("Task 4.1 AI diff sensitive path blacklist", () => {
  it("blocks .env, keys, certs, credentials, secrets, SSH keys, and auth configs", () => {
    const blocked = [
      ".env",
      ".env.production",
      "config/.env.local",
      "certs/server.pem",
      "keys/priv.key",
      "aws-credentials.json",
      "secrets.json",
      "dir/my_secret.txt",
      ".npmrc",
      "id_ed25519",
      "id_rsa.pub",
      "service-account-prod.json"
    ];
    for (const p of blocked) {
      const res = matchSensitiveFilePath(p);
      assert.equal(res.matched, true, `Expected ${p} to be blocked as sensitive`);
      assert.ok(res.reason, `Expected reason for ${p}`);
    }

    const allowed = [
      "src/core/ai-diff.ts",
      "src/ui/commit-modal.ts",
      "README.md",
      "test/security-ui.test.mjs",
      "env.example.md"
    ];
    for (const p of allowed) {
      const res = matchSensitiveFilePath(p);
      assert.equal(res.matched, false, `Expected ${p} NOT to be blocked`);
    }
  });

  it("never leaks sensitive file contents into the package or prompt", async () => {
    const { dir, git } = createTempRepo("ai-sensitive");
    const secretVal = "SUPER_SECRET_TOKEN_XYZ_99999";
    fs.writeFileSync(path.join(dir, ".env"), `API_KEY=${secretVal}\n`, "utf8");
    fs.writeFileSync(path.join(dir, "private.key"), `-----BEGIN PRIVATE KEY-----\n${secretVal}\n`, "utf8");
    fs.writeFileSync(path.join(dir, "secrets.json"), `{"token":"${secretVal}"}\n`, "utf8");
    fs.writeFileSync(path.join(dir, "app.ts"), "export const hello = 'ai-draft';\n", "utf8");
    git("add", "app.ts");

    const pkg = await collectWorktreeAiDiffPackage(dir, { scope: "all" }, runGit);
    assert.equal(pkg.includedFiles.some((f) => f.path === "app.ts"), true);
    assert.equal(pkg.excludedFiles.length, 3);
    assert.equal(pkg.excludedFiles.every((f) => f.kind === "sensitive"), true);

    const serialized = JSON.stringify(pkg);
    assert.equal(serialized.includes(secretVal), false, "Secret value must NEVER appear in AiDiffPackage");
    assert.equal(pkg.prompt.includes(secretVal), false, "Secret value must NEVER appear in prompt");
    assert.equal(pkg.prompt.includes("<<<UNTRUSTED_GIT_DIFF_START>>>"), true);
    assert.equal(pkg.prompt.includes("<<<UNTRUSTED_GIT_DIFF_END>>>"), true);
    assert.equal(pkg.localRisks.some((r) => r.code === "sensitive-excluded"), true);
  });

  it("supports custom exclude patterns (directory prefix and glob)", async () => {
    const { dir } = createTempRepo("ai-custom-exclude");
    fs.mkdirSync(path.join(dir, "docs", "private"), { recursive: true });
    fs.writeFileSync(path.join(dir, "docs", "private", "notes.md"), "INTERNAL_ONLY_XYZ\n", "utf8");
    fs.writeFileSync(path.join(dir, "config.local.json"), '{"localOnly":"INTERNAL_LOCAL"}\n', "utf8");
    fs.writeFileSync(path.join(dir, "app.ts"), "export const hello = 'visible';\n", "utf8");

    const patterns = parseExcludePatterns("docs/private/, *.local.json, docs/private/");
    assert.deepEqual(patterns, ["docs/private/", "*.local.json"]);

    const pkg = await collectWorktreeAiDiffPackage(
      dir,
      { scope: "all", excludePatterns: patterns },
      runGit
    );
    assert.deepEqual(pkg.includedFiles.map((f) => f.path), ["app.ts"]);
    assert.deepEqual(pkg.excludedFiles.map((f) => f.path).sort(), ["config.local.json", "docs/private/notes.md"]);
    assert.equal(pkg.excludedFiles.every((f) => f.kind === "custom"), true);
    assert.equal(pkg.prompt.includes("INTERNAL_ONLY_XYZ"), false);
    assert.equal(pkg.prompt.includes("INTERNAL_LOCAL"), false);
  });
});

describe("Task 4.1 truncation caps and read-only guarantees", () => {
  it("marks truncated when maxFiles, maxFileBytes, or maxTotalBytes is exceeded", async () => {
    const { dir } = createTempRepo("ai-trunc");
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(path.join(dir, `file-${i}.txt`), `line-${i}-` + "x".repeat(1200) + "\n", "utf8");
    }

    const byFiles = await collectWorktreeAiDiffPackage(dir, { scope: "all", maxFiles: 2 }, runGit);
    assert.equal(byFiles.truncated, true);
    assert.equal(byFiles.includedFiles.length, 2);
    assert.equal(byFiles.skippedOverflowCount, 2);
    assert.equal(byFiles.prompt.includes("TRUNCATED: YES"), true);

    const byFileBytes = await collectWorktreeAiDiffPackage(dir, { scope: "all", maxFileBytes: 1024 }, runGit);
    assert.equal(byFileBytes.truncated, true);
    assert.equal(byFileBytes.includedFiles.some((f) => f.truncated), true);

    const byTotalBytes = await collectWorktreeAiDiffPackage(
      dir,
      { scope: "all", maxFiles: 10, maxTotalBytes: 4096 },
      runGit
    );
    assert.equal(byTotalBytes.truncated, true);
    assert.equal(byTotalBytes.prompt.includes("TRUNCATED: YES"), true);
  });

  it("ai_diff_preview via engine is strictly read-only and never modifies HEAD or status", async () => {
    const { dir, git } = createTempRepo("ai-readonly");
    fs.writeFileSync(path.join(dir, "app.ts"), "export const hello = 'changed';\n", "utf8");
    const headBefore = git("rev-parse", "HEAD").trim();
    const statusBefore = git("status", "--porcelain=v1");

    const dataDir = path.join(testTmpRoot, `ai-data-${Date.now()}`);
    const engine = new GitWorkbenchEngine(dataDir);
    try {
      const inspected = await engine.inspectLocalPath(dir);
      const res = await engine.localGraphOp({
        op: "ai_diff_preview",
        repositoryId: inspected.repoId,
        repoPath: dir,
        aiDiff: { scope: "all" }
      });
      assert.equal(res.data.includedFiles.length, 1);
      assert.equal(git("rev-parse", "HEAD").trim(), headBefore);
      assert.equal(git("status", "--porcelain=v1"), statusBefore);
    } finally {
      engine.dispose();
    }
  });
});

describe("Task 4.1 AI draft parser, draft-only apply, and XSS escaping", () => {
  it("parses valid JSON, fenced JSON, invalid riskLevel, multiline summary, and plain-text fallback", () => {
    const fenced = [
      "Here is the draft:",
      "```json",
      JSON.stringify({
        riskLevel: "HIGH",
        riskSummary: ["Touches auth check", "  ", "Large deletion"],
        summary: "feat(auth):\n  tighten token check\r\n",
        description: "中文说明\n\nEnglish description"
      }),
      "```"
    ].join("\n");

    const parsed = parseAiCommitDraftResponse(fenced);
    assert.equal(parsed.parsedJson, true);
    assert.equal(parsed.riskLevel, "high");
    assert.deepEqual(parsed.riskSummary, ["Touches auth check", "Large deletion"]);
    assert.equal(parsed.summary, "feat(auth): tighten token check");
    assert.equal(parsed.description, "中文说明\n\nEnglish description");

    const badRisk = parseAiCommitDraftResponse('{"riskLevel":"extreme","summary":"fix: bug"}');
    assert.equal(badRisk.riskLevel, "medium");
    assert.equal(badRisk.summary, "fix: bug");

    const plain = parseAiCommitDraftResponse("fix(ui): align button\n\nAdjusted padding and border radius.");
    assert.equal(plain.parsedJson, false);
    assert.equal(plain.riskLevel, "medium");
    assert.equal(plain.summary, "fix(ui): align button");
    assert.equal(plain.description, "Adjusted padding and border radius.");
  });

  it("applyAiDraftToInputs only populates inputs and dispatches input events without submitting", () => {
    const dispatched = [];
    const prevEvent = globalThis.Event;
    globalThis.Event = class FakeEvent {
      constructor(type, opts) {
        this.type = type;
        this.bubbles = Boolean(opts?.bubbles);
      }
    };
    try {
      const summaryEl = { value: "", dispatchEvent: (ev) => dispatched.push(["summary", ev.type]) };
      const descEl = { value: "", dispatchEvent: (ev) => dispatched.push(["desc", ev.type]) };
      applyAiDraftToInputs(summaryEl, descEl, {
        riskLevel: "low",
        riskSummary: [],
        summary: "feat(ai): draft only",
        description: "Body line",
        rawText: "",
        parsedJson: true
      });
      assert.equal(summaryEl.value, "feat(ai): draft only");
      assert.equal(descEl.value, "Body line");
      assert.deepEqual(dispatched, [
        ["summary", "input"],
        ["desc", "input"]
      ]);
    } finally {
      globalThis.Event = prevEvent;
    }
  });

  it("escapes untrusted HTML payloads in AI preview and draft result markup", () => {
    const xss = '<img src=x onerror="alert(1)">';
    const previewHtml = renderAiPreviewPanelHtml({
      pkg: {
        repoName: xss,
        branch: xss,
        scope: "all",
        includedFiles: [
          { path: xss, status: "modified", additions: 1, deletions: 0, bytes: 10, binary: false, truncated: true }
        ],
        excludedFiles: [{ path: xss, reason: xss, kind: "sensitive" }],
        skippedOverflowCount: 0,
        totalCandidateFiles: 2,
        totalBytes: 10,
        truncated: true,
        truncatedReasons: [xss],
        localRisks: [{ level: "warn", code: "x", message: xss }],
        prompt: xss,
        diffHash: "abc123",
        maxFiles: 60,
        maxFileBytes: 40_000,
        maxTotalBytes: 120_000
      },
      excludeInput: xss,
      canSampleLlm: false,
      canSendMessage: false
    });
    assert.equal(previewHtml.includes("<img"), false);
    assert.equal(previewHtml.includes("&lt;img"), true);

    const draftHtml = renderAiDraftResultHtml({
      riskLevel: "high",
      riskSummary: [xss],
      summary: xss,
      description: xss,
      rawText: xss,
      parsedJson: true
    });
    assert.equal(draftHtml.includes("<img"), false);
    assert.equal(draftHtml.includes("&lt;img"), true);
  });
});
