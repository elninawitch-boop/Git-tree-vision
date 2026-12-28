# Changelog

All notable changes to **Git Tree Vision** are documented in this file.

## [1.0.0] - 2026-12-28

Initial security-hardened and test-verified release of Git Tree Vision for Google Antigravity MCP Apps.

### Added

- **Interactive Git canvas (`交互画布`)**: left-to-right topological DAG layout with drag-and-drop Merge, Rebase, Cherry-pick, and branch-move animated previews, 4-edge adaptive auto-scrolling, two-point pair selection (`Shift+Click` / `双选操作`), separated child branch lanes with forked `WORKTREE` tracking (`src/ui/canvas-layout.ts`), persistent undo stack, and conflict status bar.
- **Commit, Push, and terminal launch**: visual Commit modal with selective file staging, non-ASCII path support (`git status --porcelain=v1 -z -uall`), Summary + Description fields, and `Ctrl+Enter` submit; Push modal with ahead counts (`Push ↑N` / `Push (首次)`) and automatic `-u`; native system terminal launch (`>_ 终端`).
- **History graph, themes, and remote GitHub views**: `<web-git-graph>` commit table with lane-colored description dots (`.lane-dot`, fixed `8px × 8px` footprint on both normal and `HEAD` rows), pure black/white theme toggle, optional spring tactile feedback, and Remote GitHub swimlane/commit-feed/Hunk-Diff views.
- **Decoupled 3-layer architecture**: platform-agnostic `GitWorkbenchEngine` (`src/core/git-actions.ts`), thin MCP adapter (`src/server.ts`, 7 tools), and `Transport` abstraction (`src/ui/transport.ts`).
- **Automated testing and CI**: 52 Node 22 tests across 14 suites (`npm test`), MCP stdio verifier (`npm run verify`), `.gitattributes` LF normalization, and Ubuntu + Windows GitHub Actions workflow (`.github/workflows/ci.yml`).
- **Upstream tracking**: documented `vendor/web-git-graph` license, selectors, and local customizations in `vendor/web-git-graph/UPSTREAM.md`, plus Shadow DOM selector warning in `src/ui/tactile.ts`.

### Security & Hardening

- Removed the unused `run_terminal_command` tool action and added an exhaustive `default:` throw in `runGitAction`.
- Escaped branch names in branch-pill `title` attributes via pure `renderBranchPillHtml` / `escapeHtml` (`&#39;` included) to prevent HTML attribute injection.
- Isolated selective commits using a private temporary `GIT_INDEX_FILE` and `--literal-pathspecs` so unrelated staged files remain intact on both success and failure.
- Stopped persisting GitHub tokens by default: session tokens live in memory only, existing credentials are reused in order (`GITHUB_TOKEN` -> `gh auth token` -> Git credential helper), `secrets.json` (`0600`) is opt-in only, `state.json` never stores tokens, and HTTPS push retry auth uses `GIT_CONFIG_COUNT` env injection instead of argv.
- Verified target branch tip SHA (`resultSha`) before `undo_canvas_action` rollback and refused legacy undo entries missing `resultSha`.
- Added cross-process `state.json.lock` protection with per-acquisition ownership token, stale-lock content re-check, 8s deadline budget, jittered backoff, and `stderr` diagnostics on persistence failure.
- Replaced Windows `cmd.exe` / `Set-Location` terminal fallback with direct `powershell.exe -NoExit` launched via `cwd` (via pure `buildTerminalLaunch` helper).
- Replaced all 8 `z.any()` fields in `src/server.ts` with protocol-aligned Zod schemas (`src/mcp-schemas.ts`) and upgraded `zod` to `^4.6.7` (0 production audit vulnerabilities).
- Added 15s timeout to GitHub API requests, fixed `localGraphOp` `repoPath` fallback, deduplicated `state.json` writes, keyed GitHub provider cache by `slug` only, parallelized `buildLocalRichDiff` (concurrency 4), and added `maxRetries: 5, retryDelay: 100` to temp-dir cleanup in test/verify scripts.

### Distribution Note

Prebuilt `dist/app.html` and `dist/server.mjs` remain committed in the repository for direct Antigravity plugin installation (`docs/install.md`), verified reproducible on CI via `git diff --exit-code -- dist`. Building from source is supported via `npm ci && npm run build`.
