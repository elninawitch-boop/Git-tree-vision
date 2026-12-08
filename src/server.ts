#!/usr/bin/env node
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";

import { LocalGitBackend } from "@web-git-graph/node";
import { GitHubGitGraphProvider } from "@web-git-graph/web/providers/github";
import type { GitGraphRevision } from "@web-git-graph/protocol";

// Ensure UTF-8 paths (e.g. Chinese folder/file names) and non-interactive Git on Windows
process.env.GIT_CONFIG_COUNT = "1";
process.env.GIT_CONFIG_KEY_0 = "core.quotepath";
process.env.GIT_CONFIG_VALUE_0 = "false";
process.env.GIT_TERMINAL_PROMPT = "0";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const APP_URI = "ui://git-graph/app.html";
const APP_HTML_PATH = process.env.GIT_GRAPH_APP_HTML || path.join(__dirname, "app.html");

function parseDataDir(): string {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--data_dir=")) {
      const val = arg.slice("--data_dir=".length).trim();
      if (val) return path.resolve(val);
    }
  }
  return path.join(os.homedir(), ".gemini", "config", "plugin-data", "git-graph");
}

const DATA_DIR = parseDataDir();
const STATE_FILE = path.join(DATA_DIR, "state.json");

interface CanvasUndoEntry {
  id: string;
  label: string;
  action: string;
  prevBranch: string;
  prevDetached: boolean;
  prevHeadSha: string;
  movedBranch?: string;
  prevBranchSha?: string;
  createdAt: number;
}

interface PluginState {
  activeMode: "local" | "remote";
  activePath?: string;
  recentPaths: string[];
  activeRemote: string;
  recentRemotes: string[];
  githubToken?: string;
  repoIdMap: Record<string, string>;
  canvasUndoMap: Record<string, CanvasUndoEntry[]>;
}

const DEFAULT_REMOTES = [
  "GIS-Info/web-git-graph",
  "apigene/mcp-apps",
  "modelcontextprotocol/ext-apps"
];

function loadState(): PluginState {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        activeMode: raw.activeMode === "remote" ? "remote" : "local",
        activePath: typeof raw.activePath === "string" ? raw.activePath : undefined,
        recentPaths: Array.isArray(raw.recentPaths) ? raw.recentPaths.filter((x: unknown) => typeof x === "string") : [],
        activeRemote: typeof raw.activeRemote === "string" && raw.activeRemote ? raw.activeRemote : DEFAULT_REMOTES[0],
        recentRemotes: Array.isArray(raw.recentRemotes) && raw.recentRemotes.length > 0
          ? raw.recentRemotes.filter((x: unknown) => typeof x === "string")
          : [...DEFAULT_REMOTES],
        githubToken: typeof raw.githubToken === "string" ? raw.githubToken : undefined,
        repoIdMap: raw.repoIdMap && typeof raw.repoIdMap === "object" ? raw.repoIdMap : {},
        canvasUndoMap: raw.canvasUndoMap && typeof raw.canvasUndoMap === "object" ? raw.canvasUndoMap : {}
      };
    }
  } catch {
    // ignore corrupt state
  }
  return {
    activeMode: "local",
    activePath: process.cwd(),
    recentPaths: [],
    activeRemote: DEFAULT_REMOTES[0],
    recentRemotes: [...DEFAULT_REMOTES],
    repoIdMap: {},
    canvasUndoMap: {}
  };
}

let state: PluginState = loadState();

function saveState(): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // ignore write failures
  }
}

function makeRepoId(repoRoot: string): string {
  const norm = process.platform === "win32" ? repoRoot.toLowerCase() : repoRoot;
  const hash = crypto.createHash("sha256").update(norm).digest("hex").slice(0, 12);
  return `repo_${hash}`;
}

function pushRecent(list: string[], item: string, max = 15): string[] {
  const normItem = process.platform === "win32" ? item.toLowerCase() : item;
  const filtered = list.filter((x) => (process.platform === "win32" ? x.toLowerCase() : x) !== normItem);
  return [item, ...filtered].slice(0, max);
}

const localBackend = new LocalGitBackend({
  maxPageSize: 200,
  maxDiffBytes: 400_000,
  resolveRepository: async (id: string) => {
    return state.repoIdMap[id];
  }
});

async function runGit(
  cwd: string,
  args: string[],
  options: { allowFailure?: boolean; timeoutMs?: number } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: 4 * 1024 * 1024
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err: any) {
    if (options.allowFailure) {
      return {
        code: typeof err?.code === "number" ? err.code : 1,
        stdout: err?.stdout ?? "",
        stderr: err?.stderr ?? err?.message ?? "Git command failed"
      };
    }
    const msg = (err?.stderr || err?.stdout || err?.message || "Git command failed").trim();
    throw new Error(msg);
  }
}

function extractGitHubSlug(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  const httpsMatch = /^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch) return httpsMatch[1];
  const sshMatch = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch) return sshMatch[1];
  return undefined;
}

export interface LocalBranchItem {
  name: string;
  sha: string;
  upstream?: string;
  track?: string;
  isCurrent: boolean;
}

export interface RemoteBranchItem {
  name: string;
  sha: string;
}

export interface RepoInspection {
  requestedPath: string;
  resolvedPath: string;
  exists: boolean;
  isGitRepo: boolean;
  repoId?: string;
  repoName?: string;
  currentBranch?: string;
  detachedHead?: boolean;
  headSha?: string;
  localBranches?: LocalBranchItem[];
  remoteBranches?: RemoteBranchItem[];
  tags?: Array<{ name: string; sha: string }>;
  remotes?: Array<{ name: string; url: string; githubSlug?: string }>;
  workingTree?: { staged: number; modified: number; untracked: number; total: number; stashCount: number };
  childGitRepos?: Array<{ name: string; path: string }>;
  error?: string;
}

