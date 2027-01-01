# References

## ACP v1

- Repo: https://github.com/agentclientprotocol/agent-client-protocol
- Schema (latest release): https://github.com/agentclientprotocol/agent-client-protocol/releases/latest/download/schema.json
- Protocol docs: https://agentclientprotocol.com/protocol
- TypeScript SDK: `@agentclientprotocol/sdk` 2.15.0 (schema v1.38.0, v2 draft 2.0.0-beta.7), imported from `@agentclientprotocol/sdk/unstable` everywhere
    - The default entrypoint carries stable v1 only (since 2.0.0); `/unstable` is the full v1 surface and still speaks protocol version 1
    - Unstable v1 surface the adapter uses: `session/fork`, `cursor_update`, `PromptResponse.usage`, `configOptions` on the `session/new`, `session/load` and `session/resume` responses
    - The SDK refuses every request that precedes a successful `initialize` with `invalid_request`, `_runtime/launch_env` included (`dist/v1/bindings.js` `agentInitializationGate`)
    - The SDK client reports a `resource_not_found` answer to `session/close` and `session/delete` as success (`dist/core/jsonrpc.js` `treatSessionNotFoundAsSuccess`, applied to the outgoing request); the adapter answers `{}` to `session/delete` on an unknown session itself
    - Migration guide: `node_modules/@agentclientprotocol/sdk/MIGRATION_STABLE_UNSTABLE.md`
    - Generated types: `node_modules/@agentclientprotocol/sdk/dist/v1/unstable/schema/types.gen.d.ts`
    - Authoritative method list: `dist/v1/methods.d.ts` `methods`, which `dist/v1/acp.d.ts` and `dist/v1/unstable/acp.d.ts` re-export
    - The connection reads one incoming message per event-loop task, so a message takes effect before the next is dispatched (`dist/core/jsonrpc.js` `nextTask`)
    - `session/fork` (unstable): the whole session by default, or cut at a `cursorId` from a `cursor_update` (unstable, `clientCapabilities.session.cursors`) or from the `_meta.runtime.promptCursorId` extension field of a `session/prompt` response (docs/todos.md, the Fork entry under Delivered)
        - `_meta.runtime.forkInstructions` on the request, advertised as `agentCapabilities._meta.runtime.forkInstructions`, is stored as a hidden Pi `custom_message` entry ending the fork (same entry)
        - `_meta.runtime.forkTrim` on the request, advertised as `agentCapabilities._meta.runtime.forkTrim`, writes the fork with tool output, reasoning and images removed (same entry)
        - `_meta.runtime.forkThroughCursorId` on the request, advertised as `agentCapabilities._meta.runtime.forkThroughCursor`, keeps a head fork through the turn of the prompt that cursor lies before (same entry)
    - Every `_meta.runtime` extension field is also sent, advertised and read under `_meta.acpStack`, `runtime` first
    - `_runtime/launch_env` (also `_acpStack/launch_env`): an extension request, registered with the SDK's custom-method `onRequest` and advertised as `agentCapabilities._meta.runtime.launchEnv` (docs/todos.md, the Launch env entry under Delivered)
    - `session_info_update` with only `_meta.runtime.agentTurn: { state }` (`running`, then `ended`) brackets each turn Pi starts with no prompt, advertised as `agentCapabilities._meta.runtime.agentTurns`; it carries no `title` or `updatedAt`, since a null one clears it (docs/todos.md, the Subagents entry under Planned)
    - `session_info_update` with only `_meta.runtime.answeredBy`, a `roam/<id>` model value, names the Roam model that answers for the session's own, once a turn after its first answer
    - `usage_update`: the cost spent since the previous update rides the `_meta.runtime.turnCost` extension field as an amount and currency (docs/todos.md, the Usage entry under Delivered)
    - `SessionConfigOptionCategory` includes `thought_level` (docs/todos.md, the Config options entry under Delivered)
    - `notice` session update (stable since schema v1.25.0): sent only to a client that advertises `clientCapabilities.session.notices` (docs/todos.md, the Other extension UI requests entry)
    - Session notices RFD: https://agentclientprotocol.com/rfds/session-notices
    - `plan` session update (stable v1): each `update_plan` call's whole plan, every entry with `priority` `medium`, since the tool asks for none; v2 has no `plan`, so it goes out as `plan_update` with `type: "items"` and plan id `plan` (docs/todos.md, the Plan tool entry under Planned)
    - Subagents (stable v1, gated on `clientCapabilities.subagents`; baseline in v2): `subagent_update`, `session_message`, `session` tool call content, and in v2 a `StateUpdate` with `background` (docs/todos.md, the Subagents entry under Planned)
        - Protocol docs: https://agentclientprotocol.com/protocol/v1/subagents and https://agentclientprotocol.com/protocol/v2/subagents
        - The v2 module doc (`dist/v2/acp.d.ts`) carries the replay, `background` and restricted-method rules for subagent sessions
    - `ToolCall.name` (stable since 1.5.0): Pi's tool name, on the `tool_call` only
    - `ndJsonStream` caps one incoming message at `maxMessageBytes` (since 1.5.1, default 32 MiB); the adapter passes no override, and a larger message errors the stream, which ends the connection
    - ACP v2 (Preview) from `@agentclientprotocol/sdk/experimental/v2/unstable`: the v2 agent app, its method names and guards, and `agentProtocolRouter`
        - `PI_ACP_PROTOCOL=v1` (the default) connects the v1 agent directly; `v2` and `auto` connect through the router, `auto` with both agents
        - The router's connection exposes `closed` only, so the close reason is read from the selected agent's own connection
        - A v2 request's abort signal goes inert once its response is written; a turn answered at insertion is stopped by `session/cancel`
        - Status and remaining phases: docs/todos.md, the ACP v2 entry under Planned

