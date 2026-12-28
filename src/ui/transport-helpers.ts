/**
 * Pure URL/hash helpers for standalone HTTP transport.
 * Zero DOM, MCP, or Zod imports so Node tests can import directly.
 */

const SAFE_RELATIVE_RPC_RE = /^\/(?!\/)[^\s\\]*$/;

export function extractStandaloneTokenFromHash(hash: string): string | undefined {
  if (!hash) return undefined;
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const token = params.get("token")?.trim();
  return token ? token : undefined;
}

export function resolveSafeHttpRpcEndpoint(
  rawRpc: string | null | undefined,
  protocol: string
): string {
  if (!rawRpc) return "/api/rpc";
  if (protocol !== "http:" && protocol !== "https:") return "/api/rpc";
  const trimmed = rawRpc.trim();
  if (!SAFE_RELATIVE_RPC_RE.test(trimmed)) return "/api/rpc";
  return trimmed;
}
