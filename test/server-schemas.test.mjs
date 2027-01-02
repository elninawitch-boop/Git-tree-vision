import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  aiDiffOptionsSchema,
  aiGenerateDraftInputSchema,
  canvasWindowSchema,
  commitSearchFilterSchema,
  gitActionInputSchema,
  gitGraphHistoryQuerySchema,
  gitGraphRevisionSchema,
  localGraphOpInputSchema,
  remoteGitHubInputSchema
} from "../.tmp-test/mcp-schemas.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const SHA1 = "a".repeat(40);
const SHA256 = "b".repeat(64);
const localSchema = z.object(localGraphOpInputSchema);
const remoteSchema = z.object(remoteGitHubInputSchema);

describe("Task 1.5 MCP Zod schemas", () => {
  it("contains zero z.any() in src/server.ts and src/mcp-schemas.ts", () => {
    for (const rel of ["src/server.ts", "src/mcp-schemas.ts"]) {
      const content = fs.readFileSync(path.join(rootDir, rel), "utf8");
      assert.equal(/z\.any\s*\(/.test(content), false, `Found z.any() in ${rel}`);
    }
  });

  it("validates gitGraphRevisionSchema strictly against protocol schema", () => {
    assert.deepEqual(gitGraphRevisionSchema.parse({ kind: "commit", oid: SHA1 }), { kind: "commit", oid: SHA1 });
    assert.deepEqual(gitGraphRevisionSchema.parse({ kind: "commit", oid: SHA256 }), { kind: "commit", oid: SHA256 });
    assert.deepEqual(gitGraphRevisionSchema.parse({ kind: "commit", oid: "__WORKTREE__" }), {
      kind: "commit",
      oid: "__WORKTREE__"
    });
    assert.deepEqual(gitGraphRevisionSchema.parse({ kind: "stash", oid: SHA1 }), { kind: "stash", oid: SHA1 });
    assert.deepEqual(gitGraphRevisionSchema.parse({ kind: "working-tree" }), { kind: "working-tree" });

    assert.equal(gitGraphRevisionSchema.safeParse({ oid: SHA1 }).success, false);
    assert.equal(gitGraphRevisionSchema.safeParse({ kind: "commit", oid: "not-a-sha" }).success, false);
    assert.equal(gitGraphRevisionSchema.safeParse({ kind: "commit", oid: "abc1234" }).success, false);
    assert.equal(gitGraphRevisionSchema.safeParse({ kind: "tag", oid: SHA1 }).success, false);
    assert.equal(gitGraphRevisionSchema.safeParse({ kind: "working-tree", extra: true }).success, false);
  });

  it("validates gitGraphHistoryQuerySchema and preserves unknown extra keys", () => {
    const parsed = gitGraphHistoryQuerySchema.parse({
      repositoryId: "repo_123",
      refs: ["main"],
      cursor: "cur_1",
      limit: 200,
      includeWorkingTree: true,
      futureField: "keep-me"
    });
    assert.equal(parsed.futureField, "keep-me");
    assert.equal(gitGraphHistoryQuerySchema.safeParse({ limit: 0 }).success, false);
    assert.equal(gitGraphHistoryQuerySchema.safeParse({ limit: 201 }).success, false);
  });

  it("validates localGraphOpInputSchema bounds and revision shapes", () => {
    assert.equal(
      localSchema.safeParse({ op: "history", repositoryId: "repo_1", query: { limit: 200 } }).success,
      true
    );
    assert.equal(
      localSchema.safeParse({ op: "details", repositoryId: "repo_1", revision: { kind: "commit", oid: SHA1 } }).success,
      true
    );
    assert.equal(
      localSchema.safeParse({
        op: "compare",
        repositoryId: "repo_1",
        base: { kind: "commit", oid: SHA1 },
        head: { kind: "working-tree" }
      }).success,
      true
    );
    assert.equal(
      localSchema.safeParse({
        op: "diff",
        repositoryId: "repo_1",
        base: { kind: "commit", oid: SHA1 },
        head: { kind: "commit", oid: SHA1 },
        path: "README.md",
        context: 3
      }).success,
      true
    );
    assert.equal(
      localSchema.safeParse({ op: "rich_diff", repositoryId: "repo_1", base: "main", head: SHA1 }).success,
      true
    );

    assert.equal(localSchema.safeParse({ op: "history", repositoryId: "" }).success, false);
    assert.equal(
      localSchema.safeParse({ op: "details", repositoryId: "repo_1", revision: { oid: SHA1 } }).success,
      false
    );
    assert.equal(
      localSchema.safeParse({ op: "details", repositoryId: "repo_1", revision: { kind: "commit", oid: "bad" } })
        .success,
      false
    );
    assert.equal(localSchema.safeParse({ op: "diff", repositoryId: "repo_1", context: 21 }).success, false);
    assert.equal(localSchema.safeParse({ op: "diff", repositoryId: "repo_1", context: -1 }).success, false);
    assert.equal(localSchema.safeParse({ op: "canvas_data", repositoryId: "repo_1", limit: 0 }).success, false);
    assert.equal(localSchema.safeParse({ op: "canvas_data", repositoryId: "repo_1", limit: 201 }).success, false);
  });

  it("validates remoteGitHubInputSchema bounds and revision shapes", () => {
    assert.equal(
      remoteSchema.safeParse({ op: "graph_details", repo: "a/b", revision: { kind: "commit", oid: SHA1 } }).success,
      true
    );
    assert.equal(remoteSchema.safeParse({ op: "commit_diff", repo: "a/b", base: "main", head: "HEAD" }).success, true);
    assert.equal(remoteSchema.safeParse({ op: "commits_feed", repo: "a/b", page: 1, perPage: 25 }).success, true);
    assert.equal(remoteSchema.safeParse({ op: "save_token", token: "ghp_x", persist: false }).success, true);

    assert.equal(
      remoteSchema.safeParse({ op: "graph_details", repo: "a/b", revision: { kind: "commit", oid: "short" } }).success,
      false
    );
    assert.equal(remoteSchema.safeParse({ op: "commits_feed", repo: "a/b", page: 0 }).success, false);
    assert.equal(remoteSchema.safeParse({ op: "commits_feed", repo: "a/b", perPage: 4 }).success, false);
    assert.equal(remoteSchema.safeParse({ op: "commits_feed", repo: "a/b", perPage: 51 }).success, false);
  });

  it("validates v1.2 gitActionInputSchema, diffMode, and commitSearchFilterSchema strictly", () => {
    const actionSchema = z.object(gitActionInputSchema);
    assert.equal(
      actionSchema.safeParse({
        path: "E:/repo",
        action: "stage_hunk",
        filePath: "README.md",
        hunkIndex: 0,
        diffHash: "0123456789abcdef",
        expectedHeader: "@@ -1,3 +1,3 @@"
      }).success,
      true
    );
    assert.equal(
      actionSchema.safeParse({
        path: "E:/repo",
        action: "stage_hunk",
        filePath: "README.md",
        hunkIndex: 0,
        diffHash: "x".repeat(65)
      }).success,
      false
    );
    assert.equal(
      actionSchema.safeParse({
        path: "E:/repo",
        action: "stage_hunk",
        filePath: "README.md",
        hunkIndex: -1
      }).success,
      false
    );
    assert.equal(
      actionSchema.safeParse({
        path: "E:/repo",
        action: "stage_hunk",
        filePath: "README.md",
        hunkIndex: 99999
      }).success,
      false
    );
    assert.equal(
      localSchema.safeParse({
        op: "worktree_diff",
        repositoryId: "repo_1",
        path: "README.md",
        diffMode: "staged"
      }).success,
      true
    );
    assert.equal(
      localSchema.safeParse({
        op: "worktree_diff",
        repositoryId: "repo_1",
        path: "README.md",
        diffMode: "invalid"
      }).success,
      false
    );
    assert.equal(
      commitSearchFilterSchema.safeParse({ text: "feat", author: "Alice", limit: 50 }).success,
      true
    );
    assert.equal(commitSearchFilterSchema.safeParse({ limit: 201 }).success, false);
    assert.equal(commitSearchFilterSchema.safeParse({ unknown: true }).success, false);
  });

  it("validates Task 3.1 canvasWindowSchema on localGraphOpInputSchema strictly", () => {
    assert.equal(
      canvasWindowSchema.safeParse({
        mode: "window",
        anchorOid: SHA1,
        mainCount: 40,
        branchTips: 8,
        branchCommitDepth: 6,
        since: "1 month ago",
        until: "2027-01-01",
        author: "Alice",
        filePath: "src/ui/canvas.ts"
      }).success,
      true
    );
    assert.equal(
      localSchema.safeParse({
        op: "canvas_data",
        repositoryId: "repo_1",
        window: {
          mode: "window",
          anchorOid: SHA1.slice(0, 7),
          mainCount: 8,
          branchTips: 0,
          branchCommitDepth: 1,
          since: "3 months ago",
          filePath: "src/core"
        }
      }).success,
      true
    );
    assert.equal(canvasWindowSchema.safeParse({ mainCount: 81 }).success, false);
    assert.equal(canvasWindowSchema.safeParse({ mainCount: 7 }).success, false);
    assert.equal(canvasWindowSchema.safeParse({ branchTips: 21 }).success, false);
    assert.equal(canvasWindowSchema.safeParse({ branchCommitDepth: 13 }).success, false);
    assert.equal(canvasWindowSchema.safeParse({ anchorOid: "--bad" }).success, false);
    assert.equal(canvasWindowSchema.safeParse({ since: "x".repeat(65) }).success, false);
    assert.equal(canvasWindowSchema.safeParse({ until: "x".repeat(65) }).success, false);
    assert.equal(canvasWindowSchema.safeParse({ author: "a".repeat(201) }).success, false);
    assert.equal(canvasWindowSchema.safeParse({ filePath: "p".repeat(501) }).success, false);
    assert.equal(canvasWindowSchema.safeParse({ unknown: true }).success, false);
  });

  it("validates AI diff preview and draft generation schemas strictly", () => {
    const genSchema = z.object(aiGenerateDraftInputSchema);
    assert.equal(
      aiDiffOptionsSchema.safeParse({
        scope: "staged",
        files: ["src/core/ai-diff.ts"],
        excludePatterns: ["docs/private/", "*.local.json"],
        maxFiles: 60,
        maxFileBytes: 40_000,
        maxTotalBytes: 120_000
      }).success,
      true
    );
    assert.equal(
      localSchema.safeParse({
        op: "ai_diff_preview",
        repositoryId: "repo_1",
        aiDiff: { scope: "all", maxFiles: 10 }
      }).success,
      true
    );
    assert.equal(
      genSchema.safeParse({
        repositoryId: "repo_1",
        repoPath: "E:/repo",
        aiDiff: { scope: "staged" }
      }).success,
      true
    );
    assert.equal(aiDiffOptionsSchema.safeParse({ maxFiles: 61 }).success, false);
    assert.equal(aiDiffOptionsSchema.safeParse({ maxFiles: 0 }).success, false);
    assert.equal(aiDiffOptionsSchema.safeParse({ maxFileBytes: 500 }).success, false);
    assert.equal(aiDiffOptionsSchema.safeParse({ maxFileBytes: 40_001 }).success, false);
    assert.equal(aiDiffOptionsSchema.safeParse({ maxTotalBytes: 1000 }).success, false);
    assert.equal(aiDiffOptionsSchema.safeParse({ scope: "invalid" }).success, false);
    assert.equal(aiDiffOptionsSchema.safeParse({ extra: true }).success, false);
    assert.equal(genSchema.safeParse({ repositoryId: "" }).success, false);
  });
});