## Terminal entries (shell tool rendering)

Shell tools (`bash`, `powershell`) render as terminal entries via the Zed `_meta` convention claude-agent-acp uses, not the `terminal/*` client methods (those have the client own execution; Pi already runs the command in-session). Emitted unconditionally: a client that ignores `_meta` gets no shell output, so the web UI must implement the keys below. Mappers in `src/turn/mappers.ts`, constants in `src/constants.ts`.

- `tool_call`: titled by the verbatim command; carries `content: [{ type: 'terminal', terminalId: <toolCallId> }]` and `_meta.terminal_info { terminal_id, cwd }` (the session cwd, where Pi runs every command). Terminal id == tool call id.
- A call whose partial result names an output log (`details.logPath`, from the background bash extension) streams from that log.
    - While running: the adapter tails the file and sends its new bytes as `_meta.terminal_output_delta { terminal_id, data }` (append), ANSI intact, in UTF-8-safe chunks of at most 1 MiB. Pi's snapshots for the call are ignored.
    - At the end: the rest of the log as deltas, then `_meta.terminal_exit` with no `terminal_output`.
    - A log that cannot be read ends the call as a call without a log does.
- A backgrounded call (the extension moved its process to the background) ends `completed` with `_meta.runtime.backgrounded: true` and no `terminal_exit`.
    - Its terminal stays open: deltas from the log keep arriving outside any turn.
    - The process's exit entry (a Pi `custom` entry, `customType` `pi-acp.bash-exit`) sends the rest of the log, then a `tool_call_update` carrying only `_meta.terminal_exit`.
    - A process that exits before its call's end update gets that `terminal_exit` right after the end update.
    - `exit_code` is null for a killed process, and for every running one when Pi dies.
