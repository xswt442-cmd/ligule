# @ligule/core

[简体中文](README.md) · [English](README.en.md) · [Project home](../README.en.md)

`@ligule/core` is Ligule's **private shared source package**, integrated into CLI/TUI and Desktop. It has no standalone npm publication, version, changelog, or release tag.

Core contains the Node.js **Host** (models, configuration, protocol, and sessions), **Kernel** (tool validation, Permission, and Policy), Session JSONL storage and recovery, the SQLite WAL durable recovery engine, the local resident Daemon, the local Web gateway, and unified ExecHost (`local`, `ssh`, `container`). It also provides Git worktree isolation, a shared team task DAG and message board, persistent Goal loops, multi-round adversarial review, the Forge seam, shipped prompt templates, an ACP stdio server, Durable Cron/Webhook automation, the IM service layer, `eval-gate`, and AgentShield static scanning. Dependencies flow `tui → core ← desktop`; Core does not depend on the UI or Electron.

From the repository root, run `pnpm run build:core` and `pnpm run test:core`. Product versions and release notes belong to [TUI](../tui/README.en.md) and [Desktop](../desktop/README.en.md).
