# Changelog

All notable changes to **Git Tree Vision** are documented in this file.

## [1.3.0] - 2027-01-02

Large-repository smart windowing, topological frontier cursor pagination, 2D viewport culling & DOM pooling, collapsible corner minimap, bird's-eye overview with `Alt` box-zoom, scope filters, Search-to-Canvas locate, and large-repo Watcher/polling synergy.

### Added

- **Smart Commit Windowing & Boundary Anchors** (`src/core/canvas-data.ts`, `src/ui/canvas-layout.ts`, `src/ui/canvas.ts`): `--first-parent` continuous spine (`mainCount` default `40`, range `8–80`) paired with short merged side-branch arc recovery (capped at 6 merges / 24 side commits) and ranked active unmerged side branches; left-edge `⋯` ancestor expansion handle with OID-deduplicated merge (`mergeCanvasWindowData`); full-ref `inWindow` annotations with a `窗口外分支` modal and `回到 HEAD 窗口` reset; collapsible `windowMeta.linearSegments` metadata prepared for future branch folding.
- **Topological Frontier Cursor Pagination & Incremental Table Layout** (`vendor/web-git-graph/node/src/backend.ts`, `vendor/web-git-graph/web/src/layout.ts`, `vendor/web-git-graph/web/src/web-component.ts`): replaced offset/`--skip` pagination with v2 base64url topological frontier cursors (`{ v: 2, r, a, f?, sid? }`, resilient across concurrent commits and engine restarts); added `O(pageSize)` `appendGitGraphLayout()` and 64-row `#segmentBuckets` canvas rendering.
- **2D Viewport Culling, DOM/SVG Pooling, Corner Minimap, Bird's-Eye Overview & `Alt` Box-Zoom** (`src/ui/canvas-viewport.ts`, `src/ui/canvas-overview.ts`, `src/ui/canvas.ts`): pooled `.ic-node-anchor` & SVG `.ic-edge` recycling with `requestAnimationFrame`-throttled culling (strict `< 300` mounted node cap) and pinned dragging/selected/pair-source/hover-target nodes; responsive collapsible corner minimap with clamped viewport frame; full bird's-eye overview mode (`🗺 鸟瞰总览`); `Alt + Drag` repeated sub-region box-zoom (both on detail canvas and inside minimap viewport box), `Alt + Click` zoom, `Alt/Ctrl + Wheel` cursor-anchored zoom, and clickable `100%` zoom reset; SSE refresh deferral during drags, gestures, and camera animations.
- **Canvas Scope Filters & Search → Canvas Locate** (`src/core/canvas-data.ts`, `src/ui/commit-search-modal.ts`, `src/ui/canvas.ts`): safe `--since` / `--until` / `--author` / `-- <path>` scope filters with toolbar time-granularity selector, scope modal, and one-click clear banner (`--literal-pathspecs`, `--topo-order` fallback for author/path); every Commit Search result now includes a **Locate in Canvas (`在画布中定位`)** button that closes the modal, switches to the canvas, re-anchors out-of-window commits onto lane 0, centers smoothly, and flashes a pulse highlight.

### Performance & Benchmarks

- **Iterative DAG layout & precomputed remote lookup** (`src/ui/canvas-layout.ts`): replaced recursive DFS with an explicit iterative stack and precomputed remote branch suffix lookup before sorting — **50,000-commit linear layout in ~193ms** (0 stack overflow, 0 collisions) and **5,000-commit random multi-branch DAG layout in ~44ms**.
- **Large-repo windowing & pagination benchmarks** (`test/large-repo-benchmark.test.mjs`, `test/history-pagination.test.mjs`):
  - **5,050-commit multi-branch/merge/tag repo**: **52** first-screen commits (≤ 100), 5 consecutive ancestor expansions and 5 consecutive cursor history pages with **0 duplicate OIDs** and intact branch/tag refs.
  - **50,000-commit linear chain**: **40** first-screen commits (≤ 100), 5 consecutive ancestor expansions and 5 consecutive cursor history pages with **0 duplicate OIDs**.
  - **2,000+ row incremental table layout**: **0.46ms–1.42ms** per appended page.
