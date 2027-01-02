import { z } from "zod";
import { GIT_ACTION_NAMES, LOCAL_GRAPH_OP_NAMES, REMOTE_GITHUB_OP_NAMES } from "./core/git-actions";

/**
 * Aligned with GIT_GRAPH_JSON_SCHEMAS in vendor/web-git-graph/protocol/src/schemas.ts.
 */
export const GIT_GRAPH_OID_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64}|__WORKTREE__)$/;

export const gitGraphOidSchema = z.string().regex(GIT_GRAPH_OID_RE, "Invalid GitGraph revision OID");

export const gitGraphRevisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("commit"), oid: gitGraphOidSchema }).strict(),
  z.object({ kind: z.literal("stash"), oid: gitGraphOidSchema }).strict(),
  z.object({ kind: z.literal("working-tree") }).strict()
]);

/**
 * Accepts either a structured GitGraphRevision (compare/diff/graph_compare/graph_diff)
 * or a non-empty ref/SHA string (rich_diff/commit_diff).
 */
export const gitGraphRevisionOrRefSchema = z.union([
  gitGraphRevisionSchema,
  z.string().trim().min(1)
]);

/**
 * Aligned with GitGraphHistoryQuery / GitGraphHistoryRequest.
 * Uses passthrough() so future upstream query fields are not silently stripped,
 * while known fields remain strictly validated.
 */
export const gitGraphHistoryQuerySchema = z
  .object({
    repositoryId: z.string().min(1).optional(),
    ref: z.string().min(1).optional(),
    refs: z.array(z.string().min(1)).optional(),
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    includeWorkingTree: z.boolean().optional()
  })
  .passthrough();

export const commitSearchFilterSchema = z
  .object({
    text: z.string().max(200).optional(),
    author: z.string().max(200).optional(),
    filePath: z.string().max(500).optional(),
    ref: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(200).optional()
  })
  .strict();

export const canvasWindowSchema = z
  .object({
    mode: z.enum(["window", "legacy"]).optional(),
    anchorOid: z.string().regex(/^[0-9a-fA-F]{7,64}$/, "Invalid anchor OID").optional(),
    branchTips: z.number().int().min(0).max(20).optional(),
    mainCount: z.number().int().min(8).max(80).optional(),
    branchCommitDepth: z.number().int().min(1).max(12).optional(),
    since: z.string().max(64).optional(),
    until: z.string().max(64).optional(),
    author: z.string().max(200).optional(),
    filePath: z.string().max(500).optional()
  })
  .strict();

export const aiDiffOptionsSchema = z
  .object({
    scope: z.enum(["staged", "selected", "all"]).optional(),
    files: z.array(z.string().min(1).max(1000)).max(500).optional(),
    excludePatterns: z.array(z.string().min(1).max(200)).max(50).optional(),
    maxFiles: z.number().int().min(1).max(60).optional(),
    maxFileBytes: z.number().int().min(1024).max(40_000).optional(),
    maxTotalBytes: z.number().int().min(4096).max(120_000).optional()
  })
  .strict();

export const aiGenerateDraftInputSchema = {
  repositoryId: z.string().min(1),
  repoPath: z.string().optional(),
  aiDiff: aiDiffOptionsSchema.optional()
};

export const localGraphOpInputSchema = {
  op: z.enum(LOCAL_GRAPH_OP_NAMES),
  repositoryId: z.string().min(1),
  repoPath: z.string().optional(),
  query: gitGraphHistoryQuerySchema.optional(),
  revision: gitGraphRevisionSchema.optional(),
  base: gitGraphRevisionOrRefSchema.optional(),
  head: gitGraphRevisionOrRefSchema.optional(),
  path: z.string().optional(),
  context: z.number().int().min(0).max(20).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  window: canvasWindowSchema.optional(),
  diffMode: z.enum(["unstaged", "staged", "untracked"]).optional(),
  filter: commitSearchFilterSchema.optional(),
  aiDiff: aiDiffOptionsSchema.optional()
};

export const gitActionInputSchema = {
  path: z.string().min(1),
  action: z.enum(GIT_ACTION_NAMES),
  target: z.string().optional(),
  startPoint: z.string().optional(),
  intoBranch: z.string().optional(),
  noFf: z.boolean().optional(),
  createTracking: z.boolean().optional(),
  force: z.boolean().optional(),
  message: z.string().optional(),
  description: z.string().optional(),
  files: z.array(z.string()).optional(),
  stageAll: z.boolean().optional(),
  stagedOnly: z.boolean().optional(),
  filePath: z.string().min(1).max(1000).optional(),
  hunkIndex: z.number().int().min(0).max(5000).optional(),
  diffHash: z.string().max(64).optional(),
  expectedHeader: z.string().max(240).optional(),
  worktreePath: z.string().min(1).max(1000).optional(),
  createBranch: z.boolean().optional(),
  remote: z.string().optional(),
  setUpstream: z.boolean().optional()
};

export const remoteGitHubInputSchema = {
  op: z.enum(REMOTE_GITHUB_OP_NAMES),
  repo: z.string().optional(),
  resetCache: z.boolean().optional(),
  query: gitGraphHistoryQuerySchema.optional(),
  revision: gitGraphRevisionSchema.optional(),
  base: gitGraphRevisionOrRefSchema.optional(),
  head: gitGraphRevisionOrRefSchema.optional(),
  path: z.string().optional(),
  sha: z.string().optional(),
  ref: z.string().optional(),
  page: z.number().int().min(1).optional(),
  perPage: z.number().int().min(5).max(50).optional(),
  token: z.string().optional(),
  persist: z
    .boolean()
    .optional()
    .describe(
      "Only for op='save_token': when true, persist the token to secrets.json (0600). Default false keeps it in memory for this session only."
    )
};
