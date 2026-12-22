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
  configureGitProcessEnv,
  GIT_ACTION_NAMES,
  GitWorkbenchEngine,
  LOCAL_GRAPH_OP_NAMES,
  parseDataDir,
  REMOTE_GITHUB_OP_NAMES
} from "./core/git-actions";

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

const engine = new GitWorkbenchEngine(parseDataDir());

// Create MCP Server (Thin Adapter over platform-agnostic GitWorkbenchEngine)
const server = new McpServer({
  name: "git-graph",
  version: "1.0.0"
});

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
    const bundle = await engine.getInitialBundle(args);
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
    const data = await engine.getInitialBundle({ path: args.path });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: data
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
      path: z.string()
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
    inputSchema: {
      op: z.enum(LOCAL_GRAPH_OP_NAMES),
      repositoryId: z.string(),
      repoPath: z.string().optional(),
      query: z.any().optional(),
      revision: z.any().optional(),
      base: z.any().optional(),
      head: z.any().optional(),
      path: z.string().optional(),
      context: z.number().optional(),
      limit: z.number().optional()
    },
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
    description: "Execute safe local Git branch/sync/stash/canvas actions.",
    inputSchema: {
      path: z.string(),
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
    },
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
    inputSchema: {
      op: z.enum(REMOTE_GITHUB_OP_NAMES),
      repo: z.string().optional(),
      resetCache: z.boolean().optional(),
      query: z.any().optional(),
      revision: z.any().optional(),
      base: z.any().optional(),
      head: z.any().optional(),
      path: z.string().optional(),
      sha: z.string().optional(),
      ref: z.string().optional(),
      page: z.number().optional(),
      perPage: z.number().optional(),
      token: z.string().optional(),
      persist: z
        .boolean()
        .optional()
        .describe(
          "Only for op='save_token': when true, persist the token to secrets.json (0600). Default false keeps it in memory for this session only."
        )
    },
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

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `[git-graph-mcp] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`
  );
  process.exit(1);
});