- **Large-repo Watcher & polling synergy** (`src/core/repo-watcher.ts`, `src/ui/repo-sync.ts`): `computeRepoVersion` prioritizes tracked modified files ahead of large untracked trees, falls back to fast `size+mtimeMs` stat stamps when untracked count exceeds 100 or files exceed 64KB (1MB total cap), and MCP `app_poll_state` polling applies idle backoff (`2.5s → 5s → 8s` cap).

### Refactored & Fixed

- Split `src/core/git-actions.ts` (`< 1000` lines) into `src/core/actions/*`, `data-dir.ts`, and `state-io.ts`, and slimmed `src/ui/modals.ts` (`< 500` lines) & `src/ui/app.ts` (`< 1000` lines) by extracting `commit-modal.ts`, `repo-sync.ts`, `graph-context-menu.ts`, and `remote-view.ts`.
- Restored the original branch after temporary switches on non-current `merge`/`rebase`/`cherry_pick` completion or non-conflict errors; fixed narrow-window Commit modal Description/hint overlap; tightened `commitBusy` and `hunkActionBusy` duplicate-submit guards; parallelized `unmerged` ref fetching with the spine query.

### Distribution Note

Prebuilt `dist/app.html`, `dist/server.mjs`, and `dist/cli.mjs` are committed with pure LF line endings for direct Antigravity plugin installation (`docs/install.md`) and standalone `npm run web` usage, verified reproducible on CI via `git diff --exit-code -- dist`.

## [1.2.0] - 2026-12-29

Working-tree file Diff & hunk-level staging, Git Worktree manager, repository commit search & canvas live quick filter, per-repository concurrency serialization, and automatic CI E2E.

### Added

- **Working-tree file Diff & hunk-level staging** (`src/core/worktree-diff.ts`, `src/ui/worktree-diff-ui.ts`, `src/ui/modals.ts`): upgraded the Commit modal to a responsive split-pane view showing live unstaged, staged, and untracked file diffs with line numbers and per-hunk `+ 暂存此块` / `− 取消暂存` actions (`git apply --cached` / `--reverse`), quick whole-file stage/unstage toggles, and a **Commit Staged (`仅提交已暂存`)** button (`stagedOnly: true`) that commits only indexed changes while keeping remaining unstaged edits intact.
- **Git Worktree manager** (`src/core/worktree-ops.ts`, `src/ui/worktree-modal.ts`): added a toolbar `Worktree` modal (with live active worktree count badge) to list worktrees, create new linked worktrees (new `-b` branch, existing branch, or detached HEAD with sibling path suggestions), switch active workbench context in one click, remove linked worktrees safely (blocking main/current/unregistered paths), and prune stale records.
- **Commit search & canvas live quick filter** (`src/core/commit-search.ts`, `src/ui/commit-search-modal.ts`, `src/ui/canvas.ts`): added `🔍 筛选` (`Ctrl+Shift+F`) full-history search by keyword/SHA prefix, author, relative file path, and branch/tag ref (using `--no-optional-locks`, `--literal-pathspecs`, `--fixed-strings`, and `--`), plus an in-place interactive canvas quick filter (`#ic-filter-input`) that highlights matches and dims non-matching nodes without re-rendering DOM or losing input focus.
- **Shared strict Zod schemas** (`src/mcp-schemas.ts`): extracted `gitActionInputSchema` and `commitSearchFilterSchema` so `src/server.ts` and `src/server-http.ts` share identical strict validation with zero `z.any()`.
- **Automated CI E2E** (`.github/workflows/ci.yml`, `e2e/smoke.mjs`, `e2e/cdp-driver.mjs`): enabled automatic headless Chrome E2E on `push` to `main`, `pull_request`, and `workflow_dispatch` with 10-minute job timeouts, `--disable-dev-shm-usage`, and 9 smoke checks covering hunk staging, Worktree modal, commit search, and canvas quick filter.

