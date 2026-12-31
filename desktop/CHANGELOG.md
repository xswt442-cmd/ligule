# 桌面版更新记录 / Desktop Changelog

此文件只记录 Ligule Desktop 的安装包与桌面应用变化。CLI/TUI 更新单独记录在 `tui/CHANGELOG.md`。

This file records Ligule Desktop installer and application changes only. CLI/TUI updates are tracked separately in `tui/CHANGELOG.md`.

## [Unreleased]

### 简体中文

**修复**

- Desktop Electron Host 在恢复会话时将待处理交互与请求帧重新登记到 `pendingDaemonInteractions`，前端 WebSocket 传输层规范化磁盘恢复帧、排空 `truncated` 回放分页并派发 `provisional.output`。
- 随共享 Core 修复 Daemon 多工作区路由归属、`session.attach` 分页上限与 Grant 角色模型校验。
- 随共享 Core 修复压缩隐藏载荷过滤、`run_code` 图像顶层投影与 `runtime.reload` 记忆热更新。
- 随共享 Core 改进容器能力探测与 Worktree 子模块脏状态检测，补齐对抗式评审截断保护、ACP v1 字段对齐及 SQLite 资产盘点清理守护。
- 随共享 Core 修复工作区级 SQLite 清理隔离与终态白名单、`session.replay` 字节上限与 `hasMore` 区分、Daemon 多工作区冲突/歧义校验及问题检查点持久化。
- 前端消费重连时的 `provisional.output`，并将 WebSocket 回放分页上限提高至 512 且在未追平时发出 `ws_replay_incomplete`。
- 随共享 Core 修复跨进程持锁会话清理保护、损坏记忆引用阻断 GC、辅助角色 Grant 模型校验、`memory.forget` 工作区范围校验、Daemon 原子订阅、`nextCursor` 重算与全帧字节预算、压缩跨块子 Run 可见性及 ACP `session/load` 分页回放。
- Desktop Electron 主进程与前端渲染层同步处理 `interaction.cancelled` 以避免已取消交互重连复活，WebSocket 传输层增加游标去重并避免 `provisional.output` 重复派发。
- 随共享 Core 在 Daemon 中接入可选 Telegram 轮询与飞书验签回调（通过本地回环测试；真实云端凭据待联调）。注：远程 `ExecHost` 在 v0.2.0 仍为实验性基础设施，仅接入远程 LSP 启动。
- 桌面审批卡在不完整（`incomplete: true`）且未加载详情时禁用允许与记住操作，保留拒绝与补取详情；WebSocket 传输层改为按 `runId` 抑制 `provisional.output` 并在跨页恢复中共享取消/结算状态，Web Daemon 桥补齐 `session.replay` 交互登记与未登记显式报错。

### English

**Fixed**

- Registered restored `pendingInteractions` and request frames in `pendingDaemonInteractions` inside Desktop Electron Host, and updated the frontend WebSocket transport to normalize disk-recovered frames, drain `truncated` replay pages, and emit `provisional.output`.
- Inherited shared Core fixes for Daemon multi-workspace routing and bounded `session.attach` paging, Grant role model checks, hidden nested payload filtering during compaction, top-level `run_code` image projection, live `runtime.reload` memory updates, container capability probing, Worktree dirty submodule detection, truncated adversarial review guards, ACP v1 contract alignment, and SQLite asset inspection/cleanup guards.
- Inherited shared Core fixes for strict workspace-scoped SQLite cleanup and settled-status whitelists, 4 MiB bounded `session.replay` paging with `hasMore` separation, strict multi-workspace conflict/ambiguity rejection, and persisted `questions`/`projectRoot` checkpoints.
- Handled reconnected `provisional.output` notifications in the frontend UI, raised WebSocket replay drain limit to 512 pages, and emitted `ws_replay_incomplete` on stalled or truncated recovery.
- Inherited shared Core fixes for cross-process locked session protection and corrupted memory reference guards during DB GC, dispatch-time Grant checks on auxiliary roles, `memory.forget` scope enforcement, atomic Daemon attach, post-trim `nextCursor` recomputation and full-frame byte budgets, cross-block subrun visibility in compaction, and paginated ACP `session/load` history replay.
- Added `interaction.cancelled` parity in Desktop Electron main and renderer replay state to prevent cancelled interactions from resurrecting, plus WebSocket cursor deduplication and single `provisional.output` emission per attach.
- Inherited opt-in Telegram polling and signed Feishu webhook callbacks in Daemon (verified with local loopback servers; live cloud credentials remain pending). Note: remote `ExecHost` remains experimental infrastructure wired to remote LSP spawning in v0.2.0.
- Disabled Allow and Remember on incomplete approvals until full details load while keeping Deny available; scoped Web `provisional.output` suppression by `runId`, shared settled/cancelled tracking across replay pages, and registered restored interactions on `session.replay` in the Web Daemon bridge with explicit `interaction_not_registered` errors.

## [0.1.10] - 2026-12-29

### 简体中文

**新增（实验性）**

- 随共享 Core 新增 ACP stdio 服务端接口（`core/src/acp/`），复用 `host/control.ts` 与 Grant 权限上限，默认拒绝审批操作。
- 随共享 Core 新增 SQLite 迁移 `v0110_automation_im_eval`、Durable Cron 调度器与 HMAC-SHA256 Webhook 网关（`core/src/automation/`）。Cron 在触发前原子认领 `(automation_id, event_id)`，Webhook 按复合键去重。
- 随共享 Core 新增 `IM_SERVICE` 接入层（`core/src/im/`），支持准入白名单、入站并发认领与失败重投、出站 `operationId` 幂等、防 SSRF 二进制媒体拉取及 Telegram/飞书适配器。
- 随共享 Core 新增只增 SQLite 评测门禁（`core/src/eval-gate/`），支持 `recorded-v1` 配对评测、防溢出的均值计算以及原子晋升或回滚。
- 随共享 Core 新增 AgentShield 静态安全扫描器（`core/src/security/shield.ts`），在扩展启用、热重载与 MCP 信任前阻断 `critical` 风险。

**安全**

- `project` 与 `local` 不可信配置层禁止配置 `[webhook]` 或 `[im]`；Daemon 仅从用户层加载并通过 Grant 隔离派发自动化任务。
- SQLite 连接默认开启 `PRAGMA recursive_triggers = ON`，拦截针对 `eval-gate` 只增表的 `INSERT OR REPLACE` 覆盖写入。
- AgentShield 修复 JSON 转义引号脱敏、裸回车空白漏检与符号链接越界读取，并豁免 `*Env` 与 `*_ENV` 变量引用字段。

