# Git Tree Vision (Antigravity MCP App)

面向 **Google Antigravity** 的交互式侧边栏 Git 分支泳道树与远程 GitHub 提交/Diff 插件（MCP App），支持在侧边栏直接完成高频 Git 操作。

## 核心特性

- **双入口挂载**：支持 Antigravity 右侧辅助面板（`aux_pane` `+` 菜单 → `Git Graph`）与左侧边栏 **Plugins** 全屏视图（`global` → `Git Graph`），也可由对话 Agent 直接调用 `open_git_graph` 唤起。
- **任意本地路径切换**：支持路径输入框回车直达、内置本地磁盘/目录浏览器（自动标注 `GIT` 仓库）、最近打开仓库记忆，以及未初始化目录一键 `git init`。
- **分支与常用 Git 操作**：
  - 横向弹簧分支胶囊一键检出（`git checkout`）
  - 远程分支一键创建本地跟踪检出（`git checkout --track`）
  - 基于当前或指定 Commit 新建分支（`git checkout -b`）、删除分支
  - Fetch（`--all --prune`）、Pull（`--ff-only`）、Stash 暂存与恢复
  - 选中提交一键查看详尽 Diff、附加到对话上下文或让 AI 分析解读
- **远程 GitHub 融合视图**：
  - **泳道分支树**：查看远程仓库提交历史 DAG
  - **提交卡片流**：查看分页 Commit、作者头像、Verified 状态与分支筛选
  - **版本对比与 Diff**：支持单提交或 `Base...Head` 对比与带行号 Hunk Diff，可选配置 GitHub PAT（将限额从 60 次/小时提升至 5000 次/小时）
- **纯黑 / 纯白双主题 & 弹簧力反馈**：严格适配 `#000000` 纯黑与 `#ffffff` 纯白主题，内置胡克定律欠阻尼弹簧动效与低频触感反馈（可随时一键静音）。

## 安装到 Antigravity

仓库内置已构建好的 `dist/server.mjs` 与 `dist/app.html`，无需编译即可直接安装：

1. 将本仓库克隆或复制到 Antigravity 全局插件目录：
   - **Windows**: `%USERPROFILE%\.gemini\config\plugins\git-graph`
   - **macOS / Linux**: `~/.gemini/config/plugins/git-graph`
2. 开发者联调模式（推荐，改完构建即同步）：
   ```powershell
   # Windows (在插件目录未存在时创建目录联接)
   cmd /c mklink /J "$env:USERPROFILE\.gemini\config\plugins\git-graph" "E:\Git-tree-vision"
   ```
3. 在 Antigravity 右侧面板点击 `+` → `Git Graph`，或从左侧 **Plugins** 打开即可使用。

## 本地开发与构建

需要 **Node.js 22+** 与 **Git**：

```bash
npm install
npm run build
npm run verify
```

## Credits & Acknowledgements

本项目面向 Google Antigravity MCP Apps 生态整合开发，核心能力基于以下开源项目扩展而来（完整许可文本见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)）：

- **[GIS-Info/web-git-graph](https://github.com/GIS-Info/web-git-graph)** (MIT License, Copyright © 2026 kian-zh)  
  提供 `<web-git-graph>` 提交历史泳道图 Web Component、`LocalGitBackend` 与 `GitHubGitGraphProvider`。
- **[apigene/mcp-apps](https://github.com/apigene/mcp-apps)** (MIT License, Copyright © 2024 Apigene)  
  参考并适配了 `github-list-commits` 提交卡片流与 `github-commit-diff` Hunk Diff 对比视图结构。

### 本项目的扩展与改造
- 封装为 Antigravity 原生插件与 MCP Apps 服务端（支持 `aux_pane` 与 `global` 入口及 `updateModelContext` / `sendMessage` 联动）
- 新增任意本地路径切换、磁盘目录浏览器与最近仓库记忆
- 新增本地分支检出、远程跟踪检出、新建/删除分支、Fetch / Pull / Stash 等写操作
- 新增纯黑（`#000000`）/纯白（`#ffffff`）高对比双主题、窄边栏自适应布局与胡克定律弹簧力反馈系统

## License

[MIT License](./LICENSE)