### Security & Reliability

- **Per-repository mutation serialization** (`src/core/repo-lock.ts`): added an in-process FIFO Promise queue combined with a cross-process atomic lock file (`<commonDir>/gtv-op.lock`, falling back to `<dataDir>/repo-locks/<hash>.lock`, with 5s heartbeat, stale-lock content verification, strict ownership release, and `AsyncLocalStorage` reentrancy guard) so concurrent mutating actions from multiple windows or OS processes never collide across branches.
- **Pre-operation branch assertions & strict conflict detection** (`src/core/git-actions.ts`): `merge`, `rebase`, and `cherry_pick` verify `HEAD` is on the expected target branch right before execution and attempt clean branch recovery on non-conflict errors; `buildConflictResult` now requires both matching in-progress operation kind and real conflicted files or conflict output markers, eliminating false 0-file conflict banners.
- **Hunk staging state anchoring** (`src/core/worktree-diff.ts`, `src/ui/modals.ts`): `WorkingTreeFileDiff` returns `diffHash`; `stage_hunk` / `unstage_hunk` verify `diffHash` and `expectedHeader` before applying patches to prevent stale-index mis-staging, paired with a modal-wide `hunkActionBusy` lock that disables all diff staging controls until refresh completes.

### Fixed & Improved

- **Conflict-resolved undo & `GIT_EDITOR=false` compatibility**: `continue_in_progress` records a `resultSha`-verified canvas undo entry from `ORIG_HEAD` upon completion, uses `git commit --no-edit` for merge continuation, and passes `GIT_EDITOR=":"` for rebase/cherry-pick so non-interactive hosts with `GIT_EDITOR=false` never fail.
- **Commit search parsing & modal lifecycle**: fixed `parseCommitSearchOutput` when commit subjects contain literal tab characters, always appended `--` after refs and propagated non-zero git errors, cleared debounce timers on modal close, and labeled SHA checkout clearly as detached (`检出 (游离)`).
- **Accurate `worktreeCount` & untracked hunk error**: `inspectLocalPathData` verifies each `.git/worktrees/<name>/gitdir` target exists on disk so deleted prunable worktrees do not inflate the toolbar badge; `applyWorkingTreeHunk` returns a dedicated error when invoked directly on an untracked file.
- **Reduced subprocess overhead in `inspectLocalPathData`**: reused `-z --untracked-files=all` status, branch, and `show-ref` outputs inside `computeRepoVersion()` to eliminate redundant `git status` and `rev-parse` spawns while preserving byte-identical version fingerprints.

### Distribution Note

Prebuilt `dist/app.html`, `dist/server.mjs`, and `dist/cli.mjs` are committed with pure LF line endings for direct Antigravity plugin installation (`docs/install.md`) and standalone `npm run web` usage, verified reproducible on CI via `git diff --exit-code -- dist`.

## [1.1.0] - 2026-12-28

Standalone localhost web workbench, live repository auto-refresh, searchable compact branch picker, modularized core/UI architecture, headless Chrome E2E smoke suite, and vendored Shadow DOM contract checks.

### Added

- **Standalone localhost HTTP workbench & CLI** (`src/server-http.ts`, `src/cli.ts`, `dist/cli.mjs`, `npm run web`): runs Git Tree Vision in any browser outside Antigravity with strict `Host`/`Origin` checks, per-session token auth passed via `X-GTV-Token` header (stripped from URL fragment on load), CSP/security headers, and zero CORS exposure.
- **Shared `dataDir` discovery**: OS-standard `data-dir.json` locator so the Antigravity plugin (`dist/server.mjs`) and standalone web CLI (`dist/cli.mjs`) share `state.json` (recent repositories/remotes and undo history) seamlessly; Windows browser launch now uses `powershell.exe` + `Start-Process` to preserve `?transport=http#token=...`.
- **Live auto-refresh (Watcher / SSE / polling)**:
  - `src/core/repo-watcher.ts`: non-recursive debounced `.git` watcher (normal repos and linked worktrees) plus bounded working-tree watching (skipping `.git`, `node_modules`, build outputs, and editor temp files), with `GIT_OPTIONAL_LOCKS=0` and dirty-file metadata + short SHA-256 content fingerprinting so repeated saves trigger refreshes.
  - Authenticated `GET /api/events` SSE endpoint for the standalone HTTP shell and lightweight `app_poll_state` MCP tool for host-embedded fallback polling.