### English

**Added (experimental)**

- Added the ACP stdio server module (`core/src/acp/`) via shared Core, reusing `host/control.ts` and Grant ceilings while denying approval-required actions by default.
- Added SQLite migration `v0110_automation_im_eval`, the Durable Cron scheduler, and the HMAC-SHA256 Webhook gateway (`core/src/automation/`) via shared Core, with atomic `(automation_id, event_id)` claiming and composite deduplication.
- Added `IM_SERVICE` (`core/src/im/`) via shared Core with allowlist admission, atomic inbound claim/retry, outbound `operationId` idempotency, SSRF-safe binary media fetching, and Telegram/Feishu adapters.
- Added the append-only `eval-gate` (`core/src/eval-gate/`) via shared Core with overflow-safe Welford mean deltas for deterministic `recorded-v1` paired evaluation promotion and rollback.
- Added the AgentShield static security scanner (`core/src/security/shield.ts`) via shared Core, blocking `critical` findings before extension enablement, candidate hot reload, and MCP trust.

**Security**

- Blocked untrusted `project` and `local` config layers from setting `[webhook]` or `[im]`; the Daemon loads both from the user layer only and dispatches automation runs under Grant isolation.
- Enabled `PRAGMA recursive_triggers = ON` on SQLite connections so `INSERT OR REPLACE` cannot overwrite `eval-gate` append-only tables.
- Hardened AgentShield JSON escaped-quote redaction, bare carriage-return whitespace parsing, and handle-verified file reads while exempting `*Env` and `*_ENV` variable-name fields.

## [0.1.9] - 2026-12-28

### 简体中文

**新增（实验性）**

- 随共享 Core 新增原生 Git Worktree 隔离（`WORKTREE_SERVICE`、`worktree.list`/`worktree.status`/`worktree.remove` RPC）。子代理 `worktree: true` 会隔离工作树并继承父根目录信任校验，强制清理脏工作树需显式审批。
- 随共享 Core 新增共享任务 DAG 与消息板（`core/src/team/`、`team_task_*` / `team_message_*` 工具）。基于迁移 `v019_collaboration_and_goals` 提供 `revision` CAS、环检测、`writeScopeWarnings` 与发送者身份校验。
- 随共享 Core 新增同会话持久 Goal 闭环（`core/src/goal/`、`goal_complete`、`goal.*` RPC），目标阶段更新与 Durable `goal_round` 结算原子提交。预算耗尽会被识别，权限拒绝绑定派发时的 `goalId`。
- 随共享 Core 新增零历史对抗审查（`review.adversarial`）、Forge 集成（`FORGE_SERVICE`）及 `/grill`、`/task-to-pr` 模板。Forge 固定 DNS 请求目标并要求写工具逐次审批与 `headSha` 校验。

**安全**

- `project` 与 `local` 不可信配置层禁止开启 `[team].enabled`、`[forge].enabled`、声明 `[forge.providers]` 或覆盖 `[worktree].rootDir`。

### English

**Added (experimental)**

- Added native Git worktree isolation (`WORKTREE_SERVICE`, `worktree.list`/`worktree.status`/`worktree.remove` RPCs) via shared Core, isolating subagent files and branches under a worktree while inheriting parent workspace trust and requiring explicit approval for dirty forced removal.
- Added shared task DAG and message board (`core/src/team/`, `team_task_*` and `team_message_*` tools) backed by SQLite migration `v019_collaboration_and_goals` with positive-integer `revision` CAS checks, cycle detection, `writeScopeWarnings`, and runtime-bound sender identity.
- Added same-session persistent Goal loops (`core/src/goal/`, `goal_complete`, `goal.*` RPCs) via shared Core with atomic single-transaction durable `goal_round` settlement, restart reconciliation, budget exhaustion detection, and dispatch-scoped permission denial tracking.
- Added zero-history multi-round adversarial review (`review.adversarial`), Forge GitHub/GitLab integration (`FORGE_SERVICE` with DNS-pinned requests, mandatory write approval, `headSha` checks, and no merge capability), and shipped `/grill` and `/task-to-pr` templates via shared Core.

**Security**

- Blocked untrusted `project` and `local` config layers from enabling `[team].enabled`, enabling `[forge].enabled`, declaring `[forge.providers]`, or overriding `[worktree].rootDir`.

## [0.1.8] - 2026-12-27

### 简体中文

**新增（实验性）**

- 前端新增统一 `ClientTransport` 传输抽象（`desktop/frontend/src/transport/`），封装 Electron Preload IPC 与同源 WebSocket。
- WebSocket 传输支持指数退避重连与游标回放，构建产物可由 `ligule web` 直接托管。
- 随共享 Core 新增统一 `ExecHost` 执行世界契约（`local`、`ssh`、`container`）。同步新增本地 Web 网关（`core/src/web/`）。

### English

**Added (experimental)**

- Added a unified `ClientTransport` abstraction (`desktop/frontend/src/transport/`) supporting both Electron Preload IPC (`createIpcTransport`) and same-origin browser WebSocket (`createWsTransport` with exponential backoff reconnect and cursor replay), allowing the built frontend bundle to run under `ligule web` while preserving native desktop capabilities.
- Adopted unified `ExecHost` execution-world contracts (`local`, `ssh`, `container`) and the local Web gateway (`core/src/web/`) from shared Core.

## [0.1.7] - 2026-12-27

### 简体中文

**新增（实验性）**

- 随共享 Core 新增 Code Mode（`run_code` 工具与 `[codemode]` 配置），基于隔离 QuickJS-WASM Worker 运行脚本并经 `kernel.call()` 执行权限校验与 Durable 子调用结算。支持按会话隔离的 `store`/`load`、`MediaStore` 持久化 `image()` 输出及导出 Markdown 时的 `callsSummary`。
- 随共享 Core 新增延迟工具搜索（`tool_search` 与 `[tools].deferThreshold`，默认 `16`），仅统计可延迟工具并按字典序追加已激活工具。激活记录通过 `toolSearchActivated` 事件持久化并在重开会话时恢复。
- 随共享 Core 新增内置 stdio LSP 接缝（`LSP_SERVICE`）与 `lsp` 工具，要求 `external` 权限并支持 1-based 行列号与 0-based UTF-16 坐标互转。改后诊断按 `[lsp].postEditTimeoutMs`（默认 `2_000 ms`）和 `[lsp].maxDiagnosticsPerFile`（默认最多 `20` 条，可配置至 `200` 条）有界返回，退休仅在无其他会话或外部持有者时关闭，权限收窄仅在无其他获准会话时关闭，取消信任时立即关闭。

