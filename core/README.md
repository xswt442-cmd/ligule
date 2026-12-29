# @ligule/core

[简体中文](README.md) · [English](README.en.md) · [项目主页](../README.md)

`@ligule/core` 是 Ligule 的**私有共享源代码包**，被 CLI/TUI 和 Desktop 集成，不单独发布 npm、版本号、Changelog 或 Tag。

Core 包含 Node.js **Host** 与 **Kernel**，分别负责会话与配置、工具校验与策略。同时提供 Session JSONL 存储、SQLite WAL 状态与 Durable 恢复、本地 Daemon、Web 网关和统一 ExecHost（`local`、`ssh`、`container`）。还提供 Worktree 隔离、团队任务 DAG、持久 Goal 闭环、对抗审查与 Forge 接缝。在此基础上集成随包模板层、ACP 服务端、Durable Cron/Webhook、IM 接入层、`eval-gate` 和 AgentShield 静态扫描。依赖方向为 `tui → core ← desktop`，Core 不依赖前端或 Electron。

从仓库根目录运行 `pnpm run build:core` 和 `pnpm run test:core`。产品版本与发布记录分别由 [TUI](../tui/README.md) 和 [Desktop](../desktop/README.md) 维护。