- **Searchable compact branch picker** (`src/ui/branch-picker.ts`, `src/ui/branch-picker-ui.ts`): automatically switches to a compact searchable dropdown bar when a repository has more than 6 local branches, supporting `↑`/`↓`/`Enter`/`Esc` keyboard navigation, recent branch history, spring/200ms easing motion, and slashed branch leaf highlighting.
- **Zero-dependency headless Chrome E2E smoke suite** (`e2e/cdp-driver.mjs`, `e2e/smoke.mjs`, `npm run e2e`): verifies load + token stripping, branch checkout, canvas drag-and-drop preview modal with animated SVG, commit modal, theme toggle round-trip, and live SSE auto-refresh on external commits; wired as a `workflow_dispatch` job in `.github/workflows/ci.yml`.
- **Shadow DOM selector contract checks & null-safe fallbacks** (`src/ui/tactile.ts`, `test/security-ui.test.mjs`): exported single-source-of-truth selector/modifier/theme constants verified against vendored `web-git-graph` and `vendor/web-git-graph/UPSTREAM.md`, plus safe fallbacks for `null` elements, missing `animate()`, non-`Element` event targets, and repeated instrumentation.

### Changed

- **Modularized core and UI**: split `src/core/git-actions.ts` into `types.ts` (with explicit `EngineContext` seam), `token-store.ts`, `github-client.ts`, `repo-inspect.ts`, and `canvas-data.ts`; split `src/ui/app.ts` into `graph-providers.ts`, `branch-picker-ui.ts`, and `modals.ts`; split `src/ui/canvas.ts` into `canvas-preview.ts` and `canvas-render.ts`. All decoupled modules are enforced by `test/security-ui.test.mjs` (zero `@modelcontextprotocol/` or `zod` imports).
- **MCP server tools**: now exposes 8 tools (adds `app_poll_state`).

### Fixed

- **Annotated tag peeling**: extended `for-each-ref` in `vendor/web-git-graph/node/src/backend.ts` (`#getRefs`), `src/core/canvas-data.ts`, and `src/core/repo-inspect.ts` to include `%(*objectname)` so annotated tags (such as `v1.0.0`) attach to their peeled commit SHA across Git Graph, canvas, and inspection responses. Documented the vendor customization in `vendor/web-git-graph/UPSTREAM.md`.
- **Watcher switch race & mute lifecycle**: added synchronous `.git` / `gitdir:` fast-path resolution, tracked `attachedRepo` separately, awaited watcher attachment + baseline version alignment during `inspectLocalPath`, reset `muteDepth` with a `watchEpoch` guard in `RepoWatcher.dispose()`, and aligned `unmute(forceEmit = false)` / `withMuted(fn, forceEmitAfter = false)` defaults so idle actions do not emit spurious refreshes.
- **Frontend self-echo & duplicate refresh**: removed duplicate `loadLocalCanvasData()` in `refreshLocalFromChange()`, synced `lastKnownRepoVersion` from `renderLocalState()`, included `repoVersion` in `buildLocalSig`, and added in-flight request coalescing with trailing throttle scheduling.
- **POSIX MCP server shutdown**: `src/server.ts` now calls `process.exit(code)` after `engine.dispose()` on `SIGINT` (130), `SIGTERM` (143), and `stdin end` (0), with an idempotent `exit` fallback.

### Distribution Note

Prebuilt `dist/app.html`, `dist/server.mjs`, and `dist/cli.mjs` are committed with pure LF line endings for direct Antigravity plugin installation (`docs/install.md`) and standalone `npm run web` usage, verified reproducible on CI via `git diff --exit-code -- dist`.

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