### English

**Added (experimental)**

- Added Code Mode (`run_code` tool and `[codemode]` config) via shared Core inside isolated QuickJS-WASM worker threads, routing nested calls through `kernel.call()` for permission, policy, approval, and Durable child settlement. Supports session-isolated `store`/`load`, `MediaStore`-backed `image()` outputs, and `callsSummary` in Markdown exports.
- Added deferred tool search (`tool_search` and `[tools].deferThreshold`, default `16`) via shared Core, counting deferrable tools only and appending activated schemas lexicographically. Activations persist via `toolSearchActivated` events across session reopen.
- Added built-in stdio LSP (`LSP_SERVICE`), the `lsp` tool (requiring `external` permission), and bounded post-edit diagnostics via `[lsp].postEditTimeoutMs` (default `2_000 ms`) and `[lsp].maxDiagnosticsPerFile` (default up to `20`, configurable to `200`) from shared Core. Shared workspace servers close on retire only when no other session or external owner remains, on permission narrowing only when no other permitted session remains, and immediately on trust revocation.

## [0.1.6] - 2026-12-26

### 简体中文

**新增（实验性）**

- 随共享 Core 支持 OpenAI Responses API（含原生 WebSocket）和原生 Gemini API（`v1beta`）。同时新增 `[model.routing]` 五角色路由与五类用途用量分账。
- 随共享 Core 升级 Checkpoint v3 压缩引擎，支持 `mNNNN` 短引用、区间合并、按需解压与检索。同时新增 SQLite v2–v4 迁移与默认关闭的两阶段长期记忆管线。

**安全与修复**

- Electron 主进程在 `LIGULE_DAEMON=1` 下加固握手超时与帧上限校验，启动前注册默认工作区。同时转发双向 `approval`/`question` 交互及结算通知。
- 渲染进程消费 `approval.settled`、`question.settled` 与 `interaction.cancelled` 并移除卡片与草稿。取消匹配兼容业务 `requestId` 与传输帧 ID。
- 打开与重连会话时先分页恢复挂起交互，再推进游标。同时按通道水位与字符数合并 `provisionalOutput` 与实时 delta。
- 随共享 Core 强制非回环 HTTPS/WSS 校验，并校验记忆与路由的凭据绑定。同时补齐连接级 `session.create` 信任检查、Worker 限时正则搜索与 Durable 写入围栏。

### English

**Added (experimental)**

- Added support via shared Core for the OpenAI Responses API (HTTP SSE/JSON and Node.js 24 native WebSocket), native Gemini API (`v1beta` with `x-goog-api-key` header auth), `[model.routing]` five-role routing, and five-purpose usage accounting.
- Added Checkpoint v3 compaction (`mNNNN` short refs, merging, decompression, and search), SQLite v2–v4 migrations (cache ledger, long-term memory, and cross-process leases), and the opt-in two-phase memory pipeline via shared Core.

**Security and fixed**

- Hardened Electron Main `LIGULE_DAEMON=1` handshakes with timeouts and frame limits, registered the default workspace before ready, and bridged bidirectional `approval`/`question` requests and settlement notifications.
- Updated the renderer to remove settled or cancelled interaction cards and drafts on `approval.settled`, `question.settled`, and `interaction.cancelled`, matching both business `requestId` and transport frame IDs.
- Paginated `session.attach` and restored pending interactions before advancing cursors, and merged `provisionalOutput` with live deltas using per-channel settle watermarks and character coverage to avoid dropped prefixes or duplicated truncated snapshots.
- Inherited HTTPS/WSS enforcement, memory and routing credential-binding authorization, connection-level `session.create` trust checks, worker-bounded regex search, and cross-process Durable ownership fencing from shared Core.

## [0.1.5] - 2026-12-26

### 简体中文

**新增（实验性）**

- Electron 主进程在设置 `LIGULE_DAEMON=1` 时附着本地常驻 Daemon 并转发协议帧。默认仍以独立子进程启动 Host，桌面界面布局保持不变。

**改进**

- Desktop Host 启动时打开 SQLite WAL 状态库，执行 Durable 任务恢复，并将未决外部工具结果幂等对账到 Session JSONL。
- 前端会话流缓冲记录单调游标，并在打开或重连会话时应用服务端持久化的 `provisionalOutput` 快照。
- `Host` 支持在回合边界通过 `runtime.reload` 受控重载配置与 Provider 代次。

### English

**Added (experimental)**

- Electron Main attaches to a local resident Daemon and bridges protocol frames when `LIGULE_DAEMON=1` is set. Spawning an isolated Host child process remains the default, and desktop layouts are unchanged.

**Improved**

- Desktop Host opens the SQLite WAL state database on startup, runs durable task recovery, and idempotently reconciles unknown external tool outcomes to Session JSONL.
- The frontend session stream buffer tracks monotonic cursors and applies persisted `provisionalOutput` snapshots when opening or reconnecting to a session.
- `Host` supports controlled configuration and provider-generation reloads at turn boundaries via `runtime.reload`.

## [0.1.4] - 2026-11-29

### 简体中文

**改进**

- 设置、帮助和低频面板按需加载。打开帮助时只加载当前语言的指南。
- 转录更新时复用未变化的 Markdown 与代码高亮结果，减少流式输出中的重复处理。
- 空闲会话在切换模型生成预算后，使用新预算计算上下文压缩阈值。

**修复**

- 系统通知在 Electron 主进程校验内容，并按应用语言生成显示文本。
- 工具审批后的配置与权限复检会保留当前运行的工作区信任。

### English

**Improved**

- Settings, Help, and less frequently used panels load on demand. Help loads only the guide for the current language.
- Transcript updates reuse unchanged Markdown and syntax highlighting during streaming.
- Idle sessions use the new generation budget to calculate the context compaction threshold after a model budget change.

**Fixed**

- Electron Main validates system notification payloads and formats the displayed text in the application's language.
- Configuration and permission rechecks after tool approval preserve workspace trust for the current run.

## [0.1.3] - 2026-11-21

### 简体中文

**改进**

- `edit` 支持一次精确修改多个唯一且互不重叠的片段，旧单锚点参数仍可用，结果提供有界 Diff。
- 同一 Host 对同一路径的 `create`、`write`、`edit`、`delete` 按顺序执行。文件操作报错后会复核目标，并区分已确认状态与无法确认的结果。
- 外控事件窗口出现缺口时，Desktop 会提示可能缺少未落盘的实时片段，同时从 Host 刷新可核验的持久转录并保留会话记录顺序。

