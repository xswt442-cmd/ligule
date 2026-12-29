# Architecture

[简体中文](ARCHITECTURE.zh-CN.md) · [English](ARCHITECTURE.en.md)

This guide explains ligule's runtime layout, an Agent Loop turn, and session data flow based on the current source. The workspace has three source modules: `core/` is the shared Agent Core, `tui/` is the CLI/TUI product, and `desktop/` is the Electron product. Dependencies point `tui → core ← desktop`; Core itself keeps Kernel, Host, Session, Model, Policy, and Tools as distinct concepts. The products ship independently through npm `ligule` and GitHub Releases. Core has no independent release. The [kernel](../../core/src/kernel/kernel.ts) executes registered tools and applies the decision chain. The [Host](../../core/src/host/host.ts) assembles that kernel with a project environment, model provider, session log, and client protocol.

This guide is for contributors reading or changing the repository. It explains component ownership, dependency direction, one request's execution path, and session recovery. The linked source files remain authoritative for protocol fields and module details.

The user configuration layer can enable bounded local JSONL event logging with `[telemetry].enabled = true`; optional `otlpEndpoint` exports bounded OpenTelemetry traces to a loopback-only OTLP/HTTP protobuf endpoint. It is disabled by default, project configuration cannot enable it, and storage or export failure does not affect Agent execution.

Local JSONL storage has a fixed safety cap of four 64 KiB segments plus the bounded manifests; segment retention is not a user-level setting because changing the count requires a safe manifest transition. A local storage failure disables that telemetry writer and emits a sanitized error code through the Host logger; `flush()` reports the failure to direct callers. Events and traces omit prompts, reasoning, tool arguments/results, file paths, and credentials. Session JSONL remains the recovery source of truth; the local JSONL is a structured application event log, not OpenTelemetry Logs, and Ligule does not include a trace viewer.

The CLI npm package bundles the private Core's compiled code, modes, and metadata. Core's external runtime dependencies are merged into the public package manifest, so npm installs the native dependencies for the consumer's system. Packing excludes the build machine's external dependency tree, and the same tarball is verified on Windows and Linux.

## Contents