async function inspectLocalPath(inputPath?: string): Promise<RepoInspection> {
  const targetRaw = (inputPath && inputPath.trim()) || state.activePath || process.cwd();
  const resolved = path.resolve(targetRaw);

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolved);
  } catch {
    return {
      requestedPath: targetRaw,
      resolvedPath: resolved,
      exists: false,
      isGitRepo: false,
      error: `路径不存在或无法访问: ${resolved}`
    };
  }

  const dirPath = stat.isDirectory() ? resolved : path.dirname(resolved);
  const topRes = await runGit(dirPath, ["rev-parse", "--show-toplevel"], { allowFailure: true });

  if (topRes.code !== 0 || !topRes.stdout.trim()) {
    // Check if it's a bare repo
    const bareRes = await runGit(dirPath, ["rev-parse", "--is-bare-repository"], { allowFailure: true });
    if (bareRes.code !== 0 || bareRes.stdout.trim() !== "true") {
      // Scan 1 level deep for child Git repositories so workspace folders are convenient
      const childGitRepos: Array<{ name: string; path: string }> = [];
      try {
        const entries = await fsp.readdir(dirPath, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          const childFull = path.join(dirPath, entry.name);
          if (fs.existsSync(path.join(childFull, ".git"))) {
            childGitRepos.push({ name: entry.name, path: childFull });
          }
        }
      } catch {
        // ignore scan errors
      }
      state.activePath = dirPath;
      saveState();
      return {
        requestedPath: targetRaw,
        resolvedPath: dirPath,
        exists: true,
        isGitRepo: false,
        childGitRepos
      };
    }
  }

  const repoRoot = topRes.stdout.trim() ? path.resolve(topRes.stdout.trim()) : dirPath;
  const repoId = makeRepoId(repoRoot);
  state.repoIdMap[repoId] = repoRoot;
  state.activePath = repoRoot;
  state.recentPaths = pushRecent(state.recentPaths, repoRoot);
  saveState();

  const [symHead, headRev, headsRes, remotesRefRes, tagsRes, remoteVRes, statusRes, stashRes] = await Promise.all([
    runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true }),
    runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], { allowFailure: true }),
    runGit(
      repoRoot,
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)%09%(objectname:short)%09%(upstream:short)%09%(upstream:track)",
        "refs/heads"
      ],
      { allowFailure: true }
    ),
    runGit(
      repoRoot,
      ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)%09%(objectname:short)", "refs/remotes"],
      { allowFailure: true }
    ),
    runGit(
      repoRoot,
      ["for-each-ref", "--sort=-creatordate", "--format=%(refname:short)%09%(objectname:short)", "refs/tags"],
      { allowFailure: true }
    ),
    runGit(repoRoot, ["remote", "-v"], { allowFailure: true }),
    runGit(repoRoot, ["status", "--porcelain=v1", "-uall"], { allowFailure: true }),
    runGit(repoRoot, ["stash", "list"], { allowFailure: true })
  ]);

  const headSha = headRev.code === 0 ? headRev.stdout.trim() : undefined;
  const symName = symHead.code === 0 ? symHead.stdout.trim() : "";
  const detachedHead = !symName && Boolean(headSha);
  const currentBranch = symName || (headSha ? `DETACHED@${headSha.slice(0, 7)}` : "main");

  const localBranches: LocalBranchItem[] = headsRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, sha, upstream, track] = line.split("\t");
      return {
        name: name || "",
        sha: sha || "",
        ...(upstream ? { upstream } : {}),
        ...(track ? { track } : {}),
        isCurrent: name === symName
      };
    })
    .filter((b) => b.name);

  const remoteBranches: RemoteBranchItem[] = remotesRefRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, sha] = line.split("\t");
      return { name: name || "", sha: sha || "" };
    })
    .filter((b) => b.name && !b.name.endsWith("/HEAD") && b.name.includes("/"));

  const tags = tagsRefParse(tagsRes.stdout);

  const remoteMap = new Map<string, string>();
  for (const line of remoteVRes.stdout.split("\n")) {
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)/.exec(line.trim());
    if (m) remoteMap.set(m[1], m[2]);
  }
  const remotes = [...remoteMap.entries()].map(([name, url]) => {
    const githubSlug = extractGitHubSlug(url);
    return { name, url, ...(githubSlug ? { githubSlug } : {}) };
  });

  // Auto-add discovered GitHub slug to recentRemotes
  for (const r of remotes) {
    if (r.githubSlug && !state.recentRemotes.includes(r.githubSlug)) {
      state.recentRemotes = pushRecent(state.recentRemotes, r.githubSlug);
      saveState();
    }
  }

  let staged = 0;
  let modified = 0;
  let untracked = 0;
  for (const line of statusRes.stdout.split("\n")) {
    if (line.length < 2) continue;
    const x = line[0];
    const y = line[1];
    if (x === "?" && y === "?") {
      untracked++;
    } else {
      if (x !== " " && x !== "?") staged++;
      if (y !== " " && y !== "?") modified++;
    }
  }
  const stashCount = stashRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean).length;

  return {
    requestedPath: targetRaw,
    resolvedPath: repoRoot,
    exists: true,
    isGitRepo: true,
    repoId,
    repoName: path.basename(repoRoot) || repoRoot,
    currentBranch,
    detachedHead,
    headSha,
    localBranches,
    remoteBranches,
    tags,
    remotes,
    workingTree: {
      staged,
      modified,
      untracked,
      total: staged + modified + untracked,
      stashCount
    }
  };
}

function tagsRefParse(stdout: string): Array<{ name: string; sha: string }> {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 60)
    .map((line) => {
      const [name, sha] = line.split("\t");
      return { name: name || "", sha: sha || "" };
    })
    .filter((t) => t.name);
}