**修复**

- 慢速冷启动期间，Host 偏好设置读取与写入使用独立的等待期限。这避免了读取在 Host 完成初始化前提前失败。
- Linux AppImage/deb 明确包含 MIT 许可证，并设置匹配 `ligule.desktop` 的窗口标识。这保证启动器条目可识别运行中的窗口。
- 检查记录带有开始/结束时间与执行日志引用。导出与会话展示这些事实，旧记录把缺失字段显示为未知，不再推断完整性。
- 导出件包含每条执行命令的引用、时段、退出结果、有界日志摘录与基线正文。无法导出时写明原因。
- 通过 include、includeIf 或 worktree 配置定义的仓库过滤器会被识别并拒绝执行。会话文件边界窄于 Git 仓库根目录时，Git 状态与 diff 明确拒绝读取。
- Side Chat 用同一版本的有界快照核对选中内容，来自后续页的选择不再被误判为无法验证。
- Operation Session 只保留其手动命令的记录与控制。来源权限收窄后，写文件、导出或启动新 Run 仍然被拒绝。
- 随包指南不再出现内部阶段编号。
- Project Git 面板会说明「当前会话文件边界窄于仓库根目录」并停止读取状态与改动。
- 交付面板展示每次检查的时段与执行日志引用（字节数与 SHA-256），旧记录显示为未知。
- 切换会话、关闭面板或 Host 重启后，命令工作台与交付面板的迟到读取不再写入当前视图。
- 运行结束时的资源收口失败会记录为 `run_resources_settle_failed` 或 `run_resources_finish_failed`，并保留原始失败原因与失败资源名，不再只显示通用运行时错误。

### English

**Improved**

- `edit` can update multiple unique, non-overlapping text ranges in one exact-match call. The single-anchor form remains supported, and results include a bounded diff.
- Within one Host, `create`, `write`, `edit`, and `delete` calls targeting the same path run in order. After a filesystem error, the target is rechecked and the result reports a confirmed state or an unknown outcome.
- When external-control events fall outside the retained window, Desktop warns that transient updates may be missing and refreshes the verifiable persisted transcript from the Host while preserving session record order.

**Fixed**

- Host preference reads now have a separate startup allowance from writes, preventing a slow cold start from failing before the Host finishes initializing.
- Linux AppImage/deb packages include the MIT license and use a window identity matching `ligule.desktop`, so desktop launchers can associate the running window with its entry.
- Check records carry their start and end times and the execution log reference; exports and sessions show these facts, and older records display missing fields as unknown instead of inferring completeness.
- Exports include each execution command reference, window, outcome, bounded log excerpt, and baseline text; when something cannot be exported, the reason is written down.
- Repository filters defined through include, includeIf, or worktree config are detected and refused; when the Session file boundary is narrower than the Git repository root, Git status and diff are refused instead of returning content from outside the boundary.
- Side Chat verifies selected text against a bounded snapshot of the same file version, so a selection from a later page is no longer reported as unverifiable.
- An Operation Session keeps only the record and controls of its manual command; after the source Permission narrows, writing files, exporting, or starting a new Run is still refused.
- Packaged guides no longer mention internal stage numbers.
- The Project Git panel explains that the Session file boundary is narrower than the repository root and stops reading status and changes.
- The delivery panel shows each check window and its execution log reference (bytes and SHA-256); older records display unknown.
- After a session switch, a closed panel, or a Host restart, late command-workbench and delivery reads no longer write into the current view.
- A Run that fails while settling its resources now records `run_resources_settle_failed` or `run_resources_finish_failed`, keeps the original failure and the failed resource names, and no longer reports only a generic runtime error.

## [0.1.2] - 2026-11-05

### 简体中文

**改进**

- 审批方式改为四档：`always`（每次都要审批）、`ask`（逐次审批）、`auto`（自动判定）、`never`（完全不审批）。设置里的审批方式选择器、会话配置行和外控授权草稿同步更新；选择 `never` 前必须先确认。
- 旧配置与会话记录里的 `none`、以及旧语义的 `never` 按 `ask` 读取，历史数据不会自动变成“跳过审批”。
- 用户配置可用 `[reviewer]` 表启用可选的自动审批复审：
  - 它默认关闭，只在 `auto` 且确定性策略无法识别命令形状时调用一次模型做只读判断，并跟随当前 Run 的会话模型与凭据。
  - 项目配置只能收紧预算，不能自行启用。复审只能回答 allow / deny / ask-human，超时、超预算与不合规回复一律转人工审批。
  - 规则拒绝、硬拒绝、强制人审、私有网络与外部访问永远不交给模型，结论以 `policyReview` 事件记入会话（可跳过、不进入模型上下文）。未配置时 `auto` 行为不变。
- 「设置 → 工具」会标明自定义 TOML 工具来源，并展示工具声明诊断；没有活动会话时，列表也会区分已发现的元数据与当前 Mode、Permission 下实际可用的工具。

**修复**

- Session 切换 Mode 时，旧工具清单会保持生效，直到新设置写入成功，避免界面和 Host 暂时显示不同的可用工具。

### English

**Improved**

- Approval modes are now `always`, `ask`, `auto`, and `never` (skip the policy layer). The settings picker, session status line, and Agent Control grant draft follow the new set, and choosing `never` requires a confirmation.
- Legacy `none` values and the old `never` meaning are read as `ask`, so existing data never silently becomes “skip approvals”.
- A `[reviewer]` table in the user configuration can enable an optional automatic approval reviewer. It is off by default and only runs under `auto`, when the deterministic policy cannot recognise the command shape; it never picks its own model or endpoint and follows the session model and credential of the current run, while a project configuration can only tighten its budgets and never enable it; it may answer only allow / deny / ask-human, and timeouts, exhausted budgets and unusable replies always fall back to asking a human. Deny rules, hard denials, forced manual approval, private networks and external access are never handed to the model. Decisions are recorded as `policyReview` session events (skippable, never part of the model context). Without the table, `auto` behaves exactly as before.
- Settings → Tools identifies custom TOML tools and shows declaration diagnostics. With no active Session, it distinguishes discovered metadata from tools actually available under the current Mode and Permission.

**Fixed**

- During a Session Mode change, the previous tool set remains active until the new settings are persisted, keeping the UI and Host on the same available tool set.

## [0.1.1] - 2026-11-01

### 简体中文

