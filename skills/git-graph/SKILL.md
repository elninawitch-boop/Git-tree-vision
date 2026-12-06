---
name: git-graph
description: >-
  Open and drive the interactive Git Graph MCP App panel in Antigravity to visualize
  local Git commit DAGs / swimlane trees, switch local repository directories,
  checkout or create branches, or inspect remote GitHub repository commit feeds and diffs.
  Use when the user asks to view a Git tree, Git graph, commit history UI, branch graph,
  or remote GitHub commit/diff visualization.
---

# Git Graph Plugin Skill

When the user wants to view an interactive Git commit tree / swimlane graph or inspect a remote GitHub repository's commits and diffs:

1. Call the `open_git_graph` MCP tool (`git-graph_git-graph-server`):
   - For a local folder or repository: pass `path` (e.g. `"D:\\project"`) and `mode: "local"`.
   - For a remote GitHub repository: pass `remoteRepo` (e.g. `"GIS-Info/web-git-graph"`), `mode: "remote"`, and optionally `remoteSubView` (`"graph"`, `"commits"`, or `"diff"`).
   - If no path is specified, call `open_git_graph({})` to open the user's most recently active repository in the side pane.
2. Inside the Git Graph UI, the user can freely switch local directories, browse disks, click spring-animated branch pills or graph branch chips to checkout/create branches, run Fetch/Pull/Stash, or toggle between pure black (`#000000`) and pure white (`#ffffff`) themes.
