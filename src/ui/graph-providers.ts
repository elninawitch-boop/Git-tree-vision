import type { GitGraphProvider, GitGraphHistoryRequest } from "@web-git-graph/web";
import type {
  GitGraphCapabilities,
  GitGraphCommitDetails,
  GitGraphComparison,
  GitGraphFileDiff,
  GitGraphPage,
  GitGraphRevision
} from "@web-git-graph/protocol";
import type { Transport } from "./transport";

export function cleanRefText(value?: string): string {
  return (value || "").replace(/^[◇≋↗⑂]\s*/u, "").trim();
}

export class TransportLocalGitGraphProvider implements GitGraphProvider {
  constructor(
    private readonly transport: Transport,
    private readonly repositoryId: string,
    private readonly repoPath?: string
  ) {}

  private async callOp<T>(
    op: "capabilities" | "history" | "details" | "compare" | "diff",
    extra: Record<string, unknown> = {}
  ): Promise<T> {
    const res = await this.transport.invoke<{ data: T }>("app_local_graph_op", {
      op,
      repositoryId: this.repositoryId,
      ...(this.repoPath ? { repoPath: this.repoPath } : {}),
      ...extra
    });
    return res.data;
  }

  async getCapabilities(): Promise<GitGraphCapabilities> {
    return this.callOp<GitGraphCapabilities>("capabilities");
  }

  async getHistory(request?: GitGraphHistoryRequest): Promise<GitGraphPage> {
    const { signal: _sig, ...serializable } = request ?? {};
    return this.callOp<GitGraphPage>("history", { query: serializable });
  }

  async getCommitDetails(_repoId: string | undefined, revision: GitGraphRevision): Promise<GitGraphCommitDetails> {
    return this.callOp<GitGraphCommitDetails>("details", { revision });
  }

  async compare(_repoId: string | undefined, base: GitGraphRevision, head: GitGraphRevision): Promise<GitGraphComparison> {
    return this.callOp<GitGraphComparison>("compare", { base, head });
  }

  async getFileDiff(
    _repoId: string | undefined,
    base: GitGraphRevision,
    head: GitGraphRevision,
    path: string,
    context?: number
  ): Promise<GitGraphFileDiff> {
    return this.callOp<GitGraphFileDiff>("diff", { base, head, path, context });
  }
}

export class TransportRemoteGitGraphProvider implements GitGraphProvider {
  private firstLoadReset: boolean;
  constructor(
    private readonly transport: Transport,
    private readonly repoSlug: string,
    resetCache = false
  ) {
    this.firstLoadReset = resetCache;
  }

  async getCapabilities(): Promise<GitGraphCapabilities> {
    const res = await this.transport.invoke<{ data: GitGraphCapabilities }>("app_remote_github", {
      op: "graph_capabilities",
      repo: this.repoSlug
    });
    return res.data;
  }

  async getHistory(request?: GitGraphHistoryRequest): Promise<GitGraphPage> {
    const { signal: _sig, ...serializable } = request ?? {};
    const reset = this.firstLoadReset;
    this.firstLoadReset = false;
    const res = await this.transport.invoke<{ data: GitGraphPage }>("app_remote_github", {
      op: "graph_history",
      repo: this.repoSlug,
      resetCache: reset,
      query: serializable
    });
    return res.data;
  }

  async getCommitDetails(_repoId: string | undefined, revision: GitGraphRevision): Promise<GitGraphCommitDetails> {
    const res = await this.transport.invoke<{ data: GitGraphCommitDetails }>("app_remote_github", {
      op: "graph_details",
      repo: this.repoSlug,
      revision
    });
    return res.data;
  }

  async compare(_repoId: string | undefined, base: GitGraphRevision, head: GitGraphRevision): Promise<GitGraphComparison> {
    const res = await this.transport.invoke<{ data: GitGraphComparison }>("app_remote_github", {
      op: "graph_compare",
      repo: this.repoSlug,
      base,
      head
    });
    return res.data;
  }

  async getFileDiff(
    _repoId: string | undefined,
    base: GitGraphRevision,
    head: GitGraphRevision,
    path: string
  ): Promise<GitGraphFileDiff> {
    const res = await this.transport.invoke<{ data: GitGraphFileDiff }>("app_remote_github", {
      op: "graph_diff",
      repo: this.repoSlug,
      base,
      head,
      path
    });
    return res.data;
  }
}
