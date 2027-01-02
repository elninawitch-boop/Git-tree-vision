#!/usr/bin/env node
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";

import {
  AI_COMMIT_SYSTEM_PROMPT,
  configureGitProcessEnv,
  GitWorkbenchEngine,
  parseAiCommitDraftResponse,
  parseDataDir,
  parseExplicitDataDir,
  recordSharedDataDir
} from "./core/git-actions";
import {
  aiGenerateDraftInputSchema,
  gitActionInputSchema,
  localGraphOpInputSchema,
  remoteGitHubInputSchema
} from "./mcp-schemas";

export {
  GitWorkbenchEngine,
  type LocalBranchItem,
  type RemoteBranchItem,
  type RepoInspection
} from "./core/git-actions";

configureGitProcessEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://git-graph/app.html";
const APP_HTML_PATH = process.env.GIT_GRAPH_APP_HTML || path.join(__dirname, "app.html");

const explicitDataDir = parseExplicitDataDir();
const resolvedDataDir = parseDataDir();
if (explicitDataDir) {
  recordSharedDataDir(resolvedDataDir);
}
const engine = new GitWorkbenchEngine(resolvedDataDir);

// Create MCP Server (Thin Adapter over platform-agnostic GitWorkbenchEngine)
const server = new McpServer({
  name: "git-graph",
  version: "1.3.0"
});

const hostCanSample = (): boolean => Boolean(server.server.getClientCapabilities()?.sampling);

const RESOURCE_UI_META = {
  ui: {
    prefersBorder: false,
    csp: {
      resourceDomains: ["https://avatars.githubusercontent.com"]
    }
  }
};

// 1. Register UI HTML Resource
registerAppResource(
  server,
  "Git Graph Workbench",
  APP_URI,
  {
    description:
      "Interactive Local & Remote Git Graph Workbench powered by GIS-Info/web-git-graph and apigene/mcp-apps",
    _meta: RESOURCE_UI_META
  },
  async () => {
    const html = await fsp.readFile(APP_HTML_PATH, "utf8");
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: RESOURCE_UI_META
        }
      ]
    };
  }
);

// 2. Register Model + Entrypoint Tool (Aux Pane + Global Sidebar + Inline)
registerAppTool(
  server,
  "open_git_graph",
  {
    title: "Git Graph",
    description:
      "Open the interactive Git Graph workbench in Antigravity to visualize local Git commit trees/swimlanes, switch local folders, checkout/create branches, or explore remote GitHub repository commit graphs and diffs.",
    inputSchema: {
      path: z.string().optional().describe("Optional local repository or directory path to inspect."),
      remoteRepo: z
        .string()
        .optional()
        .describe("Optional GitHub repository 'owner/repo' or URL to open in Remote mode."),
      mode: z.enum(["local", "remote"]).optional().describe("Which tab to open ('local' or 'remote')."),
      remoteSubView: z
        .enum(["graph", "commits", "diff"])
        .optional()
        .describe("Sub-view when opening a remote GitHub repository."),
      ref: z.string().optional().describe("Optional branch, tag, or commit SHA to focus."),
      base: z.string().optional().describe("Optional base revision for diff view."),
      head: z.string().optional().describe("Optional head revision for diff view.")
    },
    _meta: {
      ui: {
        resourceUri: APP_URI
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Git Graph" },
          { type: "global", title: "Git Graph" }
        ]
      }
    }
  },
  async (args) => {
    const bundle = { ...(await engine.getInitialBundle(args)), hostCanSample: hostCanSample() };
    return {
      content: [{ type: "text", text: engine.formatOpenSummary(bundle) }],
      structuredContent: bundle
    };
  }
);

// 3. App-only Tools (hidden from LLM context, callable by the UI iframe)
const APP_ONLY_META = {
  ui: {
    resourceUri: APP_URI,
    visibility: ["app"] as ("app" | "model")[]
  }
};

registerAppTool(
  server,
  "app_get_state",
  {
    title: "Get Workbench State",
    description: "Fetch initial or refreshed workbench state.",
    inputSchema: {
      path: z.string().optional()
    },
    _meta: APP_ONLY_META
  },
  async (args) => {
    const data = { ...(await engine.getInitialBundle({ path: args.path })), hostCanSample: hostCanSample() };
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: data
    };
  }
);

registerAppTool(
  server,
  "app_poll_state",
  {
    title: "Poll Repository State",
    description: "Lightweight repository version check for auto-refresh polling.",
    inputSchema: {
      path: z.string().optional()
    },
    _meta: APP_ONLY_META
  },
  async (args) => {
    const data = await engine.pollRepoState(args.path);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: data as Record<string, unknown>
    };
  }
);

