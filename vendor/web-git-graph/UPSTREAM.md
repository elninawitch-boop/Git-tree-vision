# Vendored `web-git-graph`

- **Upstream repository:** https://github.com/GIS-Info/web-git-graph
- **License:** MIT (Copyright © 2026 kian-zh; see [`./LICENSE`](./LICENSE) and [`../../THIRD-PARTY-NOTICES.md`](../../THIRD-PARTY-NOTICES.md))
- **Vendored packages:**
  - `protocol/` (`@web-git-graph/protocol`, `@web-git-graph/protocol/http`)
  - `node/` (`@web-git-graph/node`)
  - `web/` (`@web-git-graph/web`, `@web-git-graph/web/register`, `@web-git-graph/web/providers/github`)

Path aliases are wired in [`../../tsconfig.json`](../../tsconfig.json) and point directly at each package's `src/` entrypoints.

## Sync procedure

1. Clone or pull the upstream repository (`https://github.com/GIS-Info/web-git-graph`).
2. Replace `vendor/web-git-graph/protocol/src`, `vendor/web-git-graph/node/src`, `vendor/web-git-graph/web/src`, and `vendor/web-git-graph/LICENSE` with the updated upstream copies.
3. Verify the path aliases in `tsconfig.json` still match the vendored entrypoints.
4. Confirm the Shadow DOM selectors listed below still exist in the updated `web` package (update `src/ui/tactile.ts` if any changed).
5. Rebuild and verify:
   ```bash
   npx tsc --noEmit
   npm run build
   npm test
   npm run verify
   ```

## Shadow DOM selectors used by `src/ui/tactile.ts`

`instrumentWebGitGraphShadow()` injects theme overrides, responsive container rules (`@container wgg (max-width: 760px)`), spring tactile feedback, and branch-chip click delegation into `<web-git-graph>`'s open `shadowRoot`. When syncing upstream, preserve or update these selectors:

- `.toolbar`
- `.ref` (also checks `.stash`, `.remote`, `.tag` modifier classes)
- `.ref-select`
- `.icon-button`
- `.menu-item`
- `.action`
- `.branch-control`
- `.tools`
- `.header > .col-date`
- `.header > .col-author`
- `.row > .date`
- `.row > .author`

Theme overrides also rely on `:host` and `:host([theme="light"])` with `--wgg-bg`, `--wgg-panel`, `--wgg-panel-raised`, `--wgg-ink`, `--wgg-muted`, `--wgg-faint`, `--wgg-line`, `--wgg-hover`, and `--wgg-selected`.

## Local customizations

When syncing from upstream, keep these project-specific changes:

- `web/src/web-component.ts`:
  - sets `--lane-color` and `.is-head` on each `.row`, and renders `<span class="lane-dot" aria-hidden="true"></span>` at the start of `.subject` so each commit description displays a lane-colored dot matching the left swimlane graph.
  - uses `appendGitGraphLayout()` and `#commitOids` for O(pageSize) incremental `appendPage()` updates, O(1) indexed row node lookup, and 64-row `#segmentBuckets` indexing in `#drawGraph()`.
- `web/src/layout.ts`: captures `resumeLanes` and `stableSegmentCount` before appending dangling page-end stubs and exports `appendGitGraphLayout()` for exact incremental layout resumption.
- `node/src/backend.ts`:
  - extends `#getRefs`'s `for-each-ref` format with `%(*objectname)` and resolves each ref target as `peeledTarget || objectName` so annotated tags attach to their peeled commit SHA instead of the tag object SHA.
  - replaces offset/`--skip` pagination with v2 base64url topological frontier cursors (`{ v: 2, r, a, f?, sid? }`), stateless up to 64 frontier OIDs with snapshot fallback beyond 64, and passes `--no-optional-locks` on read-only git commands.