- 桌面输入区把模型、工具模式、权限、审批固定在同一顺序。截图授权收为右侧次级图标按钮，状态保留在按钮与授权确认中。
- 权限弹窗只保留当前会话的权限档与必要确认，网络访问、隔离细节与项目信任集中到「设置 → 权限与安全」。工具目录改为一行一个工具并折叠详情，模型服务列表只显示模型数量与首个模型，外控面板的会话配置折叠进详情。
- 消息区的工具调用只显示一次工具名，不再逐行重复「完成」。
- 工具模式菜单直接列出 minimal / full 的一句话区别并可点选，自定义模式移到「其他模式」；会话搜索结果先显示会话名，再用浅色标注命中位置；折叠区恢复 ▸ / ▾ 标记。
- 失败行先用一句话说明发生了什么和下一步，原始错误码与英文正文收进「原始信息」。
- 外控授权的到期时间必须晚于当前时间；已过期或当前到期的值不能提交。
- 审批摘要与脚本绑定说明分别生成中文和英文内容，切换界面语言时保持一致。
- 会话写入锁仍由其他 Host 持有时，桌面以只读方式打开并保留占用说明。
- 只读观察区分普通 Host 写入与可用的外控 Agent runtime，仅在 runtime 可用时显示外控面板与指导输入。断连提示会保留到 Host 的只读观察或会话恢复成功。
- 普通会话与外控会话的问题卡片草稿按 Session 保存并在切换后恢复；提交期间继续输入的新文本不会被旧请求清空。
- 外控审批目标、观察状态与异步响应绑定所属 Session；切换会话后，旧会话的迟到结果不会更新当前会话界面。
- 权限结果仅在实际提高权限时标记为升级，避免普通策略判断被误报为权限升级。

- `run.wait` 必须明确指定不授予权限的 `origin`：可信本地 UI 可读取本 Session 所有回执，认证的 Agent Control 桥接受限于 human 与当前 Grant scope，其他 Host 只读自身 controller scope。跨 scope 的 `requestKey` 多重匹配返回 `run_request_key_ambiguous`（应使用 `runId`）。
- POSIX MCP Server 使用独立进程组，撤销、取消或 Host 关闭时有界地发送终止信号并清理仍存活的所属子进程（失败保留为可重试错误）。主动通过 `setpgid` 移入其他进程组或通过 `setsid` 创建新会话的后代不在原进程组边界内。
- 文件工具 `delete` 只使用操作系统回收站（Linux 通过 GIO 调用），系统后端报错后会复核原目标对象身份及顶层元数据。仍匹配时返回后端错误，无法确认时返回 `delete_outcome_unknown`（不核对文件正文或递归目录内容），历史 `.ligule-trash` 不迁移或清理，Shell 删除继续使用自己的 Policy 与审批链。
- 用户层 `[telemetry]` 可显式开启有界本地 JSONL 事件日志和可选的本机 OTLP Trace；默认关闭，导出不含对话正文或工具内容。
- `[loop].maxParallelTools` 限制范围为 1–32，默认 4，防止一次模型响应启动不受限的工具并发。
- `managed_process` 对非 2xx 响应和请求失败使用有界退避；HTTP 2xx 立即就绪，用户取消或所属进程退出会停止探测。
- `fetch` 的同源重定向只能连接首次策略检查覆盖的 IP；特殊用途地址按 IANA 转发与全球可达属性执行审批或拒绝，截断提示按保留字节数计算。
- `managed_process` 分别报告 `terminationPending` 与 `cleanupPending`，区分进程活性未知和进程结束后的平台资源清理失败；两者可同时为 true，关闭或显式停止会重试可重试的资源清理，未确认状态的条目不会被淘汰。
- 本地 Telemetry 遇到未知 Manifest 文件时会保留原文件、停用当前写入器并报告稳定错误码。Host 日志不记录路径或正文。
- 交付文件卡片可查看状态、核验文件摘要、预览安全文本或静态图片，并复制相对路径或由可信原生界面在文件夹中定位。
- 共享 Host 支持持久委派回执与请求去重，外控重启后可按 `runId` 查询确定的终态结果。工作区清理支持分批核查 Session 引用，并用所有者租约保护受管浏览器目录。

- 托管无头浏览器支持按会话隔离和持久截图。顶栏可查看状态、停止及恢复，外控只读会话显示接管与关闭提示。

- `full` 模式新增 `web_search`，复用已配置的官方 DeepSeek 服务。它仅在配置和凭据可用时注册，仍受网络 Permission 与 Policy 控制。

- 历史工具图片可按需预览（包含外控及已关闭会话），显示资源随会话切换释放。`full` 新增受限文档读取与 PDF 页面图像，沿用同一图片预览通路。

- Windows 截图使用独立授权，已有会话可确认或撤销，外控 Grant 可单独声明屏幕观察。捕获仅读取现有画面，不切换焦点。

- `full` 模式新增 `read_image` 与持久图像引用，Markdown 导出包含相对图片附件；模型设置可选择图像输入能力并在应用重启后保留。

- `full` 模式新增 `todo_write`，每轮任务清单随会话保存历史，内部子代理使用独立清单。
- 运行结果提供已知的任务预算、部分输出和文件交付元数据；`full` 的 `present` 记录工作区文件类型、大小与摘要。仍被 Session 引用的图片超过 30 天也保持可用。

### English

- The desktop composer keeps model, tool mode, permissions, and approvals in one fixed order; screen capture becomes a secondary icon button on the right, with its state kept in the button and the consent dialog.
- The permission popover now only holds the active session's profile and its confirmations; network access, isolation details, and project trust move to Settings → Permissions and security. The tool catalog lists one tool per row with folded details, model services show a model count and the first model, and Agent Control folds the session configuration into details.
- Tool calls in the message stream name the tool once instead of repeating a "Done" badge on every row.
- The tool-mode menu explains and selects `minimal` or `full`, moves custom modes under “Other modes”, shows session names before matching search text, and restores the `▸` / `▾` fold markers.
- Failure rows lead with a short explanation and next step; the raw error code and English details are folded under “Raw information”.
- Agent Control grant expirations must be in the future; expired and current-time values cannot be submitted.
- Approval summaries and script-binding details keep separate Chinese and English text across interface-language changes.
- If another Host still holds a session writer lock, Desktop opens the conversation read-only and keeps the lock explanation visible.
- Read-only observation distinguishes an ordinary Host writer from an available Agent Control runtime, showing control panels and guidance input only when that runtime responds. Disconnect notices remain until a read-only Host observation or session reopen succeeds.
- Question-card drafts in normal and externally controlled Sessions are saved per Session and restored after switching; text typed while a submission is in flight is not cleared by the earlier request.
- Agent Control approval targets, observation state, and asynchronous responses stay bound to their owning Session, so late results from an old Session do not update the current view.
- Permission results are marked as escalations only when they actually raise privileges, avoiding false escalation labels for ordinary policy decisions.