- A subagent's shell calls carry the same keys on the subagent's own session id.
- A call without a log, while running, per `tool_execution_update`: `_meta.terminal_output_delta { terminal_id, data }` (append), the new tail of Pi's cumulative snapshot, ANSI intact. Once the snapshot stops extending the previous one (Pi's accumulator drops scrolled-off lines), `_meta.terminal_output` is sent instead (replace).
- A call without a log, at the end: `_meta.terminal_output` (full snapshot, replace) and `_meta.terminal_exit { terminal_id, exit_code, signal }` (`signal` always null).
- Exit code: Pi's appended `Command exited with code N` line is parsed into `exit_code` and removed from `data`; the `(no output)` placeholder becomes empty `data`; a failure without the line (denied, aborted, timed out) reports exit 1.
- Shell progress/end updates carry no `content` blocks (`rawInput`/`rawOutput` still carried). A client that skips deltas of a call without a log still converges on the closing `terminal_output` replace.
- `session/load` replays a log-backed call from its log, before its end update.
    - The first chunk goes out as `terminal_output`, the rest as deltas.
    - `PI_ACP_TERMINAL_REPLAY=tail` (the default) replays the end of the log the way Pi's `truncateTail` cuts a shell result.
        - Caps: `PI_ACP_TERMINAL_REPLAY_LINES` lines (default 2000, Pi's `DEFAULT_MAX_LINES`) and `PI_ACP_TERMINAL_REPLAY_BYTES` bytes (default 51200, Pi's `DEFAULT_MAX_BYTES`); the smaller one applies.
        - Whole last lines are kept while they fit; a last line alone over the byte cap keeps its tail, from a UTF-8 character boundary.
        - The log is scanned backwards in blocks, never read whole.
    - `PI_ACP_TERMINAL_REPLAY=full` replays the whole log.
    - The mode and caps are read from the launch env at each load, so a launch env request changes them for open sessions.
    - A call whose log is gone replays its result text.
    - A backgrounded call replays its stored exit entry as `terminal_exit`, nothing while its process still runs, and a null `exit_code` otherwise.
    - A running terminal replays what its tailer has sent; live output and exits wait for the replay and follow it.
- ACP v2 (`src/turn/v2Mappers.ts`, `src/server/V2ClientSink.ts`) turns the same keys into terminal updates.
    - `terminal_info`: a `terminal_update { terminalId, command, cwd }` ahead of the tool call, which keeps its `terminal` content.
    - `terminal_output_delta`: `terminal_output_chunk`; `terminal_output`: `terminal_update.output`; both carry base64 of the text's UTF-8 bytes.
    - The backgrounded flag: `terminal_update` with `capabilities.cancel`.
    - `terminal_exit`: `terminal_update` with `exitStatus` and `capabilities: null`, after the tool call update.
    - A session's `state_update`s list its running background terminals in `background`, beside its subagents, from its first background terminal or subagent on; a subagent's terminals ride the subagent's own state.
    - `terminal/cancel` on the session's id or a subagent's stops a running one through the extension's hidden `pi-acp-bash-kill` command.

## Pi Agent

- Repo: https://github.com/earendil-works/pi
- Package: `@earendil-works/pi-coding-agent` (bin `pi`, Node >= 22.19.0)
- Dependency: `>=1.10.0`, a floor at the last verified version; `pnpm-lock.yaml` carries the exact one.
    - Moved from `>=1.8.0` on 2026-12-14 (no adapter change), from `>=1.6.1` on 2026-12-03 (no adapter change), from `>=1.5.0` on 2026-11-27 (no adapter change), from `>=1.3.0` on 2026-11-06 (no adapter change), from `>=1.2.0` on 2026-10-19 (no adapter change), from `>=1.1.0` on 2026-10-14 (no adapter change), from `>=1.0.1` on 2026-10-08 (1.1.0 adds `agent_settled.aborted`, which the turn settlement now reads), from `>=0.99.1` on 2026-10-03, from `>=0.87.1` on 2026-09-30 (0.99.0 is the first release with built-in MCP and the `prompt` disposition, both of which the adapter relies on), and from `^0.84.4` on 2026-09-24.
    - A caret on a 0.x version caps at its minor: the lockfile sat on 0.84.x while Pi shipped 0.85.0 through 0.87.1.
    - The adapter launches the installed package's `./rpc-entry` export by default (`src/pi/launch.ts`).
    - The drift check is the Upstream drift entry in docs/todos.md: typecheck, unit tests, and the live tier.
