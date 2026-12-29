<div align="center">
  <h1>Ligule Desktop</h1>
  <p>An Electron AI assistant built on the shared Agent Core</p>
  <p><a href="README.md">简体中文</a> · <a href="../README.en.md">Project home</a> · <a href="https://github.com/xswt442-cmd/ligule/releases/latest">Download Desktop</a></p>
</div>

## Download and platforms

Get desktop packages and checksums from [GitHub Releases](https://github.com/xswt442-cmd/ligule/releases/latest):

- **Windows x64:** NSIS installer.
- **Linux x64:** AppImage or deb.

The desktop package bundles its Node.js Host; no separate Node.js installation is needed. Desktop and npm-distributed [CLI/TUI](../tui/README.en.md) have independent product versions and share the same [Agent Core](../core/README.en.md).

## Features

- **Workspaces and sessions:** create, resume, browse, and export conversations in the graphical interface, with records managed by the Host.
- **Models and tools:** manage providers and models in Settings → Model services (supporting Messages, Chat Completions, Responses, native Gemini, and `[model.routing]` five-role routing); choose tool modes, Permission, and Policy for sessions, and review approvals and run progress.
- **Compaction, memory, and Daemon (experimental):** supports Checkpoint v3 compaction and search, opt-in cross-session long-term memory, and attaching to a local resident Daemon with `LIGULE_DAEMON=1` including pending interaction recovery.
- **Code Mode, deferred tool search, and LSP (experimental):** via shared Core, supports isolated QuickJS-WASM `run_code` orchestration, `tool_search` deferred tool discovery, and built-in stdio `lsp` queries plus bounded post-edit diagnostics for trusted workspaces.
- **Shared transport and execution hosts (experimental):** the frontend unifies Electron IPC and WebSocket behind `ClientTransport`, so the built bundle can run under `ligule web`; shared Core provides `local`, `ssh`, and `container` execution hosts.
- **Collaboration and delivery workflows (experimental):** via shared Core, provides Git worktree isolation, `[team]` task DAG and messaging, persistent `goal.*` loops, multi-round `review.adversarial` review, `[forge]` GitHub/GitLab integration, and built-in `/grill` and `/task-to-pr` templates.
- **Automation, eval-gate, and security scanning (experimental):** via shared Core, provides Durable Cron/Webhook, `IM_SERVICE`, append-only `eval-gate` evaluation gating, and AgentShield static checks before extension enablement and reload.
- **Agent Control:** create or revoke project-bound grants in Settings → Agent Control for **local stdio MCP** controllers, setting permission, network, and Policy ceilings for other agents controlling Ligule sessions.

## Permissions and execution

File/command Permission and dangerous-operation Policy apply independently. Full access and unrestricted network access require explicit authorization; controllers cannot exceed their grant. Restricted Shell execution needs sufficient OS sandbox capabilities and is denied when they are unavailable. Electron handles windows and native UI; a separate Node.js Host owns model requests, tools, and sessions.

## More information

- [Desktop user guide](../docs/guide.en.md) · [Agent Control via MCP](../docs/agent-control/guide.en.md)
- [Desktop changelog](CHANGELOG.md)
- [Contributing and checks](../.github/CONTRIBUTING.md) · [Testing](../docs/development/TESTING.en.md) · [Maintainer release procedure](../docs/development/RELEASE.md)