- `run.wait` requires an explicit `origin`, but that field does not grant access. A trusted local UI can read all Receipts in its Session; an authenticated Agent Control bridge is limited to human and its active Grant scopes; other Hosts can read only their controller scope. The Host authorizes access from the persisted Run owner and caller context. An ambiguous `requestKey` across visible scopes returns `run_request_key_ambiguous`; use `runId` to select one.
- POSIX MCP servers use dedicated process groups. Revoke, cancellation, and Host shutdown send bounded termination signals and clean up surviving owned descendants; failures remain retryable. Descendants that move to another group with `setpgid` or start a new session with `setsid` are outside the original process-group boundary.
- The `delete` file tool uses only the operating system recycle bin. After a backend error, Ligule rechecks the original target's identity and top-level metadata: a match returns the backend error. It does not compare file contents or recursively inspect directories; if the target cannot be confirmed, it returns `delete_outcome_unknown`. Linux delegates to GIO's system trash operation. Legacy `.ligule-trash` folders are neither migrated nor cleaned; Shell deletion keeps its own Policy and approval path.
- User-layer `[telemetry]` can explicitly enable bounded local JSONL events and optional loopback OTLP traces; it is disabled by default and exports no conversation or tool content.
- `[loop].maxParallelTools` is capped at 1–32 (default 4) to prevent one model response from starting unbounded tool concurrency.
- `managed_process` uses bounded backoff for non-2xx responses and request failures; HTTP 2xx is immediate, and cancellation or owned-process exit stops probing.
- Same-origin `fetch` redirects can connect only to IPs covered by the initial Policy check; IANA forwardability and global reachability determine whether special-purpose addresses require approval or are denied, and truncation reports retained response bytes.
- `managed_process` reports `terminationPending` and `cleanupPending` separately for unknown process liveness and failed platform-resource cleanup after exit; both can be true. Close and explicit stop retry cleanup when retryable; entries with either unresolved state are not evicted.
- Local Telemetry preserves unknown Manifest files, disables the current writer, and reports a stable error code; Host logs omit paths and content.
- File-delivery cards verify current file digests, show status, preview bounded text or static images, copy relative paths, and reveal files through the trusted native bridge.
- The shared Host supports durable delegation receipts and deduplication; external controllers can query stored terminal results by `runId` after restart. Workspace cleanup now pages Session references and protects managed browser directories with owner leases.

- Managed headless browsing provides Session isolation and durable screenshots. The top bar shows status, Stop and Resume controls, with takeover and close guidance for read-only external sessions.

- The `full` mode adds `web_search`, reusing a configured official DeepSeek service. It is registered only when configuration and credentials are available and remains subject to network Permission and Policy.

- Recorded tool images support on-demand previews, including externally controlled and closed Sessions, with display resources released on Session changes. Bounded document reading and PDF page images use the same preview path in `full` mode.

- Windows screen capture has separate Session consent and revocation plus an explicit Agent Control grant capability; captures read the existing screen without changing focus.

- The `full` mode includes `read_image`, persistent image references and relative Markdown image assets; model settings preserve image capability selections across application restarts.

- The `full` mode includes `todo_write` with persistent task-list history and separate lists for internal subagents.
- Run results retain known task budgets, partial output, and file-delivery metadata. The `full` mode adds `present` with file type, size, and digest; images still referenced by Sessions remain available beyond 30 days.

## [0.1.0] - 2026-10-24

### 简体中文

**新增**

- 长对话中模型获得 `compact` 工具，可查看上下文压力与压缩块、读回原文和溢出文件，并撰写摘要完成压缩。软阈值时注入临时提醒，硬阈值由自动压缩兜底。
- 设置工具页新增 MCP Server 配置表单，可增删改使用者默认层的服务器（环境变量仅接受 `${NAME}` 引用）。配置变更后需在信任面板重新确认。
- 设置工具页的扩展条目新增停用/启用开关，登记在下次启动 Host 时生效。
- 在用户数据根 `tools/` 目录放置 TOML 文件即可声明命令工具，占位符整位替换模型参数且不进入 shell 语法。执行沿用 Shell 的权限与审批链路，工具需在模式中列出才会提供给模型。

**改进**

- 压缩结果保存为逐块校验的块序列，多次压缩各自成块、互不覆盖。分支会携带已压缩块，摘要不再丢失。
- 压缩压力阈值预留输出预算（上限为窗口的四分之一），长输出请求更早压缩。每次压缩的原因（手动、自动、超限恢复、模型主动）写入会话记录。
- 会话列表使用可重建的目录索引缓存，未变化的记录不再每次完整解析。长会话目录下列表与恢复浏览明显变快。
- 扩展安装目录支持一目录一包（含 `index.js` 入口）。已安装扩展可停用并登记在数据根并于下次启动生效，配置层显式声明的路径不受影响。

**兼容性**

- 工作区信任记录改存数据根的 `trust.json`：旧版 `tui-trust.json` 仍自动读取并在下次写入时合并进新文件，旧文件保留不删除。

**修复**

- 模型请求的凭据绑定用户或命令行声明的服务地址与接口，项目覆盖地址或密钥引用时拒绝发送；对话、压缩和内部子代理沿用同一轮次的绑定快照。
- 自定义搜索后端仅由用户配置或命令行选择，项目配置不能借只读搜索启动指定程序；受管理回收目录拒绝越界路径与指向文件边界外的链接。
- MCP 工具保留服务器配置身份，身份限定的参数规则和审批记忆按实际登记路径生效。
- 并发创建同名文件时仅一个请求成功，其他请求保留已有内容并返回冲突；搜索流式输出完整保留中文与多字节字符。
- 会话恢复与模型请求校验按记录顺序配对工具调用和结果，复用调用 ID 的新轮次仍会识别未完成调用并记录未知结果。
- Markdown 代码块的复制按钮及成功、失败反馈跟随桌面界面语言显示；复制的代码内容保持原文。

### English

**Added**

- In long conversations the model gains the `compact` tool: it can inspect context pressure and compaction blocks, read back the summarized originals and overflow files, and compact a chosen range with a summary it writes itself. A one-time reminder appears at the soft threshold; the hard threshold still compacts automatically.
- The settings tools page gains an MCP server configuration form: add, edit, and remove servers in the user defaults layer (environment entries only accept `${NAME}` references); a changed configuration needs trust again in the trust panel.
- Extension entries on the settings tools page gain disable/enable toggles; the registry takes effect the next time the Host starts.
- Declaring a command tool takes a TOML file in the data root's `tools/` directory: placeholders replace whole argument entries so model input never enters shell syntax, and execution follows the Shell permission and approval chain; a tool reaches the model only when a mode lists it.