- `PI_ACP_PI_BIN` launches a different `pi` binary instead.
- RPC mode docs: https://pi.dev/docs/latest/rpc (upstream `packages/coding-agent/docs/rpc.md`)
- Key upstream files, relative to `packages/coding-agent/`
    - RPC mode
        - `src/modes/rpc/rpc-types.ts`: `RpcCommand`, `RpcResponse`, `RpcSessionState`, `RpcExtensionUIRequest`, `RpcExtensionUIResponse`; all exported from the package root
        - `src/modes/rpc/rpc-mode.ts`, `src/modes/rpc/jsonl.ts`: server side and the strict LF-only JSONL framing
        - `docs/rpc.md` shutdown: after stdin EOF Pi waits for pending work before it exits, and one SIGTERM during that shutdown does not interrupt it (since 1.6.0)
        - `rpc-mode.ts` `get_commands`: omits a prompt template's `argument-hint`
        - `docs/rpc-commands.md` `prompt`: the ack's `data.disposition` (`started`, `handled`, `queued`), since 0.99.0
        - `src/modes/rpc/rpc-client.ts`: Pi's typed subprocess client
        - `src/modes/json-event.ts`: `JsonAgentSessionEvent`, the event union streamed on stdout
        - `src/core/agent-session.ts`: `AgentSessionEvent`, the session-level members the RPC docs' event table omits
        - `src/core/output-guard.ts`: stdout is reserved for protocol frames; stray writes go to stderr
    - Sessions
        - `src/core/session-manager.ts`: `SessionHeader` (`id`, `cwd`, `parentSession`), the `<sessions-dir>/<encoded-cwd>/<timestamp>_<id>.jsonl` layout, `SessionManager.list` / `listAll`; `_hasConversation` is the rule that creates the file at the first user message (since 0.99.0)
        - `src/core/session-manager.ts` `CustomMessageEntry` and `sessionEntryToContextMessages`, with `src/core/messages.ts` `convertToLlm`: a `custom_message` entry on the branch reaches the model as a user message whatever its `display`, which the fork instructions rely on
        - `src/core/session-manager.ts` `ContextEditEntry` and `projectContextEntry`: an edit replaces a message's content only; `src/core/agent-session.ts` `messages`, which `get_messages` answers, is that projection
        - `src/core/compaction/compaction.ts` `estimateContextTokens`: the last assistant usage with a nonzero count sizes the context, else estimates of every message; `shouldCompact` compares it with the window less `reserveTokens`, which the fork trim's zeroed usage relies on
        - `src/core/agent-session.ts` `getSessionStats`: token and cost totals sum assistant message usage and `usage` entries (`UsageEntry`, `docs/session-format.md`), where the fork trim moves the usage it zeroes
        - `src/core/messages.ts` `BashExecutionMessage` and `bashExecutionToText`: a `!` shell run reaches the model as user text with its output
    - Model messages (`packages/ai`, the `@earendil-works/pi-ai` dependency of the coding agent), which the fork trim mirrors
        - `src/types.ts`: `TextContent.textSignature`, `ThinkingContent` (`thinkingSignature`, `redacted`), `ToolCall.thoughtSignature`, `ToolResultMessage`
        - `src/api/transform-messages.ts` `transformMessages`: on a model switch drops thinking, a text block's signature and a tool call's `thoughtSignature`, and answers an orphaned call with a synthetic error result
        - `src/api/openai-responses-shared.ts`: a tool call id is `<call id>|<item id>`; a replayed call keeps the item id only for the same model, since OpenAI pairs it with the reasoning item before it
        - `src/api/google-shared.ts`: `textSignature` and `thoughtSignature` are replayed as Gemini thought signatures for the same model only
    - Extensions
        - `src/core/extensions/types.ts`, `docs/extensions.md` (Tool Events): `tool_call` handler contract (`{ block, reason, terminate }`), `ctx.ui.select/confirm/input/editor`
        - `examples/extensions/permission-gate.ts`: permission prompt from a `tool_call` handler
        - `src/core/extensions/loader.ts`: the import mapping that hands a `-e` extension Pi's own copies of `typebox` and `@earendil-works/pi-coding-agent`, which the background bash bundle leaves external
        - `src/core/extensions/types.ts` `ExtensionAPI.getSettings` (the user's `shellPath` and `shellCommandPrefix`, which the background bash extension passes to Pi's bash) and `appendEntry` (emits `entry_appended` at once, idle or mid-turn)
        - `src/core/settings-manager.ts` `getShellPath`: Pi's own getter normalizes the path (`src/utils/paths.ts` `normalizePath`), which `getSettings()` bypasses
        - `docs/extensions.md` (Custom Tools, `pi.sendMessage`, `pi.appendUsage`): what the subagent extension uses
            - `pi.registerTool` with a plain JSON-schema `parameters` and `execute(toolCallId, params, signal, onUpdate, ctx)`
            - A custom message with `triggerTurn`, which starts a run on an idle session and queues behind a running one (`src/core/agent-session.ts` `sendCustomMessage`)
            - With `deliverAs: 'steer'`, which the background bash exit message uses, it is steered into a running run; `clearQueue` drops it with the rest of the queue
            - `pi.appendUsage`, usage a session's own messages do not carry, counted by `get_session_stats`
        - `src/modes/rpc/rpc-mode.ts` `createDialogPromise`: a dialog has no timeout unless one is passed, several can be pending, and one given a `signal` ends on abort with no message to the RPC host
        - `packages/agent/src/agent-loop.ts` `executeToolCallsParallel`: one message's tool calls are all announced, then run concurrently
        - `src/core/session-manager.ts` `CustomMessageEntry`: the `custom_message` entry a fork cuts a self-started turn at
        - `src/core/http-dispatcher.ts`: `configureHttpDispatcher`, the undici global dispatcher Pi installs at startup and again after extensions load (`src/main.ts`), which the origin overrides extension wraps; `src/core/extensions/runner.ts` `emitBeforeProviderHeaders`, the per-call hook that re-wraps it
        - `src/core/source-info.ts`: `builtin:<name>` extension paths (`builtin:mcp`, `builtin:llama.cpp`), whose commands `get_commands` reports with `sourceInfo.source` `builtin`
    - MCP (built in since 0.99.0)
        - `docs/mcp.md`: configuration (`mcp.json`), exposure (`codemode` default, `direct`, `deferred`, `hidden`), OAuth, resources, permissions
        - `src/core/mcp-servers.ts`: `McpServerConfig` (the shape `pi.registerMcpServer` takes), the `^[A-Za-z0-9_-]+$` server-name rule
        - `src/core/resolve-config-value.ts`: `${NAME}` / `$NAME` / leading `!cmd` interpolation of `env` and `headers` values, with `$$` and `$!` as the literal escapes
        - `src/extensions/mcp/`: the built-in extension (`index.ts` connects on `session_start`, `runtime.ts` spawns stdio servers with the full `process.env`, `tools.ts` names tools `mcp__<server>__<tool>`, with every character outside `[A-Za-z0-9_]` replaced by `_` since 0.99.2)
        - `packages/mcp`: Pi's own MCP client (stdio and streamable HTTP; no SSE)
    - CLI
        - `src/cli/args.ts`: flags consumed at spawn: `--mode rpc`, `--session`, `--session-id`, `--session-dir`, `--extension` / `-e`, `--no-extensions`, `--model`, `--thinking`, `--name`
        - `src/main.ts`: `--session-dir` outranks `PI_CODING_AGENT_SESSION_DIR` and the `sessionDir` setting, which keeps a subagent's files in its own directory
        - `src/cli/auth-command.ts`: `pi auth check --provider`, the only non-interactive credential check
    - Prompt templates
        - `src/core/prompt-templates.ts`, `src/utils/frontmatter.ts`: the `argument-hint` parse the adapter mirrors
    - Tools
        - `src/core/tools/edit.ts`: `EditToolDetails` (`diff`, `patch`, `firstChangedLine`) behind the ACP `diff` content block
        - `src/core/tools/bash.ts`: `BashOperations`, `createBashToolDefinition`, `createLocalBashOperations`, all exported from the package root; the background bash extension runs Pi's own bash tool over its own `exec`
        - `src/core/tools/output-accumulator.ts`: the temp file Pi's bash writes once output passes its line or byte limit
- `yaml` 2.9.1: parses a prompt template's frontmatter, as Pi does (Pi pins 2.9.0)
- `typebox` 1.3.27, a dev dependency pinned to the version Pi depends on: the background bash extension imports it as a value, and typecheck and unit tests need it; inside Pi the loader supplies Pi's own copy

## MCP

- The adapter speaks no MCP itself since Pi 0.99.0: it hands the ACP `mcpServers` to Pi's built-in support through `pi.registerMcpServer` (docs/todos.md, the MCP entry under Delivered; the upstream files are listed under Pi Agent above).
- Specification: https://modelcontextprotocol.io/specification
- `@modelcontextprotocol/server` 2.5.0, a dev dependency for the stdio probe server the e2e tier spawns (`src/__tests__/fixtures/mcp-probe-server.mjs`)

## Reference adapters

- codex-acp: https://github.com/agentclientprotocol/codex-acp
- claude-agent-acp: https://github.com/agentclientprotocol/claude-agent-acp
