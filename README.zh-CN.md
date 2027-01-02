# Git Tree Vision

[English](./README.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)
[![MCP App](https://img.shields.io/badge/MCP-App-000000.svg)](https://modelcontextprotocol.io/)

面向 Google Antigravity 的交互式 Git 分支泳道树、拖拽式 Merge/Rebase 预演画布、Commit/Push 弹窗、实时自动刷新与 GitHub Diff 浏览器（MCP App），同时支持 `npm run web` 独立本地网页版启动。

![交互画布拖拽 Merge 与 Rebase 预演演示](./assets/demo-canvas.gif)

## 功能

- **交互画布（`交互画布`）**
  - 大仓库智能窗口化（`--first-parent` 连续主干 + 合并侧支短弧线回收 + 活跃未合并分支），支持左缘 `⋯` 展开更早历史、`窗口外分支` 弹窗、`回到 HEAD 窗口` 以及时间/作者/路径范围过滤（`--since`、`--until`、`--author`、`-- <path>`）。
  - 2D 视口裁剪与 DOM/SVG 池化（挂载节点上限 `< 300`）、右下角可折叠迷你缩略图、全画布鸟瞰总览（`🗺 鸟瞰总览`）、`Alt+拖拽` 反复框选子区域放大（细节画布与缩略图蓝框内均可用）、`Alt+点击` / `Alt/Ctrl+滚轮` 锚点缩放及点击百分比一键回 `100%`。
  - 将分支便利贴、`HEAD` 或提交圆点拖到目标上，先看 Merge/Rebase/Cherry-pick/移动指针示意图再执行；拖拽贴近四边自动滚屏，拖拽或缩放动画期间自动暂存后台 SSE 刷新避免打断。
  - 支持 `Shift+点击` 或工具栏「`双选操作`」跨屏配对两个分支/提交，不用长距离拖拽。
  - 提供画布操作撤销栈（`撤销`）与冲突状态条（`--abort` / `--continue`）；其中 AI 协助按钮仅向宿主对话发送结构化的冲突摘要消息，不会直接修改文件。
- **可视化 Commit、按块暂存、Push 与直开终端**
  - 双栏提交弹窗通过 `git status --porcelain=v1 -z -uall` 列出修改、新增、删除、重命名与未跟踪文件（支持中文文件名），右侧实时预览未暂存 / 已暂存 / 未跟踪文件 Diff，支持按块「`+ 暂存此块` / `− 取消暂存`」（带 `diffHash` 与块头一致性校验）、整文件快捷暂存、**「仅提交已暂存」**（`stagedOnly`）、Summary/Description 及 `Ctrl+Enter` 提交。
  - **可选 AI Diff 风险摘要与 Commit 草稿（`✨ AI 草稿`）**：默认关闭，仅在手动点击后打开预检面板；发送前展示仓库、范围、文件清单、体积与「已截断」提示；内置敏感路径黑名单（`.env`、`*.pem`、`*.key`、`*credentials*`、`*secret*`、`.npmrc`、SSH 私钥等）与自定义排除规则，敏感文件内容绝不进入 Prompt；优先走宿主 MCP `sampling/createMessage`（`app_ai_generate_draft`），次选宿主对话发送（`sendMessage`），独立网页版提供「复制脱敏 Prompt」与回复粘贴解析回填；**仅回填草稿框，绝不自动提交**。
  - `Push` 按钮提示领先提交数（`Push ↑N`）或首次推送（`Push (首次)`）；无上游分支时自动带 `-u`；工作区有未提交改动时给出提醒；HTTPS GitHub 推送遇认证失败时可临时用已保存 Token 注入请求头重试（不写入 `.git/config`）。
  - 点击「`>_ 终端`」直接唤起系统终端并定位到当前工作区（Windows 优先 `wt.exe` 启动 PowerShell，macOS 启动 Terminal，Linux 自动匹配常见终端）。

![可视化 Commit 与 Push 流程演示](./assets/demo-commit-push.gif)

- **历史列表、分支选择器、Worktree、搜索、自动刷新与远程 GitHub**
  - `<web-git-graph>` 泳道提交表采用 v2 拓扑前沿游标分页与 `O(pageSize)` 增量布局，内置泳道色圆点（`.lane-dot`）与附注标签剥离（Annotated Tag 直指目标 Commit），支持分支筛选、提交详情、右键菜单（检出、新建/删除分支、Rich Diff、附加提交上下文给对话）。
  - 本地分支超过 6 个时自动切换为紧凑可搜索分支选择器，支持 `↑`/`↓`/`Enter`/`Esc` 键盘导航、最近分支记录、斜杠分支末段高亮，并合并远程分支检索。
  - **Git Worktree 管理（`Worktree`）**：查看所有工作树与数量角标，创建新分支（`-b`）、已有分支或游离 HEAD 工作树，一键切换打开，安全移除（保护主工作区与当前工作区）及 `prune` 清理失效记录。
  - **提交搜索与画布定位**：点击「`🔍 筛选`」或按 `Ctrl+Shift+F` 按关键字/SHA、作者、相对路径与分支范围搜索全库提交，每行可点 **「在画布中定位」** 一键切回画布并开窗居中高亮（窗口外提交亦可定位）；画布工具栏内置实时快筛框高亮当前窗口内命中节点。
  - 双模式实时自动刷新：`src/core/repo-watcher.ts` 优先为已跟踪修改文件计算内容哈希、对大规模未跟踪目录/大文件回退快 stat 指纹，在独立网页版通过鉴权 SSE（`GET /api/events`）实时推送，在宿主模式下通过带空闲退避（`2.5s → 5s → 8s`）的轻量 `app_poll_state` 轮询同步。
  - 纯黑（`#000000`）与纯白（`#ffffff`）双主题一键切换，自带欠阻尼弹簧按压动效与低频触感反馈（`力反馈` / `静音`）。
  - 远程 GitHub 视图整合泳道分支树、分页提交卡片流与带行号 Hunk Diff（单提交或 `Base...Head` 对比）。

![历史列表、纯黑纯白主题切换与 Rich Diff 演示](./assets/demo-themes.gif)

## 架构

核心引擎与宿主平台完全解耦，不依赖任何 MCP 或 IDE API：

```text
src/core/git-actions.ts     平台无关的 GitWorkbenchEngine（输入 JSON，输出 JSON）与 EngineContext 接缝
src/core/actions/*          按领域拆分的变更动作处理器（branch、merge/rebase、commit/hunk、worktree、sync/stash）
src/core/*                  核心模块（repo-inspect、repo-watcher、repo-lock、worktree-diff、worktree-ops、commit-search、canvas-data、data-dir、state-io、token-store、github-client、types）
src/mcp-schemas.ts          共享严格 Zod Schema（零 z.any()），同时供 MCP 与 HTTP 服务端复用
src/server.ts               超薄 Antigravity MCP 适配层（注册 8 个工具，含 app_poll_state）
src/server-http.ts          加固本机 HTTP 工作台服务端与鉴权 SSE（/api/rpc、/api/events）
src/cli.ts                  独立网页版 CLI 入口（`npm run web` -> dist/cli.mjs）
src/ui/transport.ts         前端 Transport 抽象层（MCP App / VS Code Webview / HTTP RPC）
src/ui/app.ts 与 ui/*       工作台壳、commit-modal、repo-sync、graph-context-menu、remote-view、worktree-diff-ui、worktree-modal、commit-search-modal、分支选择器、图谱数据适配与 Shadow DOM 契约守卫（tactile.ts）
src/ui/canvas*.ts           交互画布、泳道布局、2D 视口裁剪与池化、缩略图/鸟瞰总览与 Alt 框选放大、实时快筛、四向靠边自动滚屏、SVG 动画预演弹窗
```

`src/core/*` 与 `src/ui/*` 仅通过 `transport.invoke(...)` 通信，完全不导入 `@modelcontextprotocol/` 或 `zod`（由 `test/security-ui.test.mjs` 守卫）。`dist/cli.mjs`（`npm run web` / `node dist/cli.mjs`）已内置基于 `HttpStandaloneTransport` 的独立本地 HTTP 服务；`VsCodeWebviewTransport` 为预留适配器（本仓库暂未包含 VS Code 扩展宿主）。

## 限制与已知边界

- 后端 Git 命令默认非交互执行（`GIT_TERMINAL_PROMPT=0`）。若系统尚未配置 SSH Key 或 Git Credential Manager，请在远程页配置 GitHub Token，或点「`>_ 终端`」手动登录一次。
- 默认不提供 `force push`；遇到 `non-fast-forward` 拒绝时提示先 Pull。
- 画布撤销（`撤销`）会校验目标分支尖端是否仍等于操作完成后记录的 `resultSha`；若操作后又有新提交、分支已被删除或重命名，或是缺少 `resultSha` 的旧版撤销记录，都会拒绝自动回退以防误丢提交。同一仓库的变更类 Git 操作均受进程内队列与跨进程 `gtv-op.lock` 串行保护，按块暂存亦校验 `diffHash` 与块头一致性。
- 未配置 GitHub Token 时 API 限额为 60 次/小时；配置后提升至 5000 次/小时并可浏览私有仓库。**Token 默认不落盘**：在「Token」弹窗中填写的 token 只保存在内存里，仅当前会话有效。插件也会按以下顺序自动复用系统中已有的凭据：`GITHUB_TOKEN` 环境变量 → `gh auth token`（GitHub CLI）→ Git 凭据管理器（GCM / Keychain / libsecret）。只有在弹窗中勾选「记住到本机」时才会写入本机插件数据目录的 `secrets.json`（不进仓库、仅当前用户可读），且永远不会写入 `state.json`。
- 自动远程 slug 识别（`extractGitHubSlug`）仅支持 `github.com` 地址，不自动识别自托管的 GitHub Enterprise 域名。
- 在 Windows 上，Antigravity 插件扫描器会跳过 NTFS 目录联接（`mklink /J`），请使用真实目录复制。

## 安装到 Antigravity

> **想让 AI 代装？** 在 Antigravity 新开一个对话，发送：
> ```text
> 请按 https://github.com/elninawitch-boop/Git-tree-vision/blob/main/docs/install.md 帮我安装 Git Tree Vision。
> ```
> 完整安装、更新、卸载与排查步骤见 [docs/install.md](./docs/install.md#中文)。让 AI 助手执行前，建议先自行审阅该文档。

仓库已包含构建产物 `dist/server.mjs`、`dist/app.html` 与 `dist/cli.mjs`，Windows 下直接双击根目录 **`一键安装.bat`**（调用 `scripts/install.ps1`）即可完成安装与同步；如需从源码自行构建，可运行 `npm ci && npm run build`。

1. 将本仓库克隆或复制到全局插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\git-graph`
   - **macOS / Linux**：`~/.gemini/config/plugins/git-graph`
2. Windows 上修改并重新构建后，同步 `dist\` 到插件目录：
   ```powershell
   Copy-Item "E:\Git-tree-vision\dist\*" "$env:USERPROFILE\.gemini\config\plugins\git-graph\dist\" -Force
   ```
3. 从 Antigravity 右侧辅助面板（`+` → `Git Graph`）或左侧 **Plugins** 菜单打开，也可在对话中调用 `open_git_graph`。

## 独立本地网页模式

无需启动 Antigravity，也可以直接在本地浏览器使用 Git Tree Vision：

```bash
npm run web
# 或
node dist/cli.mjs [仓库路径] [--port=0] [--no-open]
```

本地 HTTP 服务（`src/server-http.ts`）强制启用以下安全校验：

- 仅绑定 `127.0.0.1`（默认端口 `0`，由系统分配空闲端口）。
- 严格校验 `Host`（`127.0.0.1:<port>` / `localhost:<port>`）与 `Origin`（失败返回 `403`）。
- `/api/rpc` 仅接受 `POST` 且 `Content-Type: application/json`（否则返回 `405` / `415`）。
- 每次启动生成随机 Token，经 URL `#fragment` 传入浏览器（连接后立即从地址栏清除），请求通过 `X-GTV-Token` 携带并用 `crypto.timingSafeEqual` 校验（失败返回 `401`）。
- 不返回任何 `Access-Control-Allow-*` 响应头，页面下发严格 CSP（`frame-ancestors 'none'`）。

与 MCP App 模式的差异：独立网页模式下自动隐藏依赖宿主的按钮（「附加提交到对话」「让 AI 分析 / 解冲突」「在编辑器打开文件」）。只要 Antigravity 插件启动过一次，`npm run web` 会自动发现并共享同一份插件数据目录（`state.json`，由 `state.json.lock` 保护）；也可用 `--data_dir=<dir>` 或环境变量 `GTV_DATA_DIR` 手动覆盖。外部 Git 变更会在两种模式下自动刷新（独立网页版通过鉴权 SSE `GET /api/events` 推送；MCP App 模式通过轻量 `app_poll_state` 轮询）。

## 本地开发与校验

需要 **Node.js 22+** 与 **Git**：

```bash
npm install
npx tsc --noEmit
npm test
npm run build
npm run verify
npm run e2e
```

`npm test` 运行 Node 22 自动化测试套件（`scripts/run-tests.mjs`）；`npm run build` 生成单文件 `dist/app.html`（Vite singlefile）、`dist/server.mjs` 与 `dist/cli.mjs`（esbuild，Node 22 ESM）；`npm run verify` 会通过 stdio 启动服务端并在临时 Git 仓库上跑完整校验；`npm run e2e` 启动独立 HTTP 服务并驱动无头 Chrome 运行端到端冒烟测试（`e2e/smoke.mjs`）。

## 致谢

本项目基于以下两个 MIT 开源项目扩展而来（完整许可文本见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)）：

- **[GIS-Info/web-git-graph](https://github.com/GIS-Info/web-git-graph)**（Copyright © 2026 kian-zh）— 提供 `<web-git-graph>` 泳道图组件、`LocalGitBackend` 与 `GitHubGitGraphProvider`。
- **[apigene/mcp-apps](https://github.com/apigene/mcp-apps)**（Copyright © 2024 Apigene）— 提交卡片流与 Hunk Diff 视图结构参考自 `github-list-commits` 与 `github-commit-diff`。

## License

[MIT License](./LICENSE)
