import { z } from "zod";
import { LOCAL_GRAPH_OP_NAMES, REMOTE_GITHUB_OP_NAMES } from "./core/git-actions";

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
  limit: z.number().int().min(1).max(200).optional()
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