**Improved**

- Compaction is stored as individually validated blocks, so successive passes form separate blocks instead of overwriting one summary, and branches carry their blocks instead of losing the summaries.
- The compaction threshold reserves the output budget (capped at a quarter of the window), so long-output requests compact earlier; every compaction records its reason (manual, automatic, overflow recovery, or model-initiated) in the session record.
- Session listing uses a rebuildable directory index, so unchanged records are no longer fully re-parsed on every list, making listing and resume browsing faster for long session directories.
- The extension install directory supports one-directory packages with an `index.js` entry; installed extensions can be disabled through a registry in the data root that takes effect on the next start, while paths declared by configuration layers stay unaffected.

**Compatibility**

- The workspace trust record now lives in `trust.json` under the data root. The earlier `tui-trust.json` is still read and merged into the new file on the next write; the old file is kept untouched.

**Fixed**

- Model requests bind credentials to the service URL and API declared by the user or command-line flags. Project overrides of the URL or key reference cannot send existing credentials; conversation, compaction, and internal subagents share the turn's binding snapshot.
- Custom search backends can only be selected through user configuration or command-line flags; project configuration cannot launch its own program through read-only search. Managed trash rejects paths and links outside the workspace boundary.
- Registered MCP tools retain their server configuration identity so identity-bound argument rules and approval memory apply correctly.
- Concurrent file creation has one winner and reports conflicts without overwriting content. Streaming search output preserves Chinese and other multibyte characters.
- Recovery and model-request validation pair tool calls with results in record order. A later turn reusing a call ID still detects its pending call and records an unknown outcome.
- The Markdown code block copy button and its success or failure feedback follow the Desktop interface language; copied code remains unchanged.

## [0.0.7] - 2026-10-22

### 简体中文

**新增**

- 默认 `minimal` 模式增加 `managed_process`，可在同一 Session 中启动受 Guardian 管理的本地开发服务器、查看就绪状态、端口与有界日志，并显式停止进程。启动命令沿用 `exec` 的 Permission、Policy、工作区信任与脚本审批。
- 增加外控会话输入栏，可查看当前会话的模型、工具模式、Policy、Permission 与 Grant 上限，并向同一 Host Session 发送消息。会话菜单可查看内部子代理记录。
- 增加 MCP 信任设置面板，可查看本机 Server 启动详情并按会话/项目/用户范围信任或撤销。信任仅允许启动进程，工具调用仍逐次经过 Policy。

**改进**

- 审批卡对大型参数先显示字节数、摘要和短预览，可信界面可在待决期间按需展开详情。审批记忆支持本次、会话、项目和用户范围；文件许可默认限定在当前文件。
- Policy 使用 `ask`、`auto`、`none` 三档，旧版 `never` 保持拒绝语义。硬拒绝、审批不可用与取消保持各自结果，不显示为用户拒绝。
- 设置重组为八个独立入口，常规页整合外观设置；工具模式和 Grant 选择只用于查看，不会改变运行中的会话。权限、MCP Server 和 Grant 的低频细节按需展开，保留原有创建、信任、审批和撤销操作。
- MCP 信任面板读取 Server 工具清单设有有界超时；无响应的 Server 不会无限期占用临时连接。

**安全**

- 撤销工作区信任会停止基于该信任启动的受管进程；其他 Host 定期检查共享信任状态。
- 子代理只能使用父会话当前可见的工具；显式子 Mode 不能恢复父 Mode 隐藏或 Permission 不可用的工具。

### English

**Added**

- Added `managed_process` to the default `minimal` mode. It starts local development servers under Guardian ownership, reports readiness and port, provides bounded logs, and supports explicit stop within the same Session. Start commands keep `exec` Permission, Policy, workspace trust, and script approval checks.
- Added an external-session composer that shows the active session's model, tool mode, Policy, Permission, and Grant ceilings, and routes messages to the same Host Session. The conversation menu also exposes internal subagent records.
- Added MCP trust settings to inspect local server launch details and trust or revoke servers at session, project, or user scope. Trust permits process startup only; every tool call still passes through Policy.

**Improved**

- Approval cards show a byte count, digest, and short preview for large parameters; trusted interfaces can retrieve full details while the request is pending. Remembered approvals support one-call, session, project, and user scopes; file approvals default to the selected file.
- Policy now distinguishes `ask`, `auto`, and `none`, while legacy `never` retains its refusal behavior. Hard denials, unavailable approval channels, and cancellation keep distinct outcomes instead of appearing as user refusals.
- Settings now has eight separate sections, with appearance controls in General. Mode and Grant selections only change what is inspected; they do not change a running session. Less-frequent Permission, MCP server, and Grant details expand on demand while existing create, trust, approval, and revoke actions remain available.
- MCP server tool discovery in the trust panel has a bounded timeout, so an unresponsive server cannot hold a temporary connection indefinitely.

**Security**

- Revoking workspace trust stops managed processes started from that trust; other Hosts periodically check the shared trust state.
- Subagents are limited to tools visible to the parent session; an explicit child Mode cannot restore tools hidden by the parent Mode or unavailable under its Permission.

## [0.0.6] - 2026-10-19

### 简体中文

**新增**

- 新会话发送第一条消息前可设置工具模式、审批方式、文件/命令权限与网络模式；完全访问和不受限网络仍需分别确认，并由 Host 记录确认来源。
- 增加会话 Permission 控制面板，可查看平台隔离能力并单独更改文件/命令档位与网络模式；启用 `full-access` 或不受限网络需要确认，Sandbox 能力不足时 Shell 会拒绝执行。
- 模型服务提供可编辑的模型目录表，支持逐模型名称、上下文窗口和最大输出 token 数；获取可用列表后可选择要加入的模型，并保留已有模型的手动参数，设置实际用于选中模型的请求与压缩。

**改进**

