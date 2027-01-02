# Git Tree Vision

**English** | [简体中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)
[![MCP App](https://img.shields.io/badge/MCP-App-000000.svg)](https://modelcontextprotocol.io/)

Interactive Git branch graph, drag-and-drop Merge/Rebase preview canvas, Commit/Push modal, live auto-refresh, and GitHub commit/diff viewer — packaged as a Google Antigravity MCP App with a standalone local web mode (`npm run web`).

![Interactive Git canvas drag-and-drop Merge and Rebase preview](./assets/demo-canvas.gif)

## What it does

- **Interactive Git canvas (`交互画布`)**
  - Smart large-repo commit windowing (`--first-parent` spine + merged side-branch arcs + active unmerged branches) with left-edge `⋯` ancestor expansion, `窗口外分支` modal, `回到 HEAD 窗口` reset, and time/author/path scope filters (`--since`, `--until`, `--author`, `-- <path>`).
  - 2D viewport culling & DOM/SVG pooling (`< 300` mounted nodes cap), collapsible corner minimap, full bird's-eye overview mode (`🗺 鸟瞰总览`), `Alt+Drag` repeated sub-region box-zoom (both on the detail canvas and inside the minimap viewport box), `Alt+Click` zoom, `Alt/Ctrl+Wheel` cursor-anchored zoom, and clickable `100%` zoom reset.
  - Drag a branch sticky note, `HEAD`, or commit node onto another target to preview Merge, Rebase, Cherry-pick, or branch-pointer moves before running Git, with adaptive 4-edge auto-scrolling and SSE refresh deferral while dragging or animating.
  - `Shift+Click` (or the `双选操作` toolbar toggle) pairs two branches or commits across wide graphs without dragging.
  - Persistent undo stack (`撤销`) for canvas branch operations and an in-progress conflict bar for `--abort` / `--continue`, plus an AI conflict action that sends a structured conflict summary message to the host chat rather than modifying files directly.
- **Commit, hunk staging, Push, and terminal launch**
  - Dual-pane Commit modal lists modified, added, deleted, renamed, and untracked files (including non-ASCII paths via `git status --porcelain=v1 -z -uall`) with a live side-by-side Diff preview, per-hunk `+ 暂存此块` / `− 取消暂存` staging (`git apply --cached`, anchored by `diffHash` + hunk header), quick whole-file stage/unstage toggles, **Commit Staged (`仅提交已暂存`)**, Summary + Description fields, and `Ctrl+Enter` submit.
  - **Opt-in AI Diff Risk Summary & Commit Draft (`✨ AI 草稿`)**: off by default and triggered only on click; previews repository, scope, file list, byte size, and truncation notices before sending; automatically blocks sensitive files (`.env`, `*.pem`, `*.key`, `*credentials*`, `*secret*`, `.npmrc`, SSH keys) plus custom exclude patterns so their contents never enter prompts; prefers host MCP `sampling/createMessage` (`app_ai_generate_draft`), falls back to host chat (`sendMessage`) or offline clipboard Prompt copy with JSON/text paste-to-fill; **draft-only** (fills Summary/Description and never auto-commits).
  - Push button shows ahead count (`Push ↑N`) or first-push state (`Push (首次)`), runs `git push -u` when no upstream exists, warns on uncommitted changes, and retries HTTPS GitHub auth failures once using an ephemeral header from your saved token without writing to `.git/config`.
  - Clicking `>_ 终端` opens a native terminal window at the active working directory (`wt.exe` / `powershell.exe` on Windows, `Terminal` on macOS, common terminal emulators on Linux).

![Visual Commit and Push modal workflow](./assets/demo-commit-push.gif)

- **History graph, branch picker, Worktrees, search, auto-refresh, and remote GitHub views**
  - `<web-git-graph>` commit swimlane table with v2 topological frontier cursor pagination, `O(pageSize)` incremental layout, lane-colored description dots (`.lane-dot`), peeled annotated tags, branch filter, commit details drawer, and context menus for checkout, branch creation/deletion, Rich Diff, and attaching commit context to chat.
  - Compact searchable branch picker automatically replaces wide pill strips when a repository has more than 6 local branches, supporting `↑`/`↓`/`Enter`/`Esc` keyboard navigation, recent branch history, slashed-branch leaf highlighting, and remote branch filtering.
  - **Git Worktree manager (`Worktree`)**: list active/prunable worktrees, create linked worktrees (`-b` new branch, existing branch, or detached HEAD), switch into any worktree in one click, safely remove linked worktrees, and run `git worktree prune`.
  - **Commit search & canvas locate**: open `🔍 筛选` (`Ctrl+Shift+F`) to filter full repository history by keyword/SHA, author, relative file path, and branch/tag scope, and click **Locate in Canvas (`在画布中定位`)** to jump straight to any commit (even outside the current window); or type in the interactive canvas quick filter box to highlight in-window matches.
  - Live auto-refresh across both modes: a debounced `.git` and bounded working-tree watcher (`src/core/repo-watcher.ts`) prioritizes tracked dirty files and falls back to fast stat stamps on large untracked trees, pushing authenticated SSE events (`GET /api/events`) in standalone mode or serving idle-backoff `app_poll_state` polling (`2.5s → 5s → 8s`) in MCP mode.
  - Switch between pure black (`#000000`) and pure white (`#ffffff`) themes, with optional under-damped spring press feedback and click sound (`力反馈` / `静音`).
  - Remote GitHub tab combines a swimlane graph, paginated commit feed, and line-numbered Hunk Diff viewer (`Base...Head` or single commit).

![History graph, pure black and white theme toggle, and Rich Diff](./assets/demo-themes.gif)

## Architecture

The core engine has zero dependency on MCP or IDE APIs:

```text
src/core/git-actions.ts     Platform-agnostic GitWorkbenchEngine (JSON in, JSON out) + EngineContext seam
src/core/actions/*          Domain-split mutation handlers (branch, merge/rebase, commit/hunk, worktree, sync/stash)
src/core/*                  Core modules (repo-inspect, repo-watcher, repo-lock, worktree-diff, worktree-ops, commit-search, canvas-data, data-dir, state-io, token-store, github-client, types)
src/mcp-schemas.ts          Shared strict Zod schemas (zero z.any()) used by both MCP and HTTP servers
src/server.ts               Thin Antigravity MCP adapter (8 registered tools, incl. app_poll_state)
src/server-http.ts          Hardened localhost HTTP workbench server & authenticated SSE (/api/rpc, /api/events)
src/cli.ts                  Standalone CLI launcher (`npm run web` -> dist/cli.mjs)
src/ui/transport.ts         Host Transport interface (MCP App, VS Code Webview, HTTP RPC)
src/ui/app.ts & ui/*        Workbench shell, commit-modal, repo-sync, graph-context-menu, remote-view, worktree-diff-ui, worktree-modal, commit-search-modal, branch-picker, graph-providers, tactile Shadow DOM contract
src/ui/canvas*.ts           Interactive DAG canvas, lane layout, viewport culling & DOM pooling, minimap/overview & Alt box-zoom, live quick filter, edge auto-scroll, SVG preview modals
```

Core and UI modules (`src/core/*` and `src/ui/*`) call `transport.invoke(...)` and stay strictly decoupled from MCP/Zod (enforced by `test/security-ui.test.mjs`). `dist/cli.mjs` (`npm run web` / `node dist/cli.mjs`) runs the standalone local HTTP server via `HttpStandaloneTransport`; `VsCodeWebviewTransport` is a prepared adapter without a VS Code extension host in this repository yet.

## Limits

- Git operations run non-interactively (`GIT_TERMINAL_PROMPT=0`). If SSH keys or Git Credential Manager are not already set up, configure a GitHub token inside the remote tab or use `>_ 终端` to sign in manually.
- Force push is omitted; non-fast-forward rejections prompt you to pull first.
- Canvas undo (`撤销`) verifies the target branch tip still matches the SHA recorded right after the operation; it refuses automatic rollback if new commits were added later, the branch was deleted/renamed, or the entry is a legacy entry without `resultSha`. Mutating Git actions are serialized per repository (in-process queue + cross-process `gtv-op.lock`) and hunk staging verifies `diffHash` + hunk header before applying patches.
- GitHub API calls without a token are limited to 60 requests/hour; a token raises the limit to 5,000/hour and enables private repositories. **Tokens are not written to disk by default**: a token entered in the Token dialog lives in memory for the current session only. The plugin also reuses credentials you already have, in this order: `GITHUB_TOKEN` environment variable → `gh auth token` (GitHub CLI) → the Git credential helper (Git Credential Manager / Keychain / libsecret). Only when you tick "Remember on this machine" in the dialog is the token stored in `secrets.json` inside the local plugin data directory (outside the repository, user-only file permissions); it is never written to `state.json`.
- Automatic remote slug matching (`extractGitHubSlug`) only recognizes `github.com` URLs; self-hosted GitHub Enterprise domains are not auto-detected.
- On Windows, Antigravity's plugin scanner skips NTFS directory junctions (`mklink /J`). Use a real directory copy instead.

## Install into Antigravity

> **AI-assisted install:** open a new Antigravity chat and send:
> ```text
> Please install Git Tree Vision by following https://github.com/elninawitch-boop/Git-tree-vision/blob/main/docs/install.md
> ```
> See [docs/install.md](./docs/install.md) for full instructions, updating, uninstalling, and troubleshooting. You can review it before asking an AI assistant to follow it.

Prebuilt `dist/server.mjs`, `dist/app.html`, and `dist/cli.mjs` are included in the repository. On Windows you can simply double-click **`一键安装.bat`** (runs `scripts/install.ps1`). To build from source instead, run `npm ci && npm run build`.

1. Copy or clone this repository into the Antigravity plugins directory:
   - **Windows**: `%USERPROFILE%\.gemini\config\plugins\git-graph`
   - **macOS / Linux**: `~/.gemini/config/plugins/git-graph`
2. After pulling updates or rebuilding on Windows, copy `dist\` into the real plugin directory:
   ```powershell
   Copy-Item "E:\Git-tree-vision\dist\*" "$env:USERPROFILE\.gemini\config\plugins\git-graph\dist\" -Force
   ```
3. Open **Git Graph** from the right auxiliary pane (`+` menu) or the left **Plugins** sidebar, or ask the agent to call `open_git_graph`.

## Standalone local web mode

You can run Git Tree Vision directly in a local browser without Antigravity:

```bash
npm run web
# or
node dist/cli.mjs [repo-path] [--port=0] [--no-open]
```

Security controls enforced unconditionally on the local HTTP server (`src/server-http.ts`):

- Binds strictly to `127.0.0.1` (default port `0`, auto-assigned).
- Strict `Host` (`127.0.0.1:<port>` / `localhost:<port>`) and `Origin` checks (`403`).
- `POST` + `Content-Type: application/json` only on `/api/rpc` (`405` / `415`).
- Per-launch random token passed via the URL `#fragment` (stripped from the address bar on connect) and verified via `X-GTV-Token` with `crypto.timingSafeEqual` (`401`).
- No `Access-Control-Allow-*` headers emitted on any response; strict CSP with `frame-ancestors 'none'`.

Differences vs MCP App mode: host-only actions ("Attach commit to chat", "Ask AI", "Open file in editor") are hidden in standalone browser mode. Once the Antigravity plugin has started at least once, `npm run web` automatically discovers and shares the same plugin data directory (`state.json`, protected by `state.json.lock`); pass `--data_dir=<dir>` or set `GTV_DATA_DIR` to override it. External Git changes auto-refresh in both modes (authenticated SSE `GET /api/events` in standalone HTTP mode; lightweight `app_poll_state` polling in MCP App mode).

## Local development

Requires **Node.js 22+** and **Git**:

```bash
npm install
npx tsc --noEmit
npm test
npm run build
npm run verify
npm run e2e
```

`npm test` runs the Node 22 automated test suite (`scripts/run-tests.mjs`). `npm run build` outputs self-contained `dist/app.html` (Vite singlefile), `dist/server.mjs`, and `dist/cli.mjs` (esbuild, Node 22 ESM). `npm run verify` runs `scripts/verify-mcp.mjs` against a temporary Git repository over stdio. `npm run e2e` runs the headless Chromium smoke suite (`e2e/smoke.mjs`) against the standalone HTTP server.

## Credits

Built on two MIT-licensed open-source projects (full license texts in [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)):

- **[GIS-Info/web-git-graph](https://github.com/GIS-Info/web-git-graph)** (Copyright © 2026 kian-zh) — `<web-git-graph>` Web Component, `LocalGitBackend`, and `GitHubGitGraphProvider`.
- **[apigene/mcp-apps](https://github.com/apigene/mcp-apps)** (Copyright © 2024 Apigene) — Commit feed and Hunk Diff UI structure adapted from `github-list-commits` and `github-commit-diff`.

## License

[MIT License](./LICENSE)