- [Source and package dependencies](#source-and-package-dependencies)
- [Runtime map](#runtime-map)
- [Delegated runs and external sessions](#delegated-runs-and-external-sessions)
- [Kernel, plugins, tools, and capabilities](#kernel-plugins-tools-and-capabilities)
- [One Agent Loop turn](#one-agent-loop-turn)
- [Session records and recovery](#session-records-and-recovery)
- [Session data flow](#session-data-flow)
- [Host protocol and clients](#host-protocol-and-clients)
- [Related guides](#related-guides)

## Source and package dependencies

Source imports and npm installation describe different graphs. The module-level directions are:

| Source layer | Dependency direction |
| --- | --- |
| Core | Host composes Kernel, Session, Model, Capability, and Tools; Core does not import TUI/Desktop clients or React, Ink, and Electron packages. |
| CLI/TUI | The adapter depends on the public `@ligule/core` interfaces. |
| Desktop frontend | The renderer owns its UI modules and may import `desktop/electron/api.ts` only as a type-only protocol contract. |
| Electron Main | Main owns windows, IPC, security, and the runtime launcher; it communicates with the separate Node Host over framed IPC and does not import Core business code. |

Run `pnpm check:dependencies` to scan these source imports with the locked `dependency-cruiser@18.7.0` and workspace TypeScript version. The rules reject Core-to-client imports, Electron Main-to-Core imports, runtime dependency cycles, runtime imports of `npm-dev` dependencies from Core/TUI/Electron Main/Renderer, and runtime renderer imports of the Electron API contract. Electron Main may import the `electron` host API supplied by the packaged Electron runtime; this is the only npm-dev runtime exception. Type-only cycles, type-only imports, and renderer ambient type references are not runtime violations. The scan excludes tests, generated `dist`, vendored code, and `testplace`; full graph output is not committed.

The check configuration is [dependency-cruiser.cjs](../../dependency-cruiser.cjs); [check-dependencies.mjs](../../scripts/check-dependencies.mjs) runs the source scan and positive and controlled negative fixtures.

The CLI release manifest is assembled by [`releaseManifest()`](../../scripts/pack-release.js) from `tui/package.json` plus Core `dependencies` and `optionalDependencies`. The tarball bundles the private `@ligule/core` runtime and dependency-free `xlsx`; external dependencies are installed on the consumer platform, including only the applicable optional native packages. TUI `devDependencies` may remain as manifest metadata but are not installed transitively by npm consumers. Desktop is a separate product manifest and is not part of the CLI tarball. The CI release workflows call `pnpm --filter ligule run check-pack` and `pnpm --filter ligule run verify-install <tarball>` from a clean checkout. When running those checks in an existing workspace, use new `testplace/tmp` work roots so the scripts do not replace existing `testplace/pack` artifacts:

Representative direct dependency families and their source use are:

| Area | Source and packages | Install behavior |
| --- | --- | --- |
| MCP and schemas | `core/src/capability/mcp.ts`, `core/src/host/mcp-server.ts`; MCP SDK and AJV | Core production dependencies, installed by npm in the consumer. |
| Shell parsing and search | `core/src/capability/command.ts`, `powershell.ts`, `ripgrep.ts`; Tree-sitter grammars and `@vscode/ripgrep` | Production dependencies; native grammars and search binaries are selected for the consumer platform. |
| Documents and media | `core/src/capability/document-parser.ts`, `media.ts`, `artifact.ts`; Office/PDF parsers, `yauzl`, `sharp`, Canvas | Parsers load when used. Native image modules are consumer-installed; `xlsx` is bundled because it has no runtime dependencies or platform binaries. |
| Credentials and process integration | `core/src/kernel/credentials.ts`, `core/src/capability/mcp-posix.ts`, `win32-job.ts`, `screen-capture-worker.ts`; keyring, `koffi`, `node-screenshots` | Keyring is a production dependency. `koffi` and `node-screenshots` are optional native dependencies; without Koffi, POSIX MCP fails closed rather than launching without process-group ownership. |
| Telemetry | `core/src/kernel/telemetry-otlp.ts`; OpenTelemetry API, resources, trace SDK and OTLP exporter | Regular Core dependencies even when telemetry is disabled; the OTLP sink is created only when configured. |
| Terminal UI | `tui/src/tui/start.ts` and its native ANSI renderer, Markdown, highlighting, and width helpers | Optional npm dependencies loaded only when entering TUI; the CLI reports the missing TUI packages if they were omitted. |

Desktop has separate manifests: `desktop/electron/` uses the packaged Electron host API, and `desktop/frontend/` dependencies are bundled into the renderer by Vite. Neither set is part of the CLI npm tarball. The manifests and lockfile remain the version authority; this table summarizes representative runtime roles rather than duplicating every package version.

```sh
pnpm --filter ligule run check-pack -- --work-root testplace/tmp/package-check-example-1
pnpm --filter ligule run verify-install -- testplace/tmp/package-check-example-1/ligule-<version>.tgz --work-root testplace/tmp/install-check-example-1
```

Replace the example directory names with unused names; pass the tarball path produced in the check-pack work root to `verify-install`. Both checks must use the same actual archive; do not infer the final package from workspace manifests alone.

### Core module boundaries

These modules hold shared data rules or projections; Host and Kernel remain owners of lifecycle and execution:

| Module | Responsibility and boundary |
| --- | --- |
| [`errors.ts`](../../core/src/errors.ts) and [`kernel/error.ts`](../../core/src/kernel/error.ts) | `errors.ts` owns shared error types and diagnostics; `kernel/error.ts` preserves compatibility exports. |
| [`data-root.ts`](../../core/src/data-root.ts) and [`workspace-identity.ts`](../../core/src/workspace-identity.ts) | Resolve the user data root and canonical workspace identity; configuration storage and workspace registries keep their own state. |
| [`kernel/observe.ts`](../../core/src/kernel/observe.ts) and [`session/spill.ts`](../../core/src/session/spill.ts) | Keep per-run file observations and oversized result sidecars in their respective Kernel and Session layers. |
| [`host/session-initial-settings.ts`](../../core/src/host/session-initial-settings.ts) | Parse and validate initial generation limits; Host retains Grant checks, provider selection, trust updates, and Session creation. |
| [`host/tool-catalog.ts`](../../core/src/host/tool-catalog.ts) | Assemble a disposable, non-executable settings catalog and close temporary registries; it does not own a live Session. |
| [`host/run-records.ts`](../../core/src/host/run-records.ts) | Project persisted Run receipts and event windows; Host remains responsible for caller scope and authorization. |
| [`media.ts`](../../core/src/media.ts) | Define image-reference validation and shared limits without taking storage or Session ownership. |
| [`tui.ts`](../../core/src/tui.ts) | Provide the supported Core facade used by the CLI/TUI adapter; implementations stay in their owning modules. |

## Runtime map

```mermaid
flowchart LR
  CLI[CLI] -->|in process| Host[Node Host]
  TUI[Native ANSI TUI] -->|in memory protocol| Host
  External[Local MCP client] -->|stdio MCP| MCP[MCP adapter]
  MCP --> Control[Process-local control]
  Control --> Host
  Web[React desktop UI] <-->|sandboxed Preload and IPC| Main[Electron Main]
  Main <-->|newline-delimited frames| Child[Node Host process]
  Child --> HostLogic[Host and kernel]
  Host --> Project[Project environment]
  Host --> Loop[Agent Loop]
  Host --> Session[Session JSONL]
  Loop --> Provider[Model provider]
  Loop --> Kernel[Kernel]
  Kernel --> Policy[Decision chain]
  Kernel --> Registry[Tool registry]
  Registry --> Tool[Registered tools]
  Tool --> Capability[Platform and I/O capabilities]
  Provider --> Endpoint[HTTP model endpoint]
```

`ligule run` and the default `ligule` invocation (or the compatible `ligule tui` command) create a Host in the Node process that owns the interface. The TUI sends protocol messages over an in-memory connection. The desktop frontend communicates with Electron Main through a fixed sandboxed Preload API; Main forwards protocol frames to the independent Node Host and manages windows, native interactions, and process lifecycle. The Host owns sessions, project state, policy, and model requests. See the [CLI](../../tui/src/cli.ts), [TUI adapter](../../tui/src/tui/start.ts), [frame transport](../../core/src/host/connection.ts), [Electron IPC](../../desktop/electron/ipc.ts), and [Preload API](../../desktop/electron/preload.ts).

The [project environment loader](../../core/src/host/environment.ts) supplies configuration layers and extension sources to CLI and Desktop Host entries. The [provider factory](../../core/src/host/provider.ts) validates the selected model wire format, capabilities and retry settings; an unconfigured Host accepts settings requests and rejects model runs explicitly. The [session mode transaction](../../core/src/host/session-mode.ts) owns restriction installation, prompt fragments, rollback, and the persisted mode fact. Host keeps session locks, active turns, routing and resource cleanup. TUI record projection lives in [transcript.ts](../../tui/src/tui/transcript.ts); Desktop's [stream buffer](../../desktop/frontend/src/session-stream.ts) separates partial output by session.

`ligule mcp-server --project <absolute-root>` exposes local control tools through the [MCP adapter](../../core/src/host/mcp-server.ts). The [control facade](../../core/src/host/control.ts) calls the same Host, tracks process-local operations, and limits session operations to the project authorized at startup. By default, it denies operations that require approval. With `--operator`, clients can reply to real pending approvals and questions and change supported session settings; hard denials cannot be overridden.

Trusted TUI/Desktop clients can create project-bound [Agent Control Grants](../../core/src/host/agent-control.ts); `--grant <id>` bounds session Permission, network access, and Policy to the Grant's defaults and ceilings, which the Host revalidates on requests. Disconnect cancels runs and releases session locks. Session JSONL persists session records, while operation IDs and the message queue exist only in the current process. See the [Agent Control via MCP guide](../agent-control/guide.en.md).

An active Run can accept bounded in-run input through `run.steer`; external control uses the same Host path through the `session.control` `steer` action. The Host binds the target `runId`, derives the source from the trusted connection, and does not accept a caller-claimed Human source. Required `runInput` events in Session format v3 or later record acceptance and application separately; the model projection and Reviewer evidence include only applied input. Inputs apply after a tool group settles and before the next Provider request. Natural completion closes input admission synchronously so a racing input cannot be lost. A pending approval or question is cancelled, and a late reply cannot affect the prior action. v0–v2 Sessions remain readable but do not accept `run.steer`.

## Delegated runs and external sessions

A run can carry a `DelegationSpec` with an optional `mode` and `outputSchema`, validated by the shared [delegation contract](../../core/src/delegation.ts). The internal `subagent` tool and MCP `ligule_run` / `ligule_run_start` share structured-output validation and the `RunResult` result type. An external MCP run continues in its original session; it does not automatically create a child session.

An internal subagent creates a derived Kernel and Loop in the same Host process, with its own Session JSONL record named from the parent Session ID plus `.sub-N`. It inherits the parent configuration, Provider, plugin tools, Permission, and Policy decision chain, but does not register the `subagent` tool. A parent turn can run three children concurrently by default; `[loop].maxConcurrentSubagents` can lower or raise that limit to at most eight. A child mode can only narrow the parent's available tools, and model-call, output, thinking, and loop budgets cannot exceed the parent limits. Its RunResult and Session reference return as the parent tool result, so failed or cancelled child records remain inspectable.

The wait-style `subagent` tool remains available. `subagent_start/status/message/wait/cancel` and the Host `subrun.start/status/message/wait/cancel` methods use the same manager and child Session. The child Session ID is also the stable `subrunId`; its Run Acceptance stores the parent Session, Run and optional tool call in Session format v4. A child can be queried after Host restart from its persisted Session and result sidecar, but an interrupted child is reported as `unknown` and is never replayed. A wait timeout does not cancel a child. Parent completion closes child admission and waits for active children; parent failure, cancellation or Host close cancels them and waits for their recorded terminal state.

An external client reaches the authorized Host Session through local stdio MCP and the Control facade. Trusted TUI/Desktop clients use local Agent Control IPC to observe status, answer interactions, or take over a task. The Host remains the Session writer; session locks prevent two Hosts from writing the same record at once. Reply results and control events use `source=human` or `source=controller` to distinguish local users from MCP operators; only local-user replies can save approval memory. Takeover cancels the active external turn, clears unsent controller messages, releases the Host session lock, and emits an ownership-transfer event. Revoking workspace trust makes the local Host stop managed processes started from that trust; other Hosts recheck the shared trust record and stop those processes when revocation is detected.

Session JSONL stores messages and tool events. Operation IDs, the event cache, pending requests, and the message queue belong to the Control process; after a restart, reopen a Session for live status, interactions, record reads, or further work, and do not reuse old operation IDs. An authorized durable receipt can instead be read with `ligule_run_get` without opening the Session writer. `run.wait` requires an explicit origin but does not authorize itself from that field. A trusted local UI can read both human and controller Receipts in its Session; the authenticated Agent Control bridge can read human Receipts and controller Receipts from its active Grant; other Hosts can read only their controller scope. The Host derives the scope from the persisted Run and verifies it against the caller context. A `requestKey` that matches multiple visible scopes returns `run_request_key_ambiguous`; use the unique `runId` to select a Receipt. The Host checks the matching receipt before returning a result.

```mermaid
flowchart LR
  Parent[Parent Kernel and Session] -->|subagent tool| Child[Derived Kernel and child Session JSONL]
  Child -->|RunResult and child Session reference| Parent
  MCP[Local stdio MCP] --> Control[Control facade and process-local run state]
  UI[TUI / Desktop] -->|Local Agent Control IPC| Control
  Control --> Host[Host for the authorized project]
  Host --> Log[(Session JSONL)]
```

## Kernel, plugins, tools, and capabilities

The kernel starts with an empty tool registry. The Host installs plugins through the [assembly loader](../../core/src/kernel/assembly.ts); a plugin registers tools and returns cleanup actions. The selected [tool mode](../../core/src/kernel/modes.ts) restricts which registered tools enter the model manifest and selects named prompt fragments. It does not implement tools or provide an approval decision.

A tool is the model-callable contract: a name, description, JSON parameter schema, and execution function. Its implementation may call code under [`core/src/capability/`](../../core/src/capability/), which performs environment-sensitive work such as path checks, shell selection, process management, network resolution, or clipboard access. A capability implementation is not automatically a model-callable tool. When policy records a `capability` label, that value names the operation used for that decision.

Every model tool call passes through [`kernel.call`](../../core/src/kernel/kernel.ts). The kernel checks registration and arguments, resolves declared command or network targets, then asks the decision chain to evaluate the call. The chain applies restrictions, guards, configured rules, automatic approval checks, and user approval in its defined order ([policy implementation](../../core/src/kernel/policy.ts)). Only an allowed call reaches the tool implementation. The kernel records the verdict and a result for completed, rejected, or failed calls; the model manifest contains only the tool name, description, and parameter schema.

Configured stdio MCP servers are launched in a dedicated process group on POSIX systems and in a Windows Job Object on Windows. Revoke, cancellation, and Host shutdown close the protocol transport, send a bounded graceful stop, then force-stop remaining owned processes. Cleanup failures remain visible and can be retried. POSIX process groups cover descendants that stay in the server's group; a descendant that deliberately moves into another process group with `setpgid` or starts a new session with `setsid` is outside that ownership boundary. POSIX MCP startup fails closed if the Node.js process-group launcher or Koffi's native `setsid` support is unavailable.

The built-in `delete` tool calls only the operating system recycle bin; Linux uses GIO's system trash operation. After a backend error, Ligule compares the object identity and top-level metadata at the original path with its pre-operation snapshot. A match returns the backend error; a failed match returns `delete_outcome_unknown`, instructing users to inspect the workspace and system trash before retrying. This check does not compare file contents or recursively verify directory contents. Ligule does not maintain its own trash listing or recovery storage. Shell delete commands continue through the Shell Permission, Policy, and Approval path.

`write` compares the file against the last full read immediately before replacing its content. The comparison and write are separate filesystem operations, so a concurrent external writer can still race that check. This tool does not provide an atomic compare-and-swap guarantee. The Host's same-path queue orders registered file mutations within one Host, but it cannot lock other Hosts, processes, or external editors.

`edit` keeps the legacy `anchor` / `replacement` form and also supports exact multi-range updates through `changes[]`. Both forms read the file at call time and add no prior full-read requirement. The legacy form requires one unique anchor. Multi-range calls require each nonempty `oldText` to occur exactly once and the selected original ranges not to overlap; a call accepts at most 32 changes and a combined 64 KiB of `oldText` and `newText`. Changes are applied by their positions in the original text. The display diff is capped at 8 KiB and explicitly marks truncation. An external writer can still change the file between reading, matching, and writing, so these checks do not provide cross-process atomic compare-and-swap.

Within one Host, registered `create`, `write`, `edit`, and `delete` operations are queued by the final target path after boundary resolution; sessions and subagents hosted by that Host share the queue. Permission and the target path are rechecked after waiting. If a `create`, `write`, or `edit` path resolves to a different file, the call fails with `write_target_changed`; `delete` uses its own target snapshot and fails with `delete_target_changed`. The queue does not coordinate other Hosts or processes, provide exactly-once execution, or prevent writes from external callers that do not use it.

After a filesystem error, `create`, `write`, and `edit` compare the current target with the before and expected contents: a confirmed write is returned as success, a confirmed unchanged target returns `<operation>_failed_unchanged`, and an unconfirmed result returns `<operation>_outcome_unknown`, requiring a reread before deciding whether to retry. `delete` uses the recycle-bin state check described above.

The Host keeps Permission and Policy as separate per-session state. Before Policy runs, Permission checks each tool's resource-access category for reads, writes, command execution, network, or external processes; Policy then decides whether to ask for approval or refuse. Command execution probes the selected Shell and platform capabilities through [`permission-capabilities.ts`](../../core/src/capability/permission-capabilities.ts). The interactive TUI and Desktop can change session Permission; see the [User guide: Sandbox and Shell isolation](../guide.en.md#sandbox-and-shell-isolation) for per-platform isolation details, limits, and `full-access` rules.

The `fetch` tool resolves addresses before Policy evaluation and pins each socket to an approved IP. It follows only same-origin redirects; each redirected resolution must remain within the original approved IP set. The result records the addresses actually contacted. Special-purpose IPv4/IPv6 ranges use the IANA `Forwardable` and `Globally Reachable` attributes to map into existing policy classes: forwardable but non-global destinations use `private` and require approval, non-destination or non-forwardable ranges use `unspecified` and are denied, and explicitly globally reachable assignments remain `public`. `shownBytes` counts source response bytes retained before UTF-8 decoding.

The default `minimal` mode also offers `managed_process` for commands such as development servers that must outlive one tool call. Start commands use the `exec` capability and retain its Permission, Script Binding, workspace trust, and Policy checks, including existing `exec` deny rules. Start requires an HTTP loopback health URL and waits for a 2xx response before returning a Session-scoped handle, port, and ready state; failed probes use bounded backoff, and cancellation or process exit interrupts the wait. Status, bounded logs, and explicit stop are scoped to the same Session; logs return at most 16 KiB.

If a stop cannot confirm process exit, the result reports failure with `terminationPending: true`; if the process has exited but Exec or Guardian resource cleanup is unconfirmed, it reports `cleanupPending: true`; both flags can be true when both facts remain unconfirmed. When startup and process-tree termination both fail, the start error retains its original code and reports both failures; the status view exposes them separately as `startupFailure` and `terminationFailure`. Later close/stop calls reuse an in-flight Lease request and retry failed resource cleanup with a bound. Up to 128 confirmed terminal entries are retained by completion order; entries with unknown liveness or unfinished cleanup are never evicted. Ordinary `exec` still waits for the command to finish and lets Guardian clean descendants. Managed processes stay in the Guardian/Job Object process tree and stop on run cancellation, Permission change, Session/Host close, or Grant revocation; Grants revoked or expired elsewhere are revalidated once per second. The health URL only limits Host probing; the command and active platform Permission determine the actual listen address and network access.

## One Agent Loop turn

```mermaid
sequenceDiagram
  actor User
  participant Adapter as CLI / TUI / desktop adapter
  participant Host as Node Host
  participant Loop as Agent Loop
  participant Session as Session record
  participant Provider as Model service
  participant Kernel as Kernel and policy chain
  participant Tool as Tool and platform capability
  User->>Adapter: Submit a message
  Adapter->>Host: run.start
  Host->>Session: Append user event and turn settings
  Host->>Loop: Run with session, provider, and kernel
  Loop->>Session: Read model view
  Loop->>Provider: Send prompt, tool manifest, and messages
  Provider-->>Loop: Stream text, reasoning, and tool calls
  Loop->>Session: Append assistant content and tool calls
  alt The model requests a tool
    Loop->>Kernel: Validate and request a verdict
    Kernel->>Kernel: Check restrictions, rules, and approval
    opt User approval is required
      Kernel->>Host: Wait for approval in this session
      Host-->>Adapter: approval.request
      Adapter-->>User: Show approval card
      User-->>Adapter: Allow or refuse
      Adapter->>Host: approval.respond
      Host-->>Kernel: Return the verdict
    end
    Kernel->>Tool: Run an allowed tool
    Tool-->>Kernel: Return result
    Kernel->>Session: Record verdict and tool result
    Loop->>Provider: Continue with the tool result
  else The model completes the turn
    Loop->>Session: Append completed, cancelled, or failed status
  end
  Host-->>Adapter: Status, events, and final result
  Adapter-->>User: Show session updates
```

The [Agent Loop](../../core/src/kernel/loop.ts) performs one user turn and any model/tool iterations it requires:

1. Append the user event and the effective turn settings to the session.
2. Render the system prompt, build the registered tool manifest, and project the session into model messages.
3. If configured, compact the request before sending it or once after a provider reports an oversized request.
4. Stream a model response and append its reasoning, text, and tool calls to the session.
5. Run each tool call through the kernel, append its result, then continue the loop when the model requested more work.
6. Append one terminal turn event for completion, cancellation, or failure.

The [model adapters](../../core/src/model/) implement the supported HTTP message formats. The Host selects a provider from the effective model service and reads credentials only when making a request. HTTP adapters require their protocol terminator and a supported finish reason. They emit a `finish` event; the Loop rejects output exhaustion and empty responses before declaring completion. Complete tool-call batches are parsed and schema-checked before execution. Schema refusals become tool results that the model can handle; invalid provider JSON or an incomplete stream fails the turn without replaying tools. Compaction summaries apply the same completion checks before writing a checkpoint.

Calls declared serial and tools that complete the run form ordering barriers. Consecutive independent calls run in a rolling pool capped by project `[loop].maxParallelTools`, which ranges from 1 to 32 and defaults to 4; internal subagents inherit the parent cap. On cancellation or an internal kernel/runtime error, the loop stops starting queued calls, waits for started calls to settle and clean up, then writes exactly one `tool_skipped` result for each unstarted call ID. Started tool effects are not rolled back. Overflow recovery is limited to one compaction retry per `run`; the allowance belongs to that run, so a later turn in the same Session receives a fresh allowance.

`model.outputTokens` is the request budget, distinct from legacy capability reductions. Services retain their compatible string `models` list and optionally attach `modelSettings` entries keyed by model ID. The selected entry supplies its display name, context window, and request output budget. A per-model output declaration can raise the conservative default for an unknown endpoint; it cannot raise verified endpoint/model ceilings or explicit capability reductions. Legacy configurations without that declaration retain their conservative ceiling. The [budget resolver](../../core/src/model/output-budget.ts) validates the effective limits; the same selected context window controls Host compaction. Provider reconstruction and session generation adoption keep changes at turn boundaries.

Host run progress is ephemeral, scoped to one active session/run, and derived from Loop, compaction, and approval/input events. `status.get` and `progress` notifications expose phase/timestamps/counts; active progress snapshots also carry the TaskBudget state so TUI and Desktop can display remaining execution time, cumulative interaction wait, and the Host's pause decision without polling the full status view. Activity notifications are coalesced while the Host snapshot retains actual event times. Terminal cleanup clears progress. No progress heartbeat is written into Session JSONL, and no default inactivity timer cancels runs.

## Session records and recovery

The append-only [session JSONL record](../../core/src/session/session.ts) is the source of truth for a conversation. Its first line identifies the record and project; later lines hold user and assistant messages, tool calls and results, turn state, model selection, Permission, Policy overrides, denial counters, and other events. Policy snapshots are ignorable to older readers and stay out of model messages and checkpoints. Session locks prevent two processes from writing the same record at once.

While a Provider response streams, [`stream-draft.ts`](../../core/src/session/stream-draft.ts) writes a separate provisional `<sessionId>.stream.json` snapshot. The first text or reasoning delta is saved immediately; later writes occur after 250 ms or 16 KiB of new content. Each channel keeps at most its last 8,192 UTF-16 characters and reports its total character count and whether earlier content was truncated. The bounded JSON snapshot is at most 128 KiB and is replaced atomically after a flushed temporary write. It is not a Session event, does not enter `modelView()`, and is removed once the assistant response is persisted.

A later writer never deletes leftover temporary snapshot files whose ownership it cannot establish. Host session read/observe and MCP `ligule_session_read` expose it separately as `provisionalOutput` with `provisional: true`; if the snapshot is invalid, they return `provisionalOutputError: session_stream_invalid` while still returning persisted records. A matching persisted `responseId` suppresses the leftover snapshot. A forced process termination can lose the latest batch that has not reached a snapshot write. The UI does not automatically restore or render this field; it is available through the protocol.

By default, records and sidecars live at `dataRoot()/workspaces/<readable-path>--<stable-hash>/sessions/`. Read-only listing and search include the former shared and project-local locations without migrating files; opening a legacy session copies it into the workspace folder and preserves the source.

The model view is a projection of the record, not a second transcript. Reasoning, labels, turn metadata, and usage remain available for display or recovery but are excluded from model messages where the projection rules require it. A branch copies a record or a prefix ending at a completed turn; it leaves the parent unchanged.

Compaction blocks are derived files; all blocks of a session live in one file that each compaction replaces atomically. Before use, ligule verifies each block's format, covered sequence range, and digest against the session events. If any validation fails or the file is absent, it rebuilds the model view from the JSONL record ([block validation](../../core/src/session/checkpoint.ts)). Compaction only appends blocks and never rewrites the record, so original events remain readable ([compaction](../../core/src/session/compaction.ts)). Through the `compact` tool the model inspects pressure and blocks, reads back originals, and may compact a chosen range with a summary it writes itself; the soft threshold injects a one-time ephemeral reminder while the hard threshold still compacts automatically. Oversized tool output and summaries are stored in sidecar files; the record and blocks retain the references needed to read or export the complete content.

When a session is reopened, recovery repairs dispatched tool calls that have no recorded result with an explicit unknown outcome. It does not replay them. This preserves a valid model projection without repeating an operation whose external effect may already have happened.

Harbor evaluation exports a selected persisted Session turn through [`sessionTurnToAtif()`](../../core/src/session/atif.ts) as ATIF-v1.8. This is an evaluation projection, not a complete execution replay: each persisted assistant response counts as one logical LLM call; hidden HTTP retries and system compaction are not counted. Subagent trajectories and image payloads are not embedded. Spill content is restored only after validation against the same Session directory; preview-only content is marked `spill_content_missing`, and unresolved references fail export. Omissions appear in `extra.ligule.missing_features` and per-call flags, so metrics that require missing evidence remain unknown. See the [Harbor adapter notes](../../evals/harbor/README.md).

## Session data flow

```mermaid
flowchart TD
  Config[User and project configuration] --> Environment[Project environment snapshot]
  Environment --> Provider[Model service and credential lookup]
  Environment --> Policy[Approval rules and tool mode]
  Client[CLI / TUI / desktop UI] --> Protocol[Host protocol]
  Protocol --> Host[Node Host]
  Host --> Log[Append-only session JSONL]
  Host --> Loop[Agent Loop]
  Log --> Projection[Model message projection]
  Projection --> Loop
  Loop --> Provider
  Loop --> Kernel[Kernel policy and tool execution]
  Kernel --> Log
  Log --> Checkpoint[Validated checkpoint]
  Log --> Spill[Tool-result sidecar]
  Log --> Export[Export and history browsing]
  Spill --> Export
```

Configuration layers are combined into a snapshot while the Host creates a project environment. The session JSONL is the source for messages and tool outcomes. Checkpoints and spill files contain derived data that can be validated or retrieved. History browsing and export read the record and available sidecars; a UI cache is not the source of session facts. The user data root and project workspace separately own user-level data and project attribution.

Configuration edits hold the target file lock through version checking, TOML editing, effective-configuration validation, and atomic replacement. The Host validates model changes before persistence, including shared defaults without project overrides, shared user changes in other loaded projects, and explicit session model selections. Rejected edits do not modify the file. Valid changes still apply at the existing session turn boundary. Both streaming SSE and non-streaming JSON adapters emit the same completion, usage, text, reasoning, and tool-call events into the Loop.

## Host protocol and clients

The Host protocol defines methods, request parameters, approval requests, question requests, and notifications in one [protocol table](../../core/src/host/protocol.ts). [`connection.ts`](../../core/src/host/connection.ts) carries newline-delimited JSON messages. The Host validates method parameters before dispatch and owns all session state; clients use protocol methods to create or open sessions, start and cancel turns, read records, answer requests, and change supported settings.

The CLI's single-turn commands call the Host directly. The TUI uses the same protocol over an in-memory connection. The desktop UI uses a TypeScript client through the fixed Preload API and Electron IPC; Main forwards frames without interpreting Host methods or session data. These transports differ, while the Host methods and kernel behavior remain shared.

`v0.1.5` introduces the following `@experimental` runtime modules, exported from `@ligule/core/runtime.js`, `@ligule/core/durable.js`, and `@ligule/core/daemon.js`:

- Runtime container and capability seams (`core/src/runtime/`): provide `root`, `workspace`, and `session` scopes, reverse-order disposal, layered Profile/Bundle assembly, and turn-boundary atomic reload (`runtime.profile.inspect` and trusted-UI-gated `runtime.reload`).
- SQLite WAL and session index bridge (`core/src/storage/` and `core/src/session/sqlite-bridge.ts`): built on Node.js 24 built-in `node:sqlite`, preserving append-only Session JSONL as the authoritative log while maintaining rebuildable `sessions` and `session_cursors` index tables alongside persistent `durable_tasks`, `durable_submissions`, and `run_receipts` state tables.
- Durable task state machine (`core/src/durable/`): provides single-transaction phase checkpoints, idempotent submissions, injectable-clock sleeps and signal waits, and cascading parent-child cancellation. Dispatched external side-effect tools are never replayed automatically and settle as `tool_outcome_unknown` on recovery.
- Resident Daemon (`core/src/daemon/`): supports Windows Named Pipes and POSIX Unix Domain Sockets with separate `token` and `controlToken` roles, plus `session.attach`, `session.replay`, and `session.detach` cursor replay and single-winner multi-client interaction settlement.

`v0.1.6` adds the following `@experimental` capabilities on top of that foundation:

- Model protocols and role routing (`core/src/model/responses.ts`, `core/src/model/gemini.ts`, `core/src/kernel/model-services.ts`): extends `ModelService.api` to `'messages' | 'chat-completions' | 'responses' | 'gemini'`. OpenAI Responses supports HTTP SSE/JSON and Node.js 24 native `WebSocket` (`responsesWebSocket = true`). Native Gemini uses `v1beta` with the `x-goog-api-key` header and never puts credentials in URL queries. `[model.routing]` maps `primary`, `compaction`, `memory`, `subagent`, and `reviewer` roles to configured services, validates strictly at load time, respects Grant `outputTokensCeiling`, and records usage in five separate buckets.
- Prefix-cache protection and SQLite v2 ledger (`core/src/storage/migrations.ts`, `core/src/session/cache-ledger.ts`): migration `v016_cache_and_memory` adds `cache_ledger`, `memory_extractions`, and `memory_items`. Messages attaches `cache_control: { type: 'ephemeral' }` to the static system prefix before `PROMPT_BOUNDARY` and to the last tool definition; Chat Completions and Responses forward the session `prompt_cache_key`. Each request records deterministic cache attribution (`initial`, `healthy`, `model_changed`, `prefix_changed`, `tools_changed`, `history_rewritten`, `upstream_miss`, `unreported`), surfaced in `usage.diagnostics`.
- Generational reversible compaction (`core/src/session/checkpoint.ts`, `core/src/session/compaction.ts`, `core/src/tools/compact.ts`): Checkpoint format v3 reads legacy v1/v2 files while adding `tier`, `generation`, `topic`, `survivedCount`, `active`, and `parentBlockIds`. Messages use deterministic `mNNNN` short references derived from Session `seq`. Non-adjacent completed ranges can be folded independently; surviving `young` blocks promote to `old`, contiguous `old` blocks merge to higher tiers (controllable via `[compaction].autoMergeOldBlocks = false`), blocks can be decompressed, and `search` scans summaries and folded raw events.
- Two-phase cross-session memory (`core/src/memory/`, `core/src/tools/memory.ts`): disabled by default (`[memory].enabled = false`), and untrusted project layers cannot enable it or override `idleDelayMs`, `maxUnusedDays`, `maxIndexBytes`, or `extractBatchLimit`. The `memory` tool enforces current-workspace/`global` scope boundaries and write permissions for `pin` and `forget`. Phase 1 schedules idempotent `memory_extract` Durable tasks after root-session idle delays and redacts secrets before writing `memory_extractions`. Phase 2 consolidates under `dataRoot()/memories/.consolidate.lock`, prunes expired unpinned items, writes Markdown plus an isolated local Git baseline under `dataRoot()/memories/` (never touching user repositories), mounts a bounded dynamic index strictly after `PROMPT_BOUNDARY`, and exposes the `memory` tool, `memory.list`/`memory.forget`/`memory.consolidate` Host methods, and `ligule memory` CLI commands.

`v0.1.7` adds the following `@experimental` execution and context-efficiency capabilities:

- Code Mode sandbox (`core/src/codemode/`, `core/src/tools/code-mode.ts`): runs scripts inside isolated QuickJS-WASM worker threads (`quickjs-emscripten-core` + `@jitl/quickjs-wasmfile-release-sync`) with default limits of `64 MiB`, `30_000 ms` (capped by `[codemode].maxTimeoutMs`), and `32 KiB` output, and no Node.js I/O, timers, `fetch`, `process`, or `WebAssembly`. Nested `tools.<name>(args)` calls carry `<outerCallId>:cm-<index>` back through `kernel.call()` for Permission, Policy, approval, and Durable `onBeforeExecute`/`onChildSettled` settlement; `store`/`load` is session-isolated and persisted atomically on success (`1 MiB`), `image()` persists via `MediaStore`, and `exportMarkdown` hides raw child payloads while attaching `callsSummary`.
- Deferred Tool Search (`core/src/tools/tool-search.ts`, `core/src/kernel/kernel.ts`): when deferrable tools (e.g. MCP and custom tools) exceed `[tools].deferThreshold` (default `16`; `0` disables deferral), the initial manifest exposes only core direct tools, fixed-disclosure tools, and `tool_search`. Activated tools append lexicographically to keep `tools_hash` stable and replay from `toolSearchActivated` JSONL events on reopen; blind calls return `tool_not_loaded`, and Mode- or Permission-hidden tools stay unreachable.
- Built-in stdio LSP and post-edit diagnostics (`core/src/lsp/`, `core/src/tools/lsp.ts`, `LSP_SERVICE`): provides an `8 MiB` `Content-Length` JSON-RPC 2.0 transport reusing `win32-job.ts` and `mcp-posix.ts` for process-tree cleanup, with untrusted-layer guards preventing project/local config from re-enabling `[lsp].enabled` or declaring `lsp.servers` commands. Both `lsp` and post-edit diagnostics require `external` permission; diagnostics obey `[lsp].postEditTimeoutMs` (default `2_000 ms`) and `[lsp].maxDiagnosticsPerFile` (default up to `20`, configurable to `200`), and Host closes workspace servers on retire or permission narrowing only when no other eligible session or owner remains, or immediately on trust revocation.

`v0.1.8` adds the following `@experimental` cross-environment and client-delivery capabilities:

- Unified `ExecHost` (`core/src/exec-host/`, `EXEC_HOST_SERVICE`): exposes a single capability-negotiated interface across `local`, `ssh`, and `container` providers with 4-byte length-prefixed framing (`ExecHostFrameDecoder`), anti-replay RPC (`exec_host_outcome_unknown` on mid-flight disconnect), and live `probe()`. Untrusted project/local configuration cannot declare `[exec_host.ssh]` or `[exec_host.container]`. SSH enforces `StrictHostKeyChecking=yes`, `BatchMode=yes`, `--` option guards, and `stdin`-piped file content with remote boundary checks. Container rejects privileged/sensitive mounts (`docker.sock`, home, `/`, `.ssh`, symlink escapes), forces `--network none` whenever `network !== 'unrestricted'`, and applies `:ro` to all mounts in `read-only` mode. `EXEC_HOST_SERVICE` supplies an optional async `spawnProcess` callback to `LSP_SERVICE`.
- Local Web-First gateway (`core/src/web/`, `ligule web`): binds to loopback by default (refusing non-loopback addresses without explicit opt-in), exchanges a strictly single-use launch token for an `HttpOnly`, `SameSite=Strict` session cookie (bounded LRU/TTL session map), enforces Host/Origin/auth checks on HTTP static routes, API routes, and WebSocket upgrades (128 KiB inbound frame limit, binary frame rejection), and supports both in-process `serveHost` (with bidirectional request correlation) and `--daemon` mode connecting with `clientKind: 'web'`.
- Shared Desktop/Web `ClientTransport` (`desktop/frontend/src/transport/`): unifies Electron IPC (`IpcTransport`) and browser WebSocket (`WsTransport`) behind a single interface with explicit native/web capability flags, standard `session.attach` cursor replay on reconnect, and fail-fast rejection of requests made while disconnected.
- Zero-dependency differential TUI renderer (`tui/src/tui/renderer/`): replaces React/Ink in `@ligule/tui` with per-instance hooks, atomic `<Static>` + live frame commits using Synchronized Output (`CSI ? 2026`), scrollback-preserving relative updates on the main screen, Bracketed Paste, ANSI/CJK width-aware word wrapping and truncation, `NO_COLOR` support, and real `suspendTerminal()`.

`v0.1.9` adds the following `@experimental` autonomous collaboration and delivery capabilities:

- Native Git Worktree isolation (`core/src/worktree/`, `WORKTREE_SERVICE`, `core/src/capability/git-safety.ts`): creates isolated worktrees and branches under `config.worktree.rootDir` (default `dataRoot()/worktrees/`, trusted user config only) via bounded argument-array `git` invocations, reuses executable filter checks, rejects invalid branch names and dirty removals unless `force: true` and `approvedForce: true` are passed (`worktree_force_approval_required`), inherits workspace trust verification from the parent project root while binding child `workspaceRoot` and `boundary` to the worktree, preserves parent `projectRoot` on the child session header, and exposes `worktree.list`, `worktree.status`, and `worktree.remove` RPCs alongside `worktree: true` on `subagent_start` / `subrun.start`.
- Shared Task DAG and Agent Message Board (`core/src/team/`, `core/src/tools/team.ts`): SQLite migration `v019_collaboration_and_goals` adds `worktrees`, `team_tasks`, `team_messages`, and `goals`. `team_tasks` uses positive-integer `revision` CAS checks, transaction-scoped DFS cycle rejection, computed `ready` flags, and `writeScopeWarnings` prefix-overlap notices. `team_messages` derives `sender_session_id` exclusively from trusted runtime context (failing closed with `team_sender_identity_unavailable`) and rejects cross-team access. Team tools register only when trusted user config sets `[team].enabled = true`.
- Same-session Goal continuation (`core/src/goal/`, `core/src/tools/goal.ts`): persists `active` / `paused` / `blocked` / `complete` state with CAS revisions and bounded `maxGoalRounds` (default `10`, ceiling `50`). Evaluates continuation at natural Loop completion points, terminates on `goal_complete` tool calls or standalone-line `GOAL_COMPLETE`, yields to cancellation, user steer input, dispatch-scoped permission denials bound to the initiating `goalId`, and budget exhaustion codes such as `task_model_budget_exhausted`. Commits goal phase transitions atomically with durable `goal_round` task settlement and next-round scheduling in one SQLite transaction, reconciles pending rounds on restart (`reconcilePendingGoalRounds`), and exposes `goal.set`, `goal.get`, `goal.pause`, `goal.resume`, and `goal.clear` RPCs plus `ligule goal` and TUI `/goal` commands.
- Shipped prompt templates and zero-history adversarial review (`core/prompts/grill.md`, `core/prompts/task-to-pr.md`, `core/src/host/adversarial-review.ts`): adds a lowest-priority `shipped` template layer for `/grill` and `/task-to-pr`. Multi-round adversarial review builds a fresh user prompt with zero main-agent chat history per round, routes through `[model.routing].reviewer` via the guarded session role provider, supports bounded `read_workspace_file` calls outside the diff, re-verifies any active delegation grant, wires real main-agent fix turns and `readProjectWorkspaceDiff` refreshes when `maxRounds > 1`, forwards `dismissedFindings` with reasons, tracks `purpose: 'reviewer'` usage independently, and is exposed via `review.adversarial` and `ligule review`.
- Forge seam (`core/src/forge/`, `core/src/tools/forge.ts`, `FORGE_SERVICE`): provides GitHub (REST + GraphQL unified ReviewThread Node IDs `PRRT_...`) and GitLab REST v4 providers registered from trusted user `[forge.providers]` plus defaults. Routes requests through DNS-pinned `requestNetworkTarget` with HTTPS enforcement (loopback allowed for tests), header-only Personal Access Token delivery via `resolveCredential`, `headSha` freshness validation (`forge_head_sha_stale`), redirect blocking (`forge_redirect_blocked`), and zero automatic retries on non-idempotent writes (`forge_write_uncertain`). Forge write tools require per-call manual approval even under `auto` policy, fail preflight under `read-only` profiles (`permission_read_only`), and intentionally exclude merge operations so human review remains mandatory.

`v0.1.10` adds the following `@experimental` ecosystem integration, evaluation-gate, and static security capabilities:

- ACP stdio server (`core/src/acp/`, `ligule acp`): serves JSON-RPC 2.0 over newline-delimited stdio (`1 MiB` frame limit) reusing `core/src/host/control.ts` and Agent Control Grant ceilings without duplicating session state. Denies approval-required actions by default; passing `--operator` with an allowed grant enables bidirectional permission forwarding while keeping `source = 'controller'` isolated from human approval memory.
- Durable Cron and HMAC Webhook triggers (`core/src/automation/`, `ligule schedule`): SQLite migration `v0110_automation_im_eval` adds `automations`, `automation_deliveries`, `im_messages`, `im_receipts`, `harness_eval_candidates`, `harness_eval_runs`, `harness_eval_audit`, and `harness_eval_active`. Cron schedules park on `DurableEngine.sleepUntil`, coalesce overdue windows on restart, and require a valid `grant_id`. The Webhook gateway binds to `127.0.0.1` by default, verifies `HMAC-SHA256(timestamp + "." + automationId + "." + eventId + "." + rawBody)` with `timingSafeEqual` and skew bounds (`300_000 ms`), and deduplicates `eventId` via `automation_deliveries`.
- IM automation layer (`core/src/im/`, `IM_SERVICE`, `ligule im status`): enforces explicit chat/sender allowlists, SQLite inbound deduplication (`message_key`), outbound `operationId` idempotency (`im_operation_conflict` on payload mismatch, `uncertain` never auto-retried), SSRF-safe media fetching (blocking `file:`, loopback, private, link-local, multicast IPs, and redirects), and strict `source = 'im'` isolation from human approval memory. Includes reference Telegram and Feishu adapters.
- Harness eval-gate (`core/src/eval-gate/`, `ligule eval-gate`): addresses candidate configurations by canonical SHA-256 hash, enforces append-only SQLite triggers on candidates, runs, and audit tables, runs deterministic `recorded-v1` paired evaluations, and atomically promotes or rolls back the active pointer without mutating live running session configs.
- AgentShield static security scan (`core/src/security/shield.ts`, `ligule security scan`): scans Skills, JS extensions, modes, and MCP configs for plaintext credentials (always redacted in reports), prompt injection, dangerous code/hooks (`NODE_TLS_REJECT_UNAUTHORIZED=0`, `eval`), and overly broad permissions. Critical findings block extension enablement (`extensions.set`) and `RuntimeReloader` reloads (`security_shield_blocked`).

## Related guides

The [glossary](GLOSSARY.en.md) defines shared terms. [Contributing](../../.github/CONTRIBUTING.md) and [Testing](TESTING.en.md) list development commands and validation scope. The [user guide](../guide.en.md) explains CLI, TUI, and desktop workflows.
