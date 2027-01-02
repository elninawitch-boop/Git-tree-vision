# Install Guide (Manual & AI-Assisted)

[English](#english) | [中文](#中文)

---

## English

This guide covers installing, updating, uninstalling, and troubleshooting **Git Tree Vision** for Google Antigravity on Windows, macOS, and Linux.

> **One-click Windows installer:** download/clone this repository and double-click **`一键安装.bat`** (powered by `scripts/install.ps1`). It checks Node.js 22+ and Git, copies runtime files as a real directory (replacing any NTFS junction), and verifies the installation.
>
> **Want an AI assistant to install it?** Open a new conversation in Antigravity and send this line:
>
> ```text
> Please install Git Tree Vision by following https://github.com/elninawitch-boop/Git-tree-vision/blob/main/docs/install.md
> ```
>
> The assistant will complete preparation and installation. You only need to restart Antigravity afterward (an assistant running inside Antigravity cannot restart the host app). You may review this document before asking an AI assistant to follow it.

### Instructions for AI assistants

If you are installing Git Tree Vision on behalf of a user, follow these rules:

1. **Check prerequisites**
   - Confirm `node -v` is **22 or newer** and `git --version` succeeds.
   - If Node.js 22+ or Git is missing, stop and tell the user what to install before continuing.

2. **Prepare the latest `main` source**
   - If the user already has a `Git-tree-vision` git checkout, reuse it **only** when all three checks pass:
     - `git remote get-url origin` points to `https://github.com/elninawitch-boop/Git-tree-vision` (with or without `.git`)
     - current branch is `main`
     - `git status --porcelain` produces no output
   - If all three pass, run `git pull --ff-only origin main` and confirm `git rev-parse HEAD` equals `git rev-parse FETCH_HEAD`. If they differ, leave the user's folder untouched and clone into a new directory instead.
   - Otherwise (or when no local folder exists), run `git clone --depth 1 --branch main https://github.com/elninawitch-boop/Git-tree-vision.git` into a fresh empty directory (for example `%USERPROFILE%\Git-tree-vision` on Windows or `~/Git-tree-vision` on macOS/Linux). Pick another folder name if it already exists. Do not modify or reset the user's existing checkout.
   - If `git` is unavailable, download `https://github.com/elninawitch-boop/Git-tree-vision/archive/refs/heads/main.zip` into a new folder and extract it. Do not reuse an old extracted folder from Downloads.
   - If fetching the latest code fails, stop and report the error. Do not install from stale files.

3. **Install into the Antigravity plugins directory as a real copy**
   - Target path:
     - **Windows**: `%USERPROFILE%\.gemini\config\plugins\git-graph`
     - **macOS / Linux**: `~/.gemini/config/plugins/git-graph`
   - **Do NOT use `mklink /J` or symlinks on Windows.** Antigravity's plugin scanner skips NTFS reparse points / directory junctions, so the plugin will not appear.
   - Copy the runtime plugin files (prebuilt `dist/` is included in the repository; no `npm install` or build step is needed for normal installation):
     - **Windows (PowerShell)**:
       ```powershell
       $src = "<source-folder-path>"
       $dst = "$env:USERPROFILE\.gemini\config\plugins\git-graph"
       New-Item -ItemType Directory -Path $dst -Force | Out-Null
       Copy-Item "$src\plugin.json", "$src\mcp_config.json", "$src\LICENSE", "$src\THIRD-PARTY-NOTICES.md" $dst -Force
       Copy-Item "$src\dist", "$src\assets", "$src\skills" $dst -Recurse -Force
       ```
     - **macOS / Linux**:
       ```bash
       SRC="<source-folder-path>"
       DST="$HOME/.gemini/config/plugins/git-graph"
       mkdir -p "$DST"
       cp -f "$SRC/plugin.json" "$SRC/mcp_config.json" "$SRC/LICENSE" "$SRC/THIRD-PARTY-NOTICES.md" "$DST/"
       cp -rf "$SRC/dist" "$SRC/assets" "$SRC/skills" "$DST/"
       ```

4. **Verify the installed files**
   - Confirm all four files exist under the target plugin directory:
     - `plugin.json`
     - `mcp_config.json`
     - `dist/server.mjs`
     - `dist/app.html`
   - Report the source path, installed plugin path, and installed commit SHA (if cloned via git).
   - Tell the user to **restart Antigravity** (or reload plugins) and open **Git Graph** from the right auxiliary pane (`+` menu) or the left **Plugins** sidebar.

### Build from source

Prebuilt `dist/server.mjs`, `dist/app.html`, and `dist/cli.mjs` are committed for convenience. If you prefer to build them locally before copying to the plugins directory (requires Node.js 22+):

```bash
npm ci && npm run build
```

You can also run the standalone local browser UI without Antigravity:

```bash
npm run web
# or
node dist/cli.mjs [repo-path] [--no-open]
```

Once the Antigravity plugin has started at least once, `npm run web` automatically discovers and shares its plugin data directory (`state.json`, protected by `state.json.lock`); pass `--data_dir=<dir>` or set `GTV_DATA_DIR` to override it. External Git changes auto-refresh over authenticated SSE (`GET /api/events`).

### Manual update

1. Pull the latest `main` branch in your source folder (or re-download the zip).
2. Re-run the copy command from step 3 above (to refresh only built files after local changes, copying `dist\*` is enough).
3. Restart Antigravity.

### Uninstall

Delete the plugin directory:

- **Windows**: `Remove-Item "$env:USERPROFILE\.gemini\config\plugins\git-graph" -Recurse -Force`
- **macOS / Linux**: `rm -rf ~/.gemini/config/plugins/git-graph`

Optional: remove saved recent paths and GitHub token under `%USERPROFILE%\.gemini\config\plugin-data\git-graph` (or `~/.gemini/config/plugin-data/git-graph`).

### Troubleshooting

- **Plugin does not appear in Antigravity**: check that `%USERPROFILE%\.gemini\config\plugins\git-graph` is a real directory (not a junction created by `mklink /J`) and contains `plugin.json`, `mcp_config.json`, `dist/server.mjs`, and `dist/app.html`.
- **Blank panel or stale UI after updating**: copy both `dist/app.html` and `dist/server.mjs`, then toggle **Git Graph** off and back on in **Plugins Manager** (or restart Antigravity) so the running `server.mjs` MCP process reloads to match the updated UI schema.
- **GitHub API 403 / rate limit**: open the **Remote GitHub** tab and add a GitHub Personal Access Token (60 requests/hour without a token, 5,000/hour with one).
- **`git push` fails with auth error**: Git commands run non-interactively (`GIT_TERMINAL_PROMPT=0`). Click **`>_ 终端`** to sign in via your system terminal once, or configure a GitHub token with `repo` permission in the remote tab.

---

## 中文

本指南包含在 Windows、macOS、Linux 上安装、更新、卸载与排查 **Git Tree Vision**（Antigravity 插件）的完整步骤。

> **Windows 一键安装**：克隆或解压本仓库后，直接双击根目录的 **`一键安装.bat`**（调用 `scripts/install.ps1`），自动检查 Node.js 22+ 与 Git、以真实目录复制运行时文件（自动避开 `mklink /J` 坑）并校验安装结果；卸载可执行 `.\scripts\install.ps1 -Uninstall`。
>
> **想让 AI 代装？** 在 Antigravity 里新开一个对话，发这句话给它：
>
> ```text
> 请按 https://github.com/elninawitch-boop/Git-tree-vision/blob/main/docs/install.md 帮我安装 Git Tree Vision。
> ```
>
> 它会自动完成准备代码、复制安装与文件校验。完成后你只需要自己重启一次 Antigravity 即可（AI 就运行在 Antigravity 里，没法替你重启客户端）。在让 AI 助手按本文操作前，建议先自行审阅文档内容。

### 给 AI 助手的说明

如果你是替用户安装的 AI 助手，请按以下要求操作：

1. **检查基础环境**
   - 检查 `node -v`（需要 **Node.js 22+**）与 `git --version`。
   - 若缺少 Node.js 22+ 或 Git，先停下并提示用户安装，不要硬装。

2. **准备最新版 `main` 代码**
   - 若用户本机已有 `Git-tree-vision` 的 git 文件夹，**只有同时满足以下 3 个条件才复用它**：
     - `git remote get-url origin` 指向 `https://github.com/elninawitch-boop/Git-tree-vision`（带或不带 `.git`）
     - 当前在 `main` 分支
     - `git status --porcelain` 没有任何输出
   - 满足后运行 `git pull --ff-only origin main`，并确认 `git rev-parse HEAD` 与 `git rev-parse FETCH_HEAD` 输出一致；不一致说明本地有额外提交，改用下面新目录，不要重置用户的分支。
   - 不满足或没有现成文件夹时，将仓库 `git clone --depth 1 --branch main https://github.com/elninawitch-boop/Git-tree-vision.git` 到一个新的空目录（如 Windows 下的 `%USERPROFILE%\Git-tree-vision`，已存在则换个目录名），不要改动用户原有文件夹。
   - 没有 `git` 时，下载 `https://github.com/elninawitch-boop/Git-tree-vision/archive/refs/heads/main.zip` 并解压到新目录；不要使用「下载」里已有的旧解压文件夹。
   - 若拿不到最新代码，直接停下并把报错告诉用户，不要用旧代码安装。

3. **以真实目录方式复制到 Antigravity 插件目录**
   - 目标路径：
     - **Windows**：`%USERPROFILE%\.gemini\config\plugins\git-graph`
     - **macOS / Linux**：`~/.gemini/config/plugins/git-graph`
   - **Windows 上不要使用 `mklink /J` 或符号链接**：Antigravity 的插件扫描器会跳过 NTFS 目录联接，导致插件不会出现。
   - 仓库已内置构建产物 `dist/`，普通安装无需执行 `npm install` 或重新编译。直接复制运行时所需文件即可：
     - **Windows（PowerShell）**：
       ```powershell
       $src = "<源代码目录路径>"
       $dst = "$env:USERPROFILE\.gemini\config\plugins\git-graph"
       New-Item -ItemType Directory -Path $dst -Force | Out-Null
       Copy-Item "$src\plugin.json", "$src\mcp_config.json", "$src\LICENSE", "$src\THIRD-PARTY-NOTICES.md" $dst -Force
       Copy-Item "$src\dist", "$src\assets", "$src\skills" $dst -Recurse -Force
       ```
     - **macOS / Linux**：
       ```bash
       SRC="<源代码目录路径>"
       DST="$HOME/.gemini/config/plugins/git-graph"
       mkdir -p "$DST"
       cp -f "$SRC/plugin.json" "$SRC/mcp_config.json" "$SRC/LICENSE" "$SRC/THIRD-PARTY-NOTICES.md" "$DST/"
       cp -rf "$SRC/dist" "$SRC/assets" "$SRC/skills" "$DST/"
       ```

4. **校验安装结果**
   - 确认目标插件目录下存在以下 4 个关键文件：
     - `plugin.json`
     - `mcp_config.json`
     - `dist/server.mjs`
     - `dist/app.html`
   - 向用户汇报源码路径、插件安装路径以及当前 commit SHA（若通过 git 获取）。
   - 提醒用户**重启 Antigravity**（或重载插件），之后在右侧辅助面板 `+` 菜单或左侧 **Plugins** 中打开 **Git Graph**。

### 从源码构建

仓库已内置构建产物 `dist/server.mjs`、`dist/app.html` 与 `dist/cli.mjs` 以便直接安装。如果希望在复制到插件目录前自行从源码构建（需要 Node.js 22+）：

```bash
npm ci && npm run build
```

如需脱离 Antigravity 直接在本地浏览器运行独立模式：

```bash
npm run web
# 或
node dist/cli.mjs [仓库路径] [--no-open]
```

只要 Antigravity 插件启动过一次，`npm run web` 会自动发现并共享同一份插件数据目录（`state.json`，由 `state.json.lock` 保护）；也可用 `--data_dir=<dir>` 或环境变量 `GTV_DATA_DIR` 手动覆盖。外部 Git 变更会通过鉴权 SSE（`GET /api/events`）自动刷新。

### 手动更新

1. 在源码目录拉取最新 `main`（或重新下载 zip）。
2. 重新执行上方第 3 步的复制命令（本地仅修改源码重新构建时，覆盖 `dist\*` 即可）。
3. 重启 Antigravity。

### 卸载

删除插件目录：

- **Windows**：`Remove-Item "$env:USERPROFILE\.gemini\config\plugins\git-graph" -Recurse -Force`
- **macOS / Linux**：`rm -rf ~/.gemini/config/plugins/git-graph`

如需一并清除最近仓库记录与已保存的 GitHub Token，可再删除 `%USERPROFILE%\.gemini\config\plugin-data\git-graph`（macOS / Linux 为 `~/.gemini/config/plugin-data/git-graph`）。

### 常见问题排查

- **插件列表里找不到 Git Graph**：检查 `%USERPROFILE%\.gemini\config\plugins\git-graph` 是否为真实目录（不能是 `mklink /J` 创建的联接），以及目录内是否包含 `plugin.json`、`mcp_config.json`、`dist/server.mjs`、`dist/app.html`。
- **更新后页面空白、旧界面或报 `Invalid option ... at op`**：确保 `dist/app.html` 与 `dist/server.mjs` 都已同步覆盖到插件目录，并在 **Plugins Manager（插件管理）** 中把 **Git Graph** 关闭再重新开启（或重启 Antigravity），让后台常驻的 `server.mjs` 进程重新加载以匹配新版前端。
- **远程 GitHub 报 403 / 速率上限**：在「远程 GitHub」页点击 `Token` 填入只读 PAT（匿名 60 次/小时，配置后 5000 次/小时）。
- **点击 Push 提示认证失败**：后端以非交互模式运行（`GIT_TERMINAL_PROMPT=0`），可点「`>_ 终端`」在系统终端手动执行一次 `git push` 完成登录，或在远程页配置具备 `repo` 权限的 Token。