async function browseDirectories(targetPath?: string) {
  if (!targetPath || targetPath === "__DRIVES__") {
    const entries: Array<{ name: string; path: string; isGitRepo: boolean; kind: "drive" | "shortcut" }> = [];
    const shortcuts = [
      { name: `当前工作区 (${process.cwd()})`, path: process.cwd() },
      { name: `用户主目录 (${os.homedir()})`, path: os.homedir() },
      { name: "Desktop (桌面)", path: path.join(os.homedir(), "Desktop") },
      { name: "Documents (文档)", path: path.join(os.homedir(), "Documents") },
      { name: "Downloads (下载)", path: path.join(os.homedir(), "Downloads") }
    ];
    for (const sc of shortcuts) {
      if (fs.existsSync(sc.path)) {
        entries.push({
          name: sc.name,
          path: sc.path,
          isGitRepo: fs.existsSync(path.join(sc.path, ".git")),
          kind: "shortcut"
        });
      }
    }
    if (process.platform === "win32") {
      for (let code = 65; code <= 90; code++) {
        const drive = `${String.fromCharCode(code)}:\\`;
        if (fs.existsSync(drive)) {
          entries.push({ name: `本地磁盘 (${drive})`, path: drive, isGitRepo: false, kind: "drive" });
        }
      }
    } else {
      entries.push({ name: "Root (/)", path: "/", isGitRepo: false, kind: "drive" });
    }
    return {
      isDrivesView: true,
      currentPath: "",
      parentPath: null,
      currentIsGitRepo: false,
      entries
    };
  }

  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const isDriveRoot = resolved === parsed.root;
  const parentPath = isDriveRoot ? "__DRIVES__" : path.dirname(resolved);
  const currentIsGitRepo = fs.existsSync(path.join(resolved, ".git"));

  const SKIP_DIRS = new Set(["$recycle.bin", "system volume information", "node_modules", ".git"]);
  const rawEntries = await fsp.readdir(resolved, { withFileTypes: true });
  const dirs: Array<{ name: string; path: string; isGitRepo: boolean; kind: "dir" }> = [];

  for (const d of rawEntries) {
    if (!d.isDirectory()) continue;
    if (SKIP_DIRS.has(d.name.toLowerCase())) continue;
    const full = path.join(resolved, d.name);
    let isGit = false;
    try {
      isGit = fs.existsSync(path.join(full, ".git"));
    } catch {
      // ignore permission error on subfolders
    }
    dirs.push({ name: d.name, path: full, isGitRepo: isGit, kind: "dir" });
  }

  dirs.sort((a, b) => {
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return {
    isDrivesView: false,
    currentPath: resolved,
    parentPath,
    currentIsGitRepo,
    entries: dirs.slice(0, 300)
  };
}

// GitHub remote helpers & provider cache
const githubProviders = new Map<string, GitHubGitGraphProvider>();

function normalizeGitHubSlug(input: string): string {
  const cleaned = input
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^git@github\.com:/i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/");
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error(`无效的 GitHub 仓库标识: "${input}"（格式应为 owner/repo 或 GitHub URL）`);
  }
  return `${parts[0]}/${parts[1]}`;
}

function getEffectiveToken(explicit?: string): string | undefined {
  const tok = explicit?.trim() || state.githubToken?.trim() || process.env.GITHUB_TOKEN?.trim();
  return tok || undefined;
}

function getGitHubProvider(repoInput: string, resetCache = false): GitHubGitGraphProvider {
  const slug = normalizeGitHubSlug(repoInput);
  const token = getEffectiveToken();
  const key = `${slug}::${token ?? ""}`;
  if (resetCache) githubProviders.delete(key);
  let provider = githubProviders.get(key);
  if (!provider) {
    provider = new GitHubGitGraphProvider({
      repository: slug,
      token: () => getEffectiveToken(),
      pageSize: 80
    });
    githubProviders.set(key, provider);
  }
  state.activeRemote = slug;
  state.recentRemotes = pushRecent(state.recentRemotes, slug);
  saveState();
  return provider;
}

async function fetchGitHubApi<T>(endpoint: string, token?: string): Promise<T> {
  const effective = getEffectiveToken(token);
  const res = await fetch(`https://api.github.com${endpoint}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "Antigravity-Git-Graph-Plugin/1.0",
      ...(effective ? { Authorization: `Bearer ${effective}` } : {})
    }
  });
  if (!res.ok) {
    if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
      throw new Error("GitHub API 匿名请求已达速率上限（60次/小时）。请在顶部工具栏点击「Token」配置 GitHub Personal Access Token（提升至 5000次/小时）。");
    }
    const text = await res.text().catch(() => "");
    throw new Error(`GitHub API 请求失败 (${res.status}): ${text.slice(0, 240) || res.statusText}`);
  }
  return (await res.json()) as T;
}

async function buildLocalRichDiff(
  repoPath: string,
  base?: string,
  head?: string
): Promise<any> {
  // Produces the exact compareData + files[].patch structure used by apigene/mcp-apps github-commit-diff!
  let resolvedHead = head?.trim() || "HEAD";
  const headInfo = await runGit(
    repoPath,
    ["log", "-1", "--format=%H%x09%P%x09%an%x09%ae%x09%aI%x09%s", resolvedHead]
  );
  const [headSha, parentsRaw, headAuthor, headEmail, headDate, headSubject] = headInfo.stdout.trim().split("\t");
  const firstParent = (parentsRaw || "").split(" ").filter(Boolean)[0];
  const resolvedBase = base?.trim() || firstParent;

  let baseMeta = {
    sha: resolvedBase || "EMPTY_TREE",
    commit: {
      message: resolvedBase ? "" : "(Initial root tree)",
      author: { name: "", date: "" }
    }
  };

  if (resolvedBase) {
    const baseInfo = await runGit(
      repoPath,
      ["log", "-1", "--format=%H%x09%an%x09%aI%x09%s", resolvedBase],
      { allowFailure: true }
    );
    if (baseInfo.code === 0 && baseInfo.stdout.trim()) {
      const [bSha, bAuthor, bDate, bSubj] = baseInfo.stdout.trim().split("\t");
      baseMeta = {
        sha: bSha,
        commit: { message: bSubj || "", author: { name: bAuthor || "", date: bDate || "" } }
      };
    }
  }

  const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const diffRange = [resolvedBase || emptyTree, headSha];

  const [nameStatusRes, numstatRes] = await Promise.all([
    runGit(repoPath, ["diff", "--no-ext-diff", "--name-status", "-M", ...diffRange]),
    runGit(repoPath, ["diff", "--no-ext-diff", "--numstat", "-M", ...diffRange])
  ]);

  const statsMap = new Map<string, { additions: number; deletions: number }>();
  for (const line of numstatRes.stdout.split("\n").filter(Boolean)) {
    const [a, d, ...rest] = line.split("\t");
    const filePath = rest.join("\t");
    statsMap.set(filePath, {
      additions: a === "-" ? 0 : Number(a) || 0,
      deletions: d === "-" ? 0 : Number(d) || 0
    });
  }

  const files: any[] = [];
  const rawLines = nameStatusRes.stdout.split("\n").filter(Boolean).slice(0, 60);
  for (const line of rawLines) {
    const parts = line.split("\t");
    const code = parts[0] || "M";
    const isRename = code.startsWith("R");
    const prevName = isRename ? parts[1] : undefined;
    const filename = isRename ? parts[2] : parts[1];
    if (!filename) continue;
    const patchRes = await runGit(
      repoPath,
      ["diff", "--no-ext-diff", "--no-color", "--unified=3", ...diffRange, "--", filename],
      { allowFailure: true }
    );
    // Extract starting from first @@ or keep patch
    const rawPatch = patchRes.stdout || "";
    const hunkIdx = rawPatch.indexOf("\n@@");
    const cleanPatch = hunkIdx >= 0 ? rawPatch.slice(hunkIdx + 1) : rawPatch.startsWith("@@") ? rawPatch : "";
    const st = statsMap.get(filename) || { additions: 0, deletions: 0 };
    const status = code.startsWith("A")
      ? "added"
      : code.startsWith("D")
        ? "removed"
        : isRename
          ? "renamed"
          : "modified";
    files.push({
      filename,
      ...(prevName ? { previous_filename: prevName } : {}),
      status,
      additions: st.additions,
      deletions: st.deletions,
      changes: st.additions + st.deletions,
      patch: cleanPatch.slice(0, 40_000)
    });
  }

  return {
    source: "local",
    repoName: path.basename(repoPath),
    base_commit: baseMeta,
    commits: [
      {
        sha: headSha,
        commit: {
          message: headSubject || "",
          author: { name: headAuthor || "Unknown", email: headEmail || "", date: headDate || "" }
        }
      }
    ],
    total_commits: 1,
    files
  };
}

function buildInitialBundle(overrides?: {
  mode?: "local" | "remote";
  path?: string;
  remoteRepo?: string;
  remoteSubView?: "graph" | "commits" | "diff";
  ref?: string;
  base?: string;
  head?: string;
}) {
  return async () => {
    if (overrides?.mode) state.activeMode = overrides.mode;
    if (overrides?.remoteRepo) {
      state.activeMode = "remote";
      state.activeRemote = normalizeGitHubSlug(overrides.remoteRepo);
      state.recentRemotes = pushRecent(state.recentRemotes, state.activeRemote);
    }
    if (overrides?.path) {
      state.activeMode = "local";
    }
    saveState();

    const localInspection = await inspectLocalPath(overrides?.path || state.activePath);
    return {
      activeMode: state.activeMode,
      local: localInspection,
      recentPaths: state.recentPaths,
      activeRemote: state.activeRemote,
      recentRemotes: state.recentRemotes,
      hasGithubToken: Boolean(getEffectiveToken()),
      initialRemoteSubView: overrides?.remoteSubView || "graph",
      initialRef: overrides?.ref,
      initialBase: overrides?.base,
      initialHead: overrides?.head,
      generatedAt: Date.now()
    };
  };
}

// Create MCP Server
const server = new McpServer({
  name: "git-graph",
  version: "1.0.0"
});

// 1. Register UI HTML Resource
registerAppResource(
  server,
  "Git Graph Workbench",
  APP_URI,
  {
    description: "Interactive Local & Remote Git Graph Workbench powered by GIS-Info/web-git-graph and apigene/mcp-apps",
    _meta: {
      ui: {
        prefersBorder: false,
        csp: {
          resourceDomains: ["https://avatars.githubusercontent.com"]
        }
      }
    }
  },
  async () => {
    const html = await fsp.readFile(APP_HTML_PATH, "utf8");
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
              csp: {
                resourceDomains: ["https://avatars.githubusercontent.com"]
              }
            }
          }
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
      remoteRepo: z.string().optional().describe("Optional GitHub repository 'owner/repo' or URL to open in Remote mode."),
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
    const bundle = await buildInitialBundle(args)();
    const summary =
      bundle.activeMode === "remote"
        ? `Opened Git Graph in Remote GitHub mode for ${bundle.activeRemote}.`
        : bundle.local.isGitRepo
          ? `Opened Git Graph for local repository "${bundle.local.repoName}" (${bundle.local.resolvedPath}) on branch ${bundle.local.currentBranch}.`
          : `Opened Git Graph at folder "${bundle.local.resolvedPath}" (not a Git repository yet; user can switch folders or initialize Git in the panel).`;
    return {
      content: [{ type: "text", text: summary }],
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
    const data = await buildInitialBundle({ path: args.path })();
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
    const listing = await browseDirectories(args.path);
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
    state.activeMode = "local";
    const inspection = await inspectLocalPath(args.path);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        local: inspection,
        recentPaths: state.recentPaths,
        recentRemotes: state.recentRemotes
      }
    };
  }
);

function recordCanvasUndo(repoId: string, entry: Omit<CanvasUndoEntry, "id" | "createdAt">): void {
  const stack = state.canvasUndoMap[repoId] ?? [];
  const fullEntry: CanvasUndoEntry = {
    ...entry,
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now()
  };
  state.canvasUndoMap[repoId] = [fullEntry, ...stack].slice(0, 12);
  saveState();
}

async function detectInProgressGitOp(repoRoot: string): Promise<{
  kind: "merge" | "rebase" | "cherry-pick" | null;
  conflictedFiles: string[];
}> {
  const [mergePath, rebaseMergePath, rebaseApplyPath, cherryPath, unmergedRes] = await Promise.all([
    runGit(repoRoot, ["rev-parse", "--git-path", "MERGE_HEAD"], { allowFailure: true }),
    runGit(repoRoot, ["rev-parse", "--git-path", "rebase-merge"], { allowFailure: true }),
    runGit(repoRoot, ["rev-parse", "--git-path", "rebase-apply"], { allowFailure: true }),
    runGit(repoRoot, ["rev-parse", "--git-path", "CHERRY_PICK_HEAD"], { allowFailure: true }),
    runGit(repoRoot, ["diff", "--name-only", "--diff-filter=U"], { allowFailure: true })
  ]);

  const checkExists = (p: string) => {
    const trimmed = p.trim();
    if (!trimmed) return false;
    const full = path.isAbsolute(trimmed) ? trimmed : path.resolve(repoRoot, trimmed);
    return fs.existsSync(full);
  };

  let kind: "merge" | "rebase" | "cherry-pick" | null = null;
  if (checkExists(rebaseMergePath.stdout) || checkExists(rebaseApplyPath.stdout)) kind = "rebase";
  else if (checkExists(mergePath.stdout)) kind = "merge";
  else if (checkExists(cherryPath.stdout)) kind = "cherry-pick";

  const conflictedFiles = unmergedRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  return { kind, conflictedFiles };
}

async function buildLocalCanvasData(repoRoot: string, limit = 26): Promise<any> {
  const inspection = await inspectLocalPath(repoRoot);
  if (!inspection.isGitRepo || !inspection.repoId) {
    throw new Error(`目标目录不是 Git 仓库: ${repoRoot}`);
  }

  const maxCount = Math.max(8, Math.min(45, limit));
  const [logRes, inProgress] = await Promise.all([
    inspection.headSha || inspection.localBranches?.length || inspection.remoteBranches?.length
      ? runGit(
          repoRoot,
          [
            "log",
            "--topo-order",
            `--max-count=${maxCount}`,
            "--format=%H%x09%P%x09%an%x09%ae%x09%aI%x09%cI%x09%s",
            "--branches",
            "--remotes",
            "--tags",
            ...(inspection.headSha ? [inspection.headSha] : [])
          ],
          { allowFailure: false }
        )
      : Promise.resolve({ code: 0, stdout: "", stderr: "" }),
    detectInProgressGitOp(repoRoot)
  ]);

  const commits = logRes.code === 0
    ? logRes.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [oid, parentsRaw, authorName, authorEmail, authoredAt, committedAt, ...subjParts] = line.split("\t");
          return {
            oid: oid || "",
            parents: (parentsRaw || "").split(" ").filter(Boolean),
            authorName: authorName || "Unknown",
            authorEmail: authorEmail || "",
            authoredAt: authoredAt || "",
            committedAt: committedAt || "",
            subject: subjParts.join("\t") || "(无提交说明)"
          };
        })
        .filter((c) => c.oid)
    : [];

  // Resolve full 40-char SHAs for local branches, remote branches, and tags so canvas pointers bind cleanly
  const [headsFullRes, remotesFullRes, tagsFullRes] = await Promise.all([
    runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/heads"], { allowFailure: true }),
    runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/remotes"], { allowFailure: true }),
    runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/tags"], { allowFailure: true })
  ]);

  const parseFullRefs = (stdout: string, skipRemoteHead = false) =>
    stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [name, sha] = line.split("\t");
        return { name: name || "", sha: sha || "" };
      })
      .filter((r) => r.name && r.sha && (!skipRemoteHead || (!r.name.endsWith("/HEAD") && r.name.includes("/"))));

  const undoStack = state.canvasUndoMap[inspection.repoId] ?? [];

  return {
    repoId: inspection.repoId,
    repoName: inspection.repoName,
    resolvedPath: inspection.resolvedPath,
    currentBranch: inspection.currentBranch,
    detachedHead: Boolean(inspection.detachedHead),
    headSha: inspection.headSha || "",
    workingTree: inspection.workingTree,
    commits,
    localBranches: parseFullRefs(headsFullRes.stdout),
    remoteBranches: parseFullRefs(remotesFullRes.stdout, true),
    tags: parseFullRefs(tagsFullRes.stdout).slice(0, 40),
    inProgress,
    undoTop: undoStack[0] ? { id: undoStack[0].id, label: undoStack[0].label, action: undoStack[0].action } : null
  };
}

registerAppTool(
  server,
  "app_local_graph_op",
  {
    title: "Local Web Git Graph Operation",
    description: "Execute read-only history/details/compare/diff/canvas queries against LocalGitBackend.",
    inputSchema: {
      op: z.enum(["capabilities", "history", "details", "compare", "diff", "rich_diff", "canvas_data"]),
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
    if (!state.repoIdMap[args.repositoryId] && args.repoPath?.trim()) {
      await inspectLocalPath(args.repoPath.trim());
    }
    let result: unknown;
    switch (args.op) {
      case "capabilities":
        result = await localBackend.getCapabilities();
        break;
      case "history":
        result = await localBackend.getHistory(args.repositoryId, args.query ?? {});
        break;
      case "details":
        result = await localBackend.getCommitDetails(args.repositoryId, args.revision as GitGraphRevision);
        break;
      case "compare":
        result = await localBackend.compare(
          args.repositoryId,
          args.base as GitGraphRevision,
          args.head as GitGraphRevision
        );
        break;
      case "diff":
        result = await localBackend.getFileDiff(
          args.repositoryId,
          args.base as GitGraphRevision,
          args.head as GitGraphRevision,
          args.path || "",
          args.context
        );
        break;
      case "rich_diff": {
        const repoPath = state.repoIdMap[args.repositoryId];
        if (!repoPath) throw new Error("未注册的本地仓库 ID");
        result = await buildLocalRichDiff(
          repoPath,
          typeof args.base === "string" ? args.base : args.base?.oid,
          typeof args.head === "string" ? args.head : args.head?.oid
        );
        break;
      }
      case "canvas_data": {
        const repoPath = state.repoIdMap[args.repositoryId] || args.repoPath?.trim();
        if (!repoPath) throw new Error("未注册的本地仓库 ID");
        result = await buildLocalCanvasData(repoPath, args.limit ?? 26);
        break;
      }
    }
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { data: result }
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
      action: z.enum([
        "checkout",
        "create_branch",
        "delete_branch",
        "move_branch",
        "merge",
        "rebase",
        "cherry_pick",
        "abort_in_progress",
        "continue_in_progress",
        "undo_canvas_action",
        "fetch",
        "pull",
        "stash_push",
        "stash_pop",
        "init"
      ]),
      target: z.string().optional(),
      startPoint: z.string().optional(),
      intoBranch: z.string().optional(),
      noFf: z.boolean().optional(),
      createTracking: z.boolean().optional(),
      force: z.boolean().optional(),
      message: z.string().optional()
    },
    _meta: APP_ONLY_META
  },
  async (args) => {
    const resolvedDir = path.resolve(args.path);
    let outputMsg = "";

    if (args.action === "init") {
      const res = await runGit(resolvedDir, ["init"]);
      outputMsg = res.stdout.trim() || "已初始化 Git 仓库";
      const updated = await inspectLocalPath(resolvedDir);
      return {
        content: [{ type: "text", text: outputMsg }],
        structuredContent: { ok: true, message: outputMsg, local: updated, recentPaths: state.recentPaths }
      };
    }

    const inspectionBefore = await inspectLocalPath(resolvedDir);
    if (!inspectionBefore.isGitRepo || !inspectionBefore.repoId) {
      throw new Error(`目标目录不是 Git 仓库: ${resolvedDir}`);
    }
    const repoRoot = inspectionBefore.resolvedPath;
    const repoId = inspectionBefore.repoId;
    const prevHeadSha = inspectionBefore.headSha || "";
    const prevBranch = inspectionBefore.currentBranch || "main";
    const prevDetached = Boolean(inspectionBefore.detachedHead);

    const cleanRefArg = (val?: string) => (val || "").replace(/^[◇≋↗⑂]\s*/u, "").trim();
    const formatCheckoutSummary = (branchLabel: string, stdoutText: string) => {
      const dirtyCount = stdoutText
        .split(/\r?\n/)
        .filter((line) => /^[MADRCU]\t/.test(line)).length;
      return dirtyCount > 0
        ? `已切换到 ${branchLabel}（保留 ${dirtyCount} 个未提交改动）`
        : `已切换到 ${branchLabel}`;
    };
    const ensureCleanWorktree = (opLabel: string) => {
      if ((inspectionBefore.workingTree?.total || 0) > 0) {
        throw new Error(`执行「${opLabel}」前工作区不能有未提交改动，请先点击「暂存」或提交改动。`);
      }
    };
    const resolveFullSha = async (refName: string): Promise<string> => {
      const res = await runGit(repoRoot, ["rev-parse", "--verify", refName]);
      return res.stdout.trim();
    };
    const buildConflictResponse = async (opLabel: string) => {
      const [inProgress, updated] = await Promise.all([
        detectInProgressGitOp(repoRoot),
        inspectLocalPath(repoRoot)
      ]);
      if (inProgress.kind) {
        const msg = `${opLabel}遇到代码冲突（${inProgress.conflictedFiles.length} 个文件），请解决后继续，或点「中止恢复」 / 让 AI 协助处理。`;
        return {
          content: [{ type: "text" as const, text: msg }],
          structuredContent: {
            ok: false,
            conflict: true,
            inProgress,
            message: msg,
            local: updated,
            recentPaths: state.recentPaths
          }
        };
      }
      return null;
    };

    switch (args.action) {
      case "checkout": {
        const target = cleanRefArg(args.target);
        if (!target) throw new Error("未指定要切换的分支或提交");
        if (args.createTracking && target.includes("/")) {
          const localName = target.split("/").slice(1).join("/");
          const existsLocal = inspectionBefore.localBranches?.some((b) => b.name === localName);
          const res = existsLocal
            ? await runGit(repoRoot, ["checkout", localName])
            : await runGit(repoRoot, ["checkout", "--track", target]);
          outputMsg = formatCheckoutSummary(`分支 ${localName}`, res.stdout);
        } else {
          const res = await runGit(repoRoot, ["checkout", target]);
          outputMsg = formatCheckoutSummary(target, res.stdout);
        }
        if (prevHeadSha) {
          recordCanvasUndo(repoId, {
            label: `切换回 ${prevDetached ? prevHeadSha.slice(0, 7) : prevBranch}`,
            action: "checkout",
            prevBranch,
            prevDetached,
            prevHeadSha
          });
        }
        break;
      }
      case "create_branch": {
        const branchName = cleanRefArg(args.target);
        if (!branchName) throw new Error("请输入新分支名称");
        await runGit(repoRoot, ["check-ref-format", "--branch", branchName]);
        const cmdArgs = ["checkout", "-b", branchName];
        const sp = cleanRefArg(args.startPoint);
        if (sp) {
          cmdArgs.push(sp);
        }
        await runGit(repoRoot, cmdArgs);
        if (prevHeadSha) {
          recordCanvasUndo(repoId, {
            label: `切回 ${prevDetached ? prevHeadSha.slice(0, 7) : prevBranch}`,
            action: "create_branch",
            prevBranch,
            prevDetached,
            prevHeadSha
          });
        }
        outputMsg = `已创建并切换到分支 ${branchName}`;
        break;
      }
      case "delete_branch": {
        const branchName = cleanRefArg(args.target);
        if (!branchName) throw new Error("未指定要删除的分支");
        if (branchName === inspectionBefore.currentBranch) {
          throw new Error("不能删除当前正检出的分支，请先切换到其他分支");
        }
        const res = await runGit(repoRoot, ["branch", args.force ? "-D" : "-d", branchName]);
        outputMsg = (res.stdout || res.stderr).trim() || `已删除分支 ${branchName}`;
        break;
      }
      case "move_branch": {
        const branchName = cleanRefArg(args.target);
        const destRef = cleanRefArg(args.startPoint);
        if (!branchName || !destRef) throw new Error("缺少要移动的分支名称或目标提交");
        const oldBranchSha = await resolveFullSha(`refs/heads/${branchName}`);
        const destSha = await resolveFullSha(destRef);
        if (oldBranchSha === destSha) {
          outputMsg = `分支 ${branchName} 已位于 ${destSha.slice(0, 7)}`;
          break;
        }
        if (!prevDetached && branchName === prevBranch) {
          ensureCleanWorktree(`移动当前分支 ${branchName}`);
          await runGit(repoRoot, ["reset", "--hard", destSha]);
        } else {
          await runGit(repoRoot, ["branch", "-f", branchName, destSha]);
        }
        recordCanvasUndo(repoId, {
          label: `恢复分支 ${branchName} 到 ${oldBranchSha.slice(0, 7)}`,
          action: "move_branch",
          prevBranch,
          prevDetached,
          prevHeadSha,
          movedBranch: branchName,
          prevBranchSha: oldBranchSha
        });
        outputMsg = `已将分支 ${branchName} 移动到 ${destSha.slice(0, 7)}`;
        break;
      }
      case "merge": {
        const source = cleanRefArg(args.target);
        if (!source) throw new Error("未指定要合并的源分支或提交");
        const destBranch = cleanRefArg(args.intoBranch) || prevBranch;
        if (prevDetached && !cleanRefArg(args.intoBranch)) {
          throw new Error("当前处于游离 HEAD 状态，请先切换到目标本地分支再执行合并");
        }
        const alreadyMerged = await runGit(repoRoot, ["merge-base", "--is-ancestor", source, `refs/heads/${destBranch}`], {
          allowFailure: true
        });
        if (alreadyMerged.code === 0) {
          throw new Error(`分支「${destBranch}」已包含「${source}」的全部提交，无需重复合并。`);
        }
        ensureCleanWorktree("合并 Merge");
        if (destBranch !== prevBranch || prevDetached) {
          await runGit(repoRoot, ["checkout", destBranch]);
        }
        const destBeforeSha = await resolveFullSha(`refs/heads/${destBranch}`);
        const mergeArgs = ["merge", args.noFf === false ? "--ff" : "--no-ff", "--no-edit", source];
        const res = await runGit(repoRoot, mergeArgs, { allowFailure: true });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResponse(`合并 ${source} → ${destBranch}`);
          if (conflictRes) return conflictRes;
          throw new Error((res.stderr || res.stdout || "Merge 失败").trim());
        }
        recordCanvasUndo(repoId, {
          label: `撤销合并 (${source} → ${destBranch})`,
          action: "merge",
          prevBranch,
          prevDetached,
          prevHeadSha,
          movedBranch: destBranch,
          prevBranchSha: destBeforeSha
        });
        outputMsg = `已将 ${source} 合并到 ${destBranch}`;
        break;
      }
      case "rebase": {
        const ontoRef = cleanRefArg(args.startPoint);
        if (!ontoRef) throw new Error("未指定 Rebase 目标基准分支或提交");
        const targetBranch = cleanRefArg(args.target) || prevBranch;
        if (prevDetached && !cleanRefArg(args.target)) {
          throw new Error("当前处于游离 HEAD 状态，请先指定要变基的分支");
        }
        const alreadyBased = await runGit(repoRoot, ["merge-base", "--is-ancestor", ontoRef, `refs/heads/${targetBranch}`], {
          allowFailure: true
        });
        if (alreadyBased.code === 0) {
          throw new Error(`分支「${targetBranch}」已经在「${ontoRef}」的基础上，无需执行变基（Rebase）。`);
        }
        ensureCleanWorktree("变基 Rebase");
        if (targetBranch !== prevBranch || prevDetached) {
          await runGit(repoRoot, ["checkout", targetBranch]);
        }
        const targetBeforeSha = await resolveFullSha(`refs/heads/${targetBranch}`);
        const res = await runGit(repoRoot, ["-c", "core.editor=true", "rebase", ontoRef], {
          allowFailure: true,
          timeoutMs: 45_000
        });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResponse(`变基 ${targetBranch} → ${ontoRef}`);
          if (conflictRes) return conflictRes;
          throw new Error((res.stderr || res.stdout || "Rebase 失败").trim());
        }
        recordCanvasUndo(repoId, {
          label: `撤销 Rebase (${targetBranch})`,
          action: "rebase",
          prevBranch,
          prevDetached,
          prevHeadSha,
          movedBranch: targetBranch,
          prevBranchSha: targetBeforeSha
        });
        outputMsg = `已将 ${targetBranch} 变基（Rebase）到 ${ontoRef} 之后`;
        break;
      }
      case "cherry_pick": {
        const commitSha = cleanRefArg(args.target);
        if (!commitSha) throw new Error("未指定要摘取的提交");
        const destBranch = cleanRefArg(args.intoBranch) || prevBranch;
        if (prevDetached && !cleanRefArg(args.intoBranch)) {
          throw new Error("当前处于游离 HEAD 状态，请先切换到目标分支再摘取提交");
        }
        const alreadyContained = await runGit(repoRoot, ["merge-base", "--is-ancestor", commitSha, `refs/heads/${destBranch}`], {
          allowFailure: true
        });
        if (alreadyContained.code === 0) {
          throw new Error(`分支「${destBranch}」已包含提交 ${commitSha.slice(0, 7)}，无需重复摘取（Cherry-pick）。`);
        }
        ensureCleanWorktree("摘取提交 Cherry-pick");
        if (destBranch !== prevBranch || prevDetached) {
          await runGit(repoRoot, ["checkout", destBranch]);
        }
        const destBeforeSha = await resolveFullSha(`refs/heads/${destBranch}`);
        const res = await runGit(repoRoot, ["cherry-pick", commitSha], { allowFailure: true });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResponse(`Cherry-pick ${commitSha.slice(0, 7)}`);
          if (conflictRes) return conflictRes;
          throw new Error((res.stderr || res.stdout || "Cherry-pick 失败").trim());
        }
        recordCanvasUndo(repoId, {
          label: `撤销 Cherry-pick (${commitSha.slice(0, 7)})`,
          action: "cherry_pick",
          prevBranch,
          prevDetached,
          prevHeadSha,
          movedBranch: destBranch,
          prevBranchSha: destBeforeSha
        });
        outputMsg = `已将提交 ${commitSha.slice(0, 7)} 摘取到 ${destBranch}`;
        break;
      }
      case "abort_in_progress": {
        const inProgress = await detectInProgressGitOp(repoRoot);
        if (!inProgress.kind) {
          outputMsg = "当前没有进行中的合并或变基操作";
          break;
        }
        if (inProgress.kind === "rebase") await runGit(repoRoot, ["rebase", "--abort"]);
        else if (inProgress.kind === "merge") await runGit(repoRoot, ["merge", "--abort"]);
        else await runGit(repoRoot, ["cherry-pick", "--abort"]);
        outputMsg = "已中止当前冲突操作并恢复到操作前状态";
        break;
      }
      case "continue_in_progress": {
        const inProgress = await detectInProgressGitOp(repoRoot);
        if (!inProgress.kind) {
          outputMsg = "当前没有待继续的合并或变基操作";
          break;
        }
        if (inProgress.conflictedFiles.length > 0) {
          throw new Error(`仍有 ${inProgress.conflictedFiles.length} 个冲突文件未标记解决：${inProgress.conflictedFiles.slice(0, 4).join(", ")}`);
        }
        const subCmd =
          inProgress.kind === "rebase"
            ? ["rebase", "--continue"]
            : inProgress.kind === "merge"
              ? ["merge", "--continue"]
              : ["cherry-pick", "--continue"];
        const res = await runGit(repoRoot, ["-c", "core.editor=true", ...subCmd], { allowFailure: true });
        if (res.code !== 0) {
          const conflictRes = await buildConflictResponse("继续操作");
          if (conflictRes) return conflictRes;
          throw new Error((res.stderr || res.stdout || "继续操作失败").trim());
        }
        outputMsg = "已完成合并/变基操作";
        break;
      }
      case "undo_canvas_action": {
        const stack = state.canvasUndoMap[repoId] ?? [];
        const entry = stack[0];
        if (!entry) throw new Error("暂无可撤销的画布操作记录");
        const inProgress = await detectInProgressGitOp(repoRoot);
        if (inProgress.kind) {
          throw new Error("当前正处于冲突状态，请先点击「中止恢复 (--abort)」");
        }
        const needsHeadChange = entry.prevHeadSha !== prevHeadSha || entry.prevBranch !== prevBranch || entry.prevDetached !== prevDetached;
        if (needsHeadChange) {
          ensureCleanWorktree("撤销上一步");
        }
        if (entry.movedBranch && entry.prevBranchSha) {
          if (!prevDetached && entry.movedBranch === prevBranch) {
            await runGit(repoRoot, ["reset", "--hard", entry.prevBranchSha]);
          } else {
            await runGit(repoRoot, ["branch", "-f", entry.movedBranch, entry.prevBranchSha]);
          }
        }
        if (entry.prevDetached) {
          await runGit(repoRoot, ["checkout", entry.prevHeadSha]);
        } else {
          const curAfter = await runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true });
          if (curAfter.stdout.trim() !== entry.prevBranch) {
            await runGit(repoRoot, ["checkout", entry.prevBranch]);
          }
        }
        state.canvasUndoMap[repoId] = stack.slice(1);
        saveState();
        outputMsg = `已执行：${entry.label}`;
        break;
      }
      case "fetch": {
        const res = await runGit(repoRoot, ["fetch", "--all", "--prune"], { timeoutMs: 45_000 });
        outputMsg = (res.stdout || res.stderr).trim() || "已完成 git fetch --all --prune";
        break;
      }
      case "pull": {
        const res = await runGit(repoRoot, ["pull", "--ff-only"], { timeoutMs: 45_000 });
        outputMsg = (res.stdout || res.stderr).trim() || "已完成 git pull --ff-only";
        break;
      }
      case "stash_push": {
        const msg = (args.message || "").trim() || `Git Graph WIP (${new Date().toLocaleTimeString()})`;
        const res = await runGit(repoRoot, ["stash", "push", "-u", "-m", msg]);
        outputMsg = (res.stdout || res.stderr).trim() || "已暂存工作区改动 (Stash)";
        break;
      }
      case "stash_pop": {
        const res = await runGit(repoRoot, ["stash", "pop"]);
        outputMsg = (res.stdout || res.stderr).trim() || "已恢复最近一次 Stash";
        break;
      }
    }

    const updated = await inspectLocalPath(repoRoot);
    return {
      content: [{ type: "text", text: outputMsg }],
      structuredContent: {
        ok: true,
        message: outputMsg,
        local: updated,
        recentPaths: state.recentPaths
      }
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
      op: z.enum([
        "graph_capabilities",
        "graph_history",
        "graph_details",
        "graph_compare",
        "graph_diff",
        "commits_feed",
        "commit_diff",
        "save_token"
      ]),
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
      token: z.string().optional()
    },
    _meta: APP_ONLY_META
  },
  async (args) => {
    if (args.op === "save_token") {
      state.githubToken = args.token?.trim() || undefined;
      githubProviders.clear();
      saveState();
      return {
        content: [{ type: "text", text: "Token updated" }],
        structuredContent: { ok: true, hasGithubToken: Boolean(getEffectiveToken()) }
      };
    }

    const slug = normalizeGitHubSlug(args.repo || state.activeRemote || DEFAULT_REMOTES[0]);
    state.activeMode = "remote";
    const provider = getGitHubProvider(slug, Boolean(args.resetCache));
    const [owner, repo] = slug.split("/");

    let data: unknown;
    switch (args.op) {
      case "graph_capabilities":
        data = await provider.getCapabilities();
        break;
      case "graph_history":
        data = await provider.getHistory(args.query ?? {});
        break;
      case "graph_details":
        data = await provider.getCommitDetails(slug, args.revision as GitGraphRevision);
        break;
      case "graph_compare":
        data = await provider.compare(slug, args.base as GitGraphRevision, args.head as GitGraphRevision);
        break;
      case "graph_diff":
        data = await provider.getFileDiff(
          slug,
          args.base as GitGraphRevision,
          args.head as GitGraphRevision,
          args.path || ""
        );
        break;
      case "commits_feed": {
        const repoMeta = await fetchGitHubApi<any>(`/repos/${owner}/${repo}`);
        const activeRef = args.ref?.trim() || repoMeta.default_branch || "main";
        const page = Math.max(1, args.page || 1);
        const perPage = Math.min(50, Math.max(5, args.perPage || 25));
        const [commits, branches] = await Promise.all([
          fetchGitHubApi<any[]>(
            `/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(activeRef)}&per_page=${perPage}&page=${page}`
          ),
          fetchGitHubApi<any[]>(`/repos/${owner}/${repo}/branches?per_page=100`).catch(() => [])
        ]);
        data = {
          repo: slug,
          defaultBranch: repoMeta.default_branch,
          stars: repoMeta.stargazers_count,
          description: repoMeta.description,
          activeRef,
          page,
          hasMore: commits.length === perPage,
          branches: branches.map((b: any) => b.name),
          commits
        };
        break;
      }
      case "commit_diff": {
        const baseStr = typeof args.base === "string" ? args.base.trim() : "";
        const headStr = typeof args.head === "string" ? args.head.trim() : "";
        if (baseStr && headStr) {
          const cmp = await fetchGitHubApi<any>(
            `/repos/${owner}/${repo}/compare/${encodeURIComponent(baseStr)}...${encodeURIComponent(headStr)}`
          );
          data = { ...cmp, repo: slug, mode: "compare", baseRef: baseStr, headRef: headStr };
        } else {
          const sha = (args.sha || headStr || "HEAD").trim();
          const commitObj = await fetchGitHubApi<any>(`/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}`);
          const parentSha = commitObj.parents?.[0]?.sha || "";
          data = {
            repo: slug,
            mode: "single",
            html_url: commitObj.html_url,
            diff_url: commitObj.html_url ? `${commitObj.html_url}.diff` : "",
            patch_url: commitObj.html_url ? `${commitObj.html_url}.patch` : "",
            base_commit: {
              sha: parentSha || "root",
              html_url: parentSha ? `https://github.com/${slug}/commit/${parentSha}` : "",
              commit: {
                message: parentSha ? `Parent commit ${parentSha.slice(0, 7)}` : "Initial commit root",
                author: { name: commitObj.commit?.author?.name || "", date: commitObj.commit?.author?.date || "" }
              },
              author: commitObj.author
            },
            commits: [commitObj],
            total_commits: 1,
            files: (commitObj.files || []).slice(0, 80)
          };
        }
        break;
      }
    }

    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        repo: slug,
        recentRemotes: state.recentRemotes,
        data
      }
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[git-graph-mcp] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
