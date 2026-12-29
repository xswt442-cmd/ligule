<div align="center">
  <h1>Ligule Desktop</h1>
  <p>共享 Agent Core 的 Electron 桌面 AI 助手</p>
  <p><a href="README.en.md">English</a> · <a href="../README.md">项目主页</a> · <a href="https://github.com/xswt442-cmd/ligule/releases/latest">下载桌面版</a></p>
</div>

## 下载与支持平台

在 [GitHub Releases](https://github.com/xswt442-cmd/ligule/releases/latest) 获取桌面安装包和校验文件：

- **Windows x64**：NSIS 安装程序。
- **Linux x64**：AppImage 或 deb。

桌面安装包自带 Node.js Host，无须单独安装 Node.js。Desktop 与 npm 发行的 [CLI/TUI](../tui/README.md) 分别维护版本，业务执行使用同一套 [Agent Core](../core/README.md)。

## 主要功能

- **工作区与会话**：通过图形界面新建、继续、查看和导出对话，并由 Host 管理会话记录。
- **模型与工具**：在「设置 → 模型服务」管理 Provider 与模型，支持多协议与 `[model.routing]` 路由。可在会话中选择工具模式、Permission 和 Policy，并查看审批与进度。
- **压缩、长期记忆与 Daemon（实验性）**：支持 Checkpoint v3 压缩检索和默认关闭的长期记忆。设置 `LIGULE_DAEMON=1` 后可附着本地 Daemon 并恢复挂起交互。
- **Code Mode、延迟工具搜索与 LSP（实验性）**：通过共享 Core 支持隔离 QuickJS-WASM `run_code` 脚本编排、`tool_search` 延迟工具搜索，以及面向可信工作区的内置 stdio `lsp` 工具与改后增量诊断。
- **共享传输与执行宿主（实验性）**：前端通过 `ClientTransport` 统一 Electron IPC 与 WebSocket，构建产物可由 `ligule web` 托管；共享 Core 提供 `local`、`ssh`、`container` 执行宿主。
- **协作与交付闭环（实验性）**：随共享 Core 提供 Git Worktree 隔离、`[team]` 任务 DAG 与消息板、`goal.*` 持久目标闭环、`review.adversarial` 多轮对抗审查、`[forge]` GitHub/GitLab 集成及 `/grill`、`/task-to-pr` 内置模板。
- **自动化、评测门禁与安全扫描（实验性）**：随共享 Core 提供 Durable Cron/Webhook、`IM_SERVICE` 接入层、`eval-gate` 只增评测门禁，以及扩展启用和热重载前的 AgentShield 静态检查。
- **Agent Control（外部控制）**：在「设置 → 外部控制」为**本地 stdio MCP** 创建或撤销项目专属 Grant，定义权限、网络和 Policy 上限，供其他 Agent 控制 Ligule 会话。

## 权限与执行

文件/命令 Permission 与危险操作 Policy 分别生效。完整访问和不受限网络需要明确授权，Agent Control 控制者不能超过 Grant 的上限。受限 Shell 需要操作系统提供足够的沙箱机制，不满足时会拒绝执行。Electron 负责窗口与本机交互，模型请求、工具和会话由独立 Node.js Host 处理。

## 更多信息

- [桌面版使用手册](../docs/guide.zh-CN.md) · [Agent Control（MCP）指南](../docs/agent-control/guide.zh-CN.md)
- [Desktop 更新记录](CHANGELOG.md)
- [贡献与验证](../.github/CONTRIBUTING.md) · [测试说明](../docs/development/TESTING.zh-CN.md) · [维护者发行流程](../docs/development/RELEASE.md)
