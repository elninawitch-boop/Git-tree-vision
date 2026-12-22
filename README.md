# Git Tree Vision

**English** | [简体中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)
[![MCP App](https://img.shields.io/badge/MCP-App-000000.svg)](https://modelcontextprotocol.io/)

Interactive Git branch graph, drag-and-drop Merge/Rebase preview canvas, Commit/Push modal, and GitHub commit/diff viewer packaged as a Google Antigravity MCP App.

![Interactive Git canvas drag-and-drop Merge and Rebase preview](./assets/demo-canvas.gif)

## What it does

- **Interactive Git canvas (`交互画布`)**
  - Left-to-right DAG layout of recent commits, local branches, remote tracking pointers, and uncommitted worktree state.
  - Drag a branch sticky note, `HEAD`, or commit node onto another target to preview Merge, Rebase, Cherry-pick, or branch-pointer moves before running Git.
  - Adaptive 4-edge auto-scrolling while dragging near or past the viewport border.
  - `Shift+Click` (or the `双选操作` toolbar toggle) pairs two branches or commits across wide graphs without dragging.
  - Persistent undo stack (`撤销`) for canvas branch operations and an in-progress conflict bar for `--abort` / `--continue` / AI-assisted conflict resolution.
- **Commit, Push, and terminal launch**
  - Commit modal lists modified, added, deleted, renamed, and untracked files (including non-ASCII paths via `git status --porcelain=v1 -z -uall`) with selective staging, Summary + Description fields, and `Ctrl+Enter` submit.
  - Push button shows ahead count (`Push ↑N`) or first-push state (`Push (首次)`), runs `git push -u` when no upstream exists, warns on uncommitted changes, and retries HTTPS GitHub auth failures once using an ephemeral header from your saved token without writing to `.git/config`.
  - Clicking `>_ 终端` opens a native terminal window at the active working directory (`wt.exe` / `powershell.exe` on Windows, `Terminal` on macOS, common terminal emulators on Linux).

![Visual Commit and Push modal workflow](./assets/demo-commit-push.gif)

- **History graph, themes, and remote GitHub views**
  - `<web-git-graph>` commit swimlane table with branch filter, commit details drawer, and context menus for checkout, branch creation/deletion, Rich Diff, and attaching commit context to chat.
  - Switch between pure black (`#000000`) and pure white (`#ffffff`) themes, with optional under-damped spring press feedback and click sound (`力反馈` / `静音`).
  - Remote GitHub tab combines a swimlane graph, paginated commit feed, and line-numbered Hunk Diff viewer (`Base...Head` or single commit).

![History graph, pure black and white theme toggle, and Rich Diff](./assets/demo-themes.gif)

## Architecture

The core engine has zero dependency on MCP or IDE APIs:

```text
src/core/git-actions.ts   Platform-agnostic GitWorkbenchEngine (JSON in, JSON out)
src/server.ts             Thin Antigravity MCP adapter (7 registered tools)
src/ui/transport.ts       Host Transport interface (MCP App, VS Code Webview, HTTP RPC)
src/ui/app.ts             Workbench shell, branch controls, Commit/Push/Browse modals
src/ui/canvas.ts          Interactive DAG canvas, edge auto-scroll, preview modals
```

`src/ui/app.ts` and `src/ui/canvas.ts` call `transport.invoke(...)` instead of importing `@modelcontextprotocol/ext-apps` directly, so the same frontend bundle (`dist/app.html`) runs inside MCP Apps, a VS Code Webview, or a standalone local HTTP server.

## Limits

- Git operations run non-interactively (`GIT_TERMINAL_PROMPT=0`). If SSH keys or Git Credential Manager are not already set up, configure a GitHub token inside the remote tab or use `>_ 终端` to sign in manually.
- Force push is omitted; non-fast-forward rejections prompt you to pull first.
- GitHub API calls without a token are limited to 60 requests/hour (private repositories and higher limits up to 5,000 requests/hour require a PAT stored in local plugin data, outside the repository).
- On Windows, Antigravity's plugin scanner skips NTFS directory junctions (`mklink /J`). Use a real directory copy instead.

## Install into Antigravity

> **AI-assisted install:** open a new Antigravity chat and send:
> ```text
> Please install Git Tree Vision by following https://github.com/elninawitch-boop/Git-tree-vision/blob/main/docs/install.md
> ```
> See [docs/install.md](./docs/install.md) for full instructions, updating, uninstalling, and troubleshooting.

Prebuilt `dist/server.mjs` and `dist/app.html` are included in the repository.

1. Copy or clone this repository into the Antigravity plugins directory:
   - **Windows**: `%USERPROFILE%\.gemini\config\plugins\git-graph`
   - **macOS / Linux**: `~/.gemini/config/plugins/git-graph`
2. After pulling updates or rebuilding on Windows, copy `dist\` into the real plugin directory:
   ```powershell
   Copy-Item "E:\Git-tree-vision\dist\*" "$env:USERPROFILE\.gemini\config\plugins\git-graph\dist\" -Force
   ```
3. Open **Git Graph** from the right auxiliary pane (`+` menu) or the left **Plugins** sidebar, or ask the agent to call `open_git_graph`.

## Local development

Requires **Node.js 22+** and **Git**:

```bash
npm install
npx tsc --noEmit
npm run build
npm run verify
```

`npm run build` outputs self-contained `dist/app.html` (Vite singlefile) and `dist/server.mjs` (esbuild, Node 22 ESM). `npm run verify` runs `scripts/verify-mcp.mjs` against a temporary Git repository over stdio.

## Credits

Built on two MIT-licensed open-source projects (full license texts in [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)):

- **[GIS-Info/web-git-graph](https://github.com/GIS-Info/web-git-graph)** (Copyright © 2026 kian-zh) — `<web-git-graph>` Web Component, `LocalGitBackend`, and `GitHubGitGraphProvider`.
- **[apigene/mcp-apps](https://github.com/apigene/mcp-apps)** (Copyright © 2024 Apigene) — Commit feed and Hunk Diff UI structure adapted from `github-list-commits` and `github-commit-diff`.

## License

[MIT License](./LICENSE)
