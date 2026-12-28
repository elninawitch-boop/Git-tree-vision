import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  configureGitProcessEnv,
  GIT_ACTION_NAMES,
  GitWorkbenchEngine,
  parseDataDir
} from "./core/git-actions";
import { localGraphOpInputSchema, remoteGitHubInputSchema } from "./mcp-schemas";

/**
 * Hardened Localhost-Only HTTP Shell for Git Tree Vision.
 *
 * THREAT MODEL:
 * Unlike the Antigravity MCP stdio adapter (only reachable by its parent IDE process),
 * binding a TCP port exposes `GitWorkbenchEngine` — including `app_git_action`
 * (destructive Git ops such as `reset --hard`), `app_browse_dirs` (arbitrary directory
 * listing), and `app_remote_github` — to local processes and browser pages.
 *
 * Mandatory defenses (all enforced unconditionally):
 *  1. Bind strictly to `127.0.0.1` (default port `0`, OS-assigned ephemeral port).
 *  2. Strict `Host` check (`127.0.0.1:<port>` or `localhost:<port>`) -> 403 (DNS rebinding).
 *  3. Strict `Origin` check (when present, must equal own origin) -> 403 (CSRF).
 *  4. Only `POST` + `Content-Type: application/json` accepted on `/api/rpc` -> 405 / 415.
 *  5. Per-launch random token carried in the browser URL `#fragment` (never sent to server
 *     logs or Referer) and sent via `X-GTV-Token`, verified with `crypto.timingSafeEqual` -> 401.
 *  6. Zero `Access-Control-Allow-*` headers on any response; `OPTIONS` rejected with 405.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
const LOCAL_GRAPH_SCHEMA = z.object(localGraphOpInputSchema);
const REMOTE_GITHUB_SCHEMA = z.object(remoteGitHubInputSchema);
const SELECT_LOCAL_SCHEMA = z.object({ path: z.string().min(1) });
const GIT_ACTION_SCHEMA = z.object({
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
  remote: z.string().optional(),
  setUpstream: z.boolean().optional()
});
const RPC_ENVELOPE_SCHEMA = z.object({
  command: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional()
});

const APP_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data: https://avatars.githubusercontent.com https://www.gravatar.com",
  "connect-src 'self'",
  "font-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join("; ");

export function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

export function isAllowedOrigin(originHeader: string | undefined, port: number): boolean {
  if (originHeader === undefined) return true;
  const o = originHeader.trim().toLowerCase();
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
}

export function isValidToken(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";")[0]?.trim().toLowerCase();
  return mime === "application/json";
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extraHeaders
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (res: { ok: true; value: unknown } | { ok: false; status: number; error: string }) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        finish({ ok: false, status: 413, error: "Request body too large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", () => {
      finish({ ok: false, status: 400, error: "Failed to read request body" });
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        finish({ ok: true, value: JSON.parse(text) });
      } catch {
        finish({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });
  });
}

function validateRpcArgs(
  command: string,
  args: Record<string, unknown>
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  switch (command) {
    case "open_git_graph":
    case "app_get_state":
    case "app_poll_state":
    case "app_browse_dirs":
      return { ok: true, args };
    case "app_select_local_repo": {
      const parsed = SELECT_LOCAL_SCHEMA.safeParse(args);
      if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message || "Invalid arguments" };
      return { ok: true, args: parsed.data };
    }
    case "app_local_graph_op": {
      const parsed = LOCAL_GRAPH_SCHEMA.safeParse(args);
      if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message || "Invalid arguments" };
      return { ok: true, args: parsed.data as Record<string, unknown> };
    }
    case "app_git_action": {
      const parsed = GIT_ACTION_SCHEMA.safeParse(args);
      if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message || "Invalid arguments" };
      return { ok: true, args: parsed.data as Record<string, unknown> };
    }
    case "app_remote_github": {
      const parsed = REMOTE_GITHUB_SCHEMA.safeParse(args);
      if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message || "Invalid arguments" };
      return { ok: true, args: parsed.data as Record<string, unknown> };
    }
    default:
      return { ok: false, error: `Unknown command: ${command}` };
  }
}

export interface HttpWorkbenchServerOptions {
  port?: number;
  dataDir?: string;
  appHtmlPath?: string;
  initialPath?: string;
  token?: string;
  engine?: GitWorkbenchEngine;
}

export interface HttpWorkbenchServerHandle {
  server: http.Server;
  port: number;
  origin: string;
  url: string;
  token: string;
  dataDir: string;
  engine: GitWorkbenchEngine;
  close: () => Promise<void>;
}

export async function startHttpWorkbenchServer(
  options: HttpWorkbenchServerOptions = {}
): Promise<HttpWorkbenchServerHandle> {
  configureGitProcessEnv();
  const resolvedDataDir = options.dataDir ? path.resolve(options.dataDir) : parseDataDir();
  const ownsEngine = !options.engine;
  const engine = options.engine ?? new GitWorkbenchEngine(resolvedDataDir);
  const token = options.token || crypto.randomBytes(32).toString("hex");
  const appHtmlPath =
    options.appHtmlPath || process.env.GIT_GRAPH_APP_HTML || path.join(__dirname, "app.html");
  const initialPath = options.initialPath ? path.resolve(options.initialPath) : undefined;
  let boundPort = 0;

  const sseClients = new Set<http.ServerResponse>();
  const unsubscribeRepoChange = engine.onRepoChange((snap) => {
    const frame = `event: repo-changed\ndata: ${JSON.stringify(snap)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  });
  const keepAliveTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25_000);
  keepAliveTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    if (!isAllowedHost(req.headers.host, boundPort)) {
      sendJson(res, 403, { ok: false, error: "Forbidden host" });
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
    const pathname = reqUrl.pathname;

    if (pathname === "/" || pathname === "/index.html") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: "Method not allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      try {
        const html = await fsp.readFile(appHtmlPath, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy": APP_CSP
        });
        res.end(req.method === "HEAD" ? undefined : html);
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: `Failed to load app.html: ${err instanceof Error ? err.message : String(err)}`
        });
      }
      return;
    }

    if (pathname === "/api/events") {
      if (req.method !== "GET") {
        sendJson(res, 405, { ok: false, error: "Method not allowed" }, { Allow: "GET" });
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, boundPort)) {
        sendJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      const rawToken = req.headers["x-gtv-token"];
      const providedToken = Array.isArray(rawToken) ? rawToken[0] : rawToken;
      if (!isValidToken(providedToken, token)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer"
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === "/api/rpc") {
      if (req.method !== "POST") {
        sendJson(res, 405, { ok: false, error: "Method not allowed" }, { Allow: "POST" });
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, boundPort)) {
        sendJson(res, 403, { ok: false, error: "Forbidden origin" });
        return;
      }
      if (!isJsonContentType(req.headers["content-type"])) {
        sendJson(res, 415, { ok: false, error: "Content-Type must be application/json" });
        return;
      }
      const rawToken = req.headers["x-gtv-token"];
      const providedToken = Array.isArray(rawToken) ? rawToken[0] : rawToken;
      if (!isValidToken(providedToken, token)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
        return;
      }
      const envParsed = RPC_ENVELOPE_SCHEMA.safeParse(bodyRes.value);
      if (!envParsed.success) {
        sendJson(res, 400, { ok: false, error: "Invalid RPC envelope" });
        return;
      }

      const { command } = envParsed.data;
      const rawArgs = envParsed.data.args ?? {};
      const argsWithDefaultPath =
        (command === "app_get_state" || command === "open_git_graph") &&
        initialPath &&
        (rawArgs.path === undefined || rawArgs.path === "")
          ? { ...rawArgs, path: initialPath }
          : rawArgs;

      const validated = validateRpcArgs(command, argsWithDefaultPath);
      if (!validated.ok) {
        sendJson(res, 400, { ok: false, error: validated.error });
        return;
      }

      try {
        const data = await engine.invoke(command, validated.args);
        sendJson(res, 200, { ok: true, data });
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to determine bound HTTP port"));
        return;
      }
      boundPort = addr.port;
      resolve();
    });
  });

  const origin = `http://127.0.0.1:${boundPort}`;
  const url = `${origin}/?transport=http#token=${token}`;
  const close = () =>
    new Promise<void>((resolve, reject) => {
      unsubscribeRepoChange();
      clearInterval(keepAliveTimer);
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore close error
        }
      }
      sseClients.clear();
      if (ownsEngine) engine.dispose();
      server.closeAllConnections?.();
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return { server, port: boundPort, origin, url, token, dataDir: resolvedDataDir, engine, close };
}