registerAppTool(
  server,
  "app_browse_dirs",
  {
    title: "Browse Local Directories",
    description: "List drives or subdirectories on the local machine to pick a Git repository.",
    inputSchema: {
      path: z.string().optional()
    },
    _meta: APP_ONLY_META
  },
  async (args) => {
    const listing = await engine.browseDirectories(args.path);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: listing
    };
  }
);

registerAppTool(
  server,
  "app_select_local_repo",
  {
    title: "Select Local Path",
    description: "Switch active local path and inspect its Git branches, remotes, and status.",
    inputSchema: {
      path: z.string().min(1)
    },
    _meta: APP_ONLY_META
  },
  async (args) => {
    const result = await engine.selectLocalRepo(args.path);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: result
    };
  }
);

registerAppTool(
  server,
  "app_local_graph_op",
  {
    title: "Local Web Git Graph Operation",
    description: "Execute read-only history/details/compare/diff/canvas queries against LocalGitBackend.",
    inputSchema: localGraphOpInputSchema,
    _meta: APP_ONLY_META
  },
  async (args) => {
    const result = await engine.localGraphOp(args);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: result
    };
  }
);

registerAppTool(
  server,
  "app_git_action",
  {
    title: "Run Local Git Operation",
    description: "Execute safe local Git branch/sync/stash/canvas/hunk/worktree actions.",
    inputSchema: gitActionInputSchema,
    _meta: APP_ONLY_META
  },
  async (args) => {
    const { text, payload } = await engine.runGitAction(args);
    return {
      content: [{ type: "text", text }],
      structuredContent: payload
    };
  }
);

registerAppTool(
  server,
  "app_remote_github",
  {
    title: "Remote GitHub Repository Operations",
    description:
      "Query GitHub remote repositories for swimlane graph (GIS-Info/web-git-graph) as well as rich Commit Lists and Commit/Branch Diffs (apigene/mcp-apps).",
    inputSchema: remoteGitHubInputSchema,
    _meta: APP_ONLY_META
  },
  async (args) => {
    const { text, payload } = await engine.remoteGitHubOp(args);
    return {
      content: [{ type: "text", text }],
      structuredContent: payload
    };
  }
);

registerAppTool(
  server,
  "app_ai_generate_draft",
  {
    title: "Generate AI Commit Draft",
    description:
      "Analyze privacy-filtered working tree diff via MCP sampling and return risk summary plus draft commit message. Never auto-commits.",
    inputSchema: aiGenerateDraftInputSchema,
    _meta: APP_ONLY_META
  },
  async (args) => {
    if (!hostCanSample()) {
      throw new Error("当前宿主未提供 MCP sampling 能力，请改用宿主对话发送或复制脱敏 Prompt。");
    }
    const pkg = await engine.prepareAiDiffPackage(args);
    if (pkg.includedFiles.length === 0) {
      throw new Error("没有可供 AI 分析的非敏感改动文件");
    }
    const result = await server.server.createMessage({
      messages: [
        {
          role: "user",
          content: { type: "text", text: pkg.prompt }
        }
      ],
      systemPrompt: AI_COMMIT_SYSTEM_PROMPT,
      maxTokens: 900
    });
    const rawContent = result.content;
    const rawText = Array.isArray(rawContent)
      ? rawContent
          .map((block: { type?: string; text?: string }) =>
            block?.type === "text" && typeof block.text === "string" ? block.text : ""
          )
          .filter(Boolean)
          .join("\n")
      : rawContent && typeof rawContent === "object" && "text" in rawContent && typeof rawContent.text === "string"
        ? rawContent.text
        : "";
    const draft = parseAiCommitDraftResponse(rawText);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        ok: true,
        channel: "mcp-sampling",
        model: result.model || "",
        draft,
        packageMeta: {
          repoName: pkg.repoName,
          branch: pkg.branch,
          scope: pkg.scope,
          includedCount: pkg.includedFiles.length,
          excludedCount: pkg.excludedFiles.length,
          totalBytes: pkg.totalBytes,
          truncated: pkg.truncated,
          truncatedReasons: pkg.truncatedReasons,
          diffHash: pkg.diffHash
        }
      }
    };
  }
);

async function main() {
  let shuttingDown = false;
  const shutdown = (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    engine.dispose();
    process.exit(code);
  };
  process.once("SIGINT", () => shutdown(130));
  process.once("SIGTERM", () => shutdown(143));
  process.stdin.once("end", () => shutdown(0));
  process.once("exit", () => engine.dispose());
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `[git-graph-mcp] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`
  );
  process.exit(1);
});
