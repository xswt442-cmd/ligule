<div align="center">
  <img src="docs/app-icon.png" alt="Ligule" width="72" height="72">
  <h1>Ligule CLI / TUI</h1>
  <p>A command-line and interactive terminal AI assistant built on the shared Agent Core</p>
  <p><a href="README.md">简体中文</a> · <a href="../README.en.md">Project home</a> · <a href="https://www.npmjs.com/package/ligule">npm</a></p>
  <p>
    <a href="https://www.npmjs.com/package/ligule"><img alt="npm" src="https://img.shields.io/npm/v/ligule?label=CLI%20%2F%20TUI&color=4d6bfe"></a>
    <a href="https://nodejs.org"><img alt="Node.js" src="https://img.shields.io/static/v1?label=node&message=%3E%3D24&color=339933&logo=node.js&logoColor=white"></a>
  </p>
</div>

## Install and run

Requires **Node.js 24 or newer**. CLI and TUI ship in the same npm package:

```sh
npm install -g ligule
```

Run a one-off task in a project directory:

```sh
ligule run "Review the project structure and suggest improvements"
```

For automation, add `--json` to read a machine-readable terminal result from standard output:

```sh
ligule run --json "Review the project structure and suggest improvements"
```

The result includes `status`, `state` from the Host's persisted Session terminal event, `sessionId`, the `runId` returned by the Host or recorded in its acceptance event, and model-call counts. Failures include a stable `errorCode` and exit non-zero. If no terminal event can be verified, `state` is `unknown`. The JSON output omits response text, prompts, and tool content.

CLI one-off runs are read-only by default. Add `--allow-full-access` to `ligule run` or `ligule review` only when you explicitly want full local file, process, and network permissions for that run. Shell commands execute as the current OS user; this flag does not provide an OS sandbox. It is valid only for `run` and `review` and cannot be enabled by project configuration or model output. Policy approvals, denial rules, and dangerous-command hard denials still apply.

Run `ligule` to open the interactive TUI for ongoing conversations, session and approval review, and model or tool-mode selection.

## Terminal workflows

- **CLI:** one-off command-line tasks and automation.
- **TUI:** choose models with `/model`, and manage session Permission and approval Policy separately with `/permission` and `/policy`.
- **Resident Daemon (experimental):** run `ligule daemon start --detach` to start a local authenticated daemon, then attach with `ligule --daemon` for cursor-based replay across disconnects.
- **Multi-protocol, routing, and memory (experimental):** supports the OpenAI Responses API (including native WebSocket), native Gemini API, `[model.routing]` five-role routing, `compact` decompression/search, and opt-in `ligule memory` long-term memory.
- **Code Mode, deferred tool search, and LSP (experimental):** supports running `run_code` orchestration scripts inside an isolated QuickJS-WASM worker, deferring and discovering tools via `tool_search` beyond `[tools].deferThreshold`, and connecting trusted stdio language servers for `lsp` queries and post-edit diagnostics.
- **Web access and execution hosts (experimental):** `ligule web` serves the browser UI locally behind a single-use launch link; `ligule exec-host list|show|check` inspects and probes `local`, `ssh`, and `container` execution hosts. The terminal UI uses a built-in differential renderer instead of React and Ink.
- **Worktrees, goals, adversarial review, and Forge (experimental):** supports subagent `worktree: true` isolation, `[team].enabled` task DAG and messaging, persistent goals via `ligule goal` and `/goal`, zero-history adversarial review via `ligule review`, and `[forge].enabled` GitHub/GitLab integration. The `shipped` template layer bundles `/grill` and `/task-to-pr`.
- **ACP, automation, eval-gate, and security scan (experimental):** provides the `ligule acp` stdio server, `ligule schedule` durable Cron management, `ligule im status`, `ligule eval-gate` paired evaluation gating, and `ligule security scan` static checks.
- **Agent Control:** use `/control` to create, view, and revoke project-bound grants so other agents can control Ligule through local MCP. Grant ceilings and hard Policy denials remain in force.

## Local MCP

Start the stdio MCP server for a trusted project:

```sh
ligule mcp-server --project /path/to/project
```

Write access is not granted by default. Once a grant has been created with `/control`, select it in the MCP client's configuration using `--grant <id>`. Add `--operator` only when ordinary approval replies are delegated; neither option allows permissions beyond the grant. Restricted Shell execution is still denied without sufficient OS sandbox support.

## Configuration and links

CLI/TUI shares the [Agent Core](../core/README.en.md) session and tool semantics with [Desktop](../desktop/README.en.md). For model settings, credentials, MCP configuration, and permissions, see:

- [User guide](../docs/guide.en.md) · [Agent Control via MCP](../docs/agent-control/guide.en.md)
- [CLI/TUI changelog](CHANGELOG.md)
- [Contributing and checks](../.github/CONTRIBUTING.md) · [Testing](../docs/development/TESTING.en.md)

[MIT](LICENSE)