- 安装包中的 Node 运行树只包含产品清单和生产依赖；构建与运行资源检查会拒绝源码、测试材料和嵌套部署目录。
- 当文件权限边界与项目目录不同时，会话归属、项目设置与重启恢复仍使用实际项目目录。
- 状态栏显示 Host 确认的运行阶段与无进展时长；长标题保留状态和操作按钮的显示空间。
- 共享 Core 区分正常完成、空回复、输出耗尽及断流，安全拒绝非法工具批次，并支持显式输出预算和双 API 非流式 JSON 响应。
- 模型配置在写入前验证共享默认层、项目有效配置和会话显式选择，拒绝时保持文件原文；构建与运行树校验拒绝过时的 Core 内容和越界链接。
- 危险操作分类和自动审批统一使用解析后的 Bash 命令名；引号与字面片段拼接不能绕过硬拒绝或解释器审批。
- Bash 危险命令检查会解码未加引号的转义和可识别的 ANSI-C 字符串；不完整或不支持的转义仍需逐次审批。
- Node/Python 脚本审批卡显示规范路径、SHA-256、解释器、工作区和 Permission；审批等待期间这些内容发生变化会拒绝执行，无法安全绑定的脚本形式也会拒绝运行。

**修复**

- 修复没有选中会话时重连后断连横幅残留；Linux deb 增加 GBM 和 ALSA 运行依赖声明。
- 授权详情显示可信界面来源；旧授权未记录来源时明确标记，不追认为可信界面创建。
- Permission 变更会保留当前会话的 Policy 覆盖和拒绝状态，并在重新打开会话时恢复；旧格式会话仍可读取，但拒绝写入其不支持的设置事件。

### English

**Added**

- New conversations can select a tool mode, approval mode, file/command permission profile, and network mode before the first message. Full access and unrestricted networking still require separate confirmations, which the Host records with their source.
- Added a per-session Permission panel to inspect platform isolation capabilities and change file/command profiles separately from network mode. Enabling `full-access` or unrestricted networking requires confirmation; Shell is denied when sandbox capabilities are insufficient.
- Added editable model catalogs with per-model display names, context windows, and maximum output tokens. Fetching shows the available models for selection and preserves existing manual settings; the selected model's limits control actual requests and compaction.

**Improved**

- Restricted the packaged Node runtime tree to its product manifest and production dependencies; build and runtime-resource checks reject source files, test material, and nested deployment directories.
- Session ownership, project settings, and restart recovery use the actual project directory when it differs from the filesystem permission boundary.
- Status shows Host-confirmed run phases and time without progress; long titles retain space for status and action buttons.
- Shared Core distinguishes normal completion, empty replies, exhausted output, and interrupted bodies, safely rejects invalid tool batches, and supports explicit output budgets and non-streaming JSON responses for both APIs.
- Model configuration validates shared defaults, effective project settings, and explicit session selections before writing; rejected edits preserve the file. Build and runtime-tree checks reject stale Core content and links escaping the runtime.
- Dangerous-operation checks and automatic approval use the same parsed Bash executable name, so quoting or literal concatenation cannot bypass hard denials or interpreter approval.
- Bash dangerous-command checks decode unquoted escapes and recognized ANSI-C strings; incomplete or unsupported escapes remain approval-gated.
- Node/Python script approval cards show the canonical path, SHA-256, interpreter, workspace, and Permission. Changes while approval is pending refuse execution, and script forms that cannot be safely bound are refused.

**Fixed**

- Fixed the disconnected banner remaining after reconnecting without a selected session; the Linux deb now declares GBM and ALSA runtime dependencies.
- Grant details identify grants created through the trusted UI and label legacy grants whose origin was never recorded.
- Permission changes preserve the current session's Policy override and denial state across reopen. Legacy session records remain readable but refuse unsupported setting events.

## [0.0.5] - 2026-10-15

### 简体中文

- 改善桌面侧栏搜索焦点、工作区分组和停止本轮操作的可见性；支持折叠其他会话。
- 添加 DeepSeek、OpenAI 与 Anthropic 服务预设，以及 OpenAI 兼容服务的模型发现和多选；凭据使用系统凭据库或环境变量引用。
- 增加需明确确认的「完全不需审批」档位；工作区边界、拒绝规则和安全守卫仍然生效。
- 外观设置增加独立的界面、用户消息和模型回复 px 字号，以及可调会话行距；审批设置内容支持键盘和滚轮滚动。

### English

- Improved desktop search focus, workspace grouping, and stop-turn visibility; the Other conversations group can be collapsed.
- Added DeepSeek, OpenAI, and Anthropic service presets plus model discovery and multi-select for OpenAI-compatible endpoints; credentials use the OS credential store or environment-variable references.
- Added a no-approval tier that requires explicit confirmation; workspace boundaries, deny rules, and safety guards remain active.
- Added independent px controls for interface, user-message, and assistant-message fonts, adjustable transcript line spacing, and keyboard/scroll-wheel access to approval settings.

## [0.0.4] - 2026-10-14

### 简体中文

#### 桌面架构

- Desktop 从 Tauri 迁移到 Electron，通过 React 前端、Electron Main/Preload 和独立 Node Host 连接共享 Agent 内核；会话状态与工具权限仍由 Host 管理。
- 安装包内置对应平台的 Node 运行时与 Host 依赖，安装后不需要用户另外安装 Node.js、npm 或 pnpm。

#### 工作区、审批与可靠性

- 新增工作区选择与默认工作区设置，支持在不同项目间切换，同时维持工作区和会话的归属关系。
- 提供桌面端审批设置与交互反馈；文件和命令操作继续遵循共享 Host 的权限规则。
- 改进跨会话导出及保存操作，处理文件对话框取消、目标覆盖与过期会话响应等情况，降低作用到错误文件或会话的风险。
- 加强 Electron Main/Preload 与 Host 间的输入校验及退出清理；Renderer 不直接获得任意 Node、文件系统或命令执行能力。

#### 发行平台

- 提供 **Windows x64 NSIS 安装程序**、**Linux x64 AppImage 和 deb**。

### English

#### Desktop architecture

- Migrated Desktop from Tauri to Electron, connecting the React UI, Electron Main/Preload, and an isolated Node Host to the shared Agent kernel. Session state and tool permissions remain owned by the Host.
- Bundled the platform-matched Node runtime and Host dependencies, so users do not need to install Node.js, npm, or pnpm separately to run the installed app.

#### Workspaces, approvals, and reliability

- Added workspace selection and default-workspace settings for switching projects while preserving correct workspace/session ownership.
- Added Desktop approval settings and interaction feedback. Filesystem and command operations continue to follow shared Host policy.
- Improved export and save operations across session changes, handling cancelled file dialogs, overwrite decisions, and stale session responses to reduce the risk of acting on the wrong session or file.
- Strengthened input validation and shutdown cleanup between Electron Main/Preload and Host; the renderer has no unrestricted Node, filesystem, or command execution access.

#### Release platforms

- Ships a **Windows x64 NSIS installer** and **Linux x64 AppImage and deb** packages.
