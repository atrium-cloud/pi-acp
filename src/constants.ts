import { basename, dirname, join } from 'node:path'

import { PROTOCOL_VERSION as ACP_PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable'
import type { AvailableCommand, NoticeSeverity, ToolKind } from '@agentclientprotocol/sdk/unstable'

// Static JSON import (not createRequire): the release artifact is the bundle
// alone, with no package.json beside it, so a runtime `require('../package.json')`
// would die on startup. esbuild inlines this import at build time.
import { name as packageName, version as packageVersion } from '../package.json'

export const AGENT_NAME = packageName
export const AGENT_VERSION = packageVersion
/** `agentInfo.title`: the user-facing name (ACP's `name` is the package id). */
export const AGENT_TITLE = 'Pi Agent'

// The only ACP protocol version this adapter speaks. Pinned as a literal; the
// assertion below fails the build if the SDK's default PROTOCOL_VERSION leaves 1
// (e.g. a v2 upgrade), forcing a human to confirm real v2 support first.
export const PROTOCOL_VERSION = 1
const _acpProtocolVersionPin: 1 = ACP_PROTOCOL_VERSION
void _acpProtocolVersionPin

// ── Pi subprocess ───────────────────────────────────────────────────────────
//
// One Pi RPC subprocess per ACP session (docs/todos.md, process model).

export const ENV_PI_BIN = 'PI_ACP_PI_BIN'
export const PI_RPC_ENTRY_SPECIFIER = '@earendil-works/pi-coding-agent/rpc-entry'
export const PI_RPC_MODE_ARGS: readonly string[] = ['--mode', 'rpc']

// Pi's `cli.js` calls `module.enableCompileCache()` but its RPC entry does not,
// so the bundled launch turns the cache on through the env. The dir is Node's
// own default, so both launch paths share one cache.
export const ENV_NODE_COMPILE_CACHE = 'NODE_COMPILE_CACHE'
export const NODE_COMPILE_CACHE_DIR_NAME = 'node-compile-cache'

// ── RPC transport ─────────────────────────────────────────────────────────────

// Bounds every round-trip including the readiness get_state; Pi's cold start can
// take ~15s before it answers, so readiness gets no shorter timeout of its own.
// PI_ACP_RPC_TIMEOUT_MS overrides it; session setup passes the resolved value
// into each spawned client.
export const DEFAULT_RPC_TIMEOUT_MS = 30_000
export const ENV_RPC_TIMEOUT_MS = 'PI_ACP_RPC_TIMEOUT_MS'

// Teardown: closing stdin starts Pi's orderly shutdown, which waits for pending work.
// A single SIGTERM does not interrupt it, so only the final kill cuts it short.
// Stdin grace is generous because on Windows SIGTERM is effectively a kill.
export const STDIN_END_GRACE_MS = 5_000
export const SIGTERM_GRACE_MS = 1_000

// Bounded wait for `agent_start` after Pi acks a prompt as `started`. The
// subprocess is already warm from session/new, so this only catches a run Pi
// reported and never began. A `handled` prompt runs nothing and waits for nothing.
export const AGENT_START_GRACE_MS = 10_000

// The prompt ack returns only after preflight, which can run an overflow
// compaction (a full summarization LLM call) on a long session. That legitimately
// outlasts the metadata timeout, so the prompt command gets its own generous
// bound: wide enough for compaction, still finite so a wedged preflight fails.
export const PROMPT_ACK_TIMEOUT_MS = 300_000

export const STDERR_TAIL_MAX_BYTES = 16_384

// ── Session config options ────────────────────────────────────────────────────
//
// The `id` doubles as the ACP config category ("model", "thought_level"). A model
// value is always `<provider>/<id>`, so it stays the same whichever providers are
// listed. The id itself can contain slashes, so a value is resolved back to a
// model by matching the whole string, never by splitting it.

export const CONFIG_ID_MODEL = 'model'
export const CONFIG_ID_THOUGHT_LEVEL = 'thought_level'
export const CONFIG_NAME_MODEL = 'Model'
export const CONFIG_NAME_THOUGHT_LEVEL = 'Thinking level'
export const MODEL_VALUE_SEPARATOR = '/'
// A comma-separated list of Pi provider ids whose models are left out of the model list.
export const ENV_HIDE_PROVIDERS = 'PI_ACP_HIDE_PROVIDERS'
// A JSON object of Pi provider id to the model ids its own listing returned; a listed
// provider offers only those models, plus the session's current one.
export const ENV_PROVIDER_MODELS = 'PI_ACP_PROVIDER_MODELS'
const PROVIDER_MODELS_SHAPE ='a JSON object mapping provider ids to non-empty arrays of model ids'
// A JSON object of provider id to the config Pi's `registerProvider` takes, for a
// provider Pi does not ship.
export const ENV_PROVIDERS = 'PI_ACP_PROVIDERS'
const PROVIDERS_SHAPE = 'a JSON object mapping provider ids to provider configs'
export const PROVIDERS_EXTENSION_FILENAME = 'providers.mjs'
export const ROAM_PROVIDER_ID = 'roam'
/** When the turn a Roam request belongs to began, in Unix milliseconds. Roam takes
 * a request without it, or with the unset value, as a turn beginning now. */
export const ROAM_TURN_STARTED_HEADER = 'Roam-Turn-Started-At'
export const ROAM_TURN_STARTED_UNSET = '0'
/** Pi's own id of the session a Roam request belongs to. */
export const ROAM_SESSION_HEADER = 'Roam-Session-Id'
/** The `api` a Roam decision model is declared with, and its path under the provider's base URL. */
export const ROAM_DECISIONS_API = 'roam-decisions'
export const ROAM_DECISIONS_PATH = 'decisions'
/** The providers extension's hidden command, sent before a subagent's prompt with
 * when the turn that gave it the work began, in Unix milliseconds. */
export const TURN_START_COMMAND = 'pi-acp-turn-start'

// ── Prompt content ─────────────────────────────────────────────────────────────
//
// ACP prompt content is a block array; Pi's prompt takes one message string.
// Blocks are joined with this separator, and non-text blocks are inlined as a
// header line so Pi sees the referenced path.
export const PROMPT_BLOCK_SEPARATOR = '\n'

// ── Thinking ──────────────────────────────────────────────────────────────────
//
// What Pi writes into a thinking block in place of reasoning the provider sent
// encrypted. It holds nothing to read, so no thought chunk carries it.
export const PI_REDACTED_THINKING_PLACEHOLDER = '[Reasoning redacted]'

// ── Slash commands ────────────────────────────────────────────────────────────
//
// A command is invoked as prompt text: `/`, the name, then any arguments after a
// literal space.
export const COMMAND_PREFIX = '/'
export const COMMAND_ARG_SEPARATOR = ' '
export const COMMAND_SOURCE_PROMPT = 'prompt'

// Pi disables one built-in extension only through its settings file, never a CLI
// flag, so this comma-separated list of command names drops the advertised commands instead.
export const ENV_HIDE_COMMANDS = 'PI_ACP_HIDE_COMMANDS'

// A prompt template's `argument-hint`, read by Pi's own frontmatter rule.
export const FRONTMATTER_DELIMITER = '---'
export const FRONTMATTER_KEY_ARGUMENT_HINT = 'argument-hint'
export const LINE_FEED = '\n'
export const CARRIAGE_RETURN_LINE_BREAK = /\r\n?/g
// Pi parses with default options; these change only the error text and warning
// output, which would otherwise carry template lines onto stderr.
export const FRONTMATTER_YAML_OPTIONS = { prettyErrors: false, logLevel: 'error' } as const

// Pi's TUI built-ins that have an RPC equivalent. `get_commands` never reports
// them, since only the TUI's own submit handler dispatches them, so the adapter
// advertises and runs them itself. Descriptions are Pi's own, and `/name`'s hint
// is its TUI usage line's. `/compact` has none: a client does not send a command
// with `input` straight from its menu, and `/compact` normally runs bare.
export const BUILTIN_COMMAND_NAME = 'name'
export const BUILTIN_COMMAND_SESSION = 'session'
export const BUILTIN_COMMAND_COMPACT = 'compact'
export const BUILTIN_HINT_NAME = '<name>'
export const BUILTIN_COMMANDS: readonly AvailableCommand[] = [
  { name: BUILTIN_COMMAND_NAME, description: 'Set session display name', input: { hint: BUILTIN_HINT_NAME } },
  { name: BUILTIN_COMMAND_SESSION, description: 'Show session info and stats' },
  { name: BUILTIN_COMMAND_COMPACT, description: 'Manually compact the session context' },
]

// Unbounded: Pi's RPC `prompt` does not wait out a compaction, so freeing the
// session before Pi answers would let the next prompt race it. Pi exiting still
// ends the wait.
export const COMPACT_TIMEOUT_MS: number | null = null

// Built-in output, worded as Pi's TUI words it. Clients render agent text as
// markdown, so session info lines end in a hard break and paragraphs are
// separated by a blank line.
// In a code span so a markdown renderer does not swallow `<name>` as a tag.
export const BUILTIN_TEXT_NAME_USAGE = `Usage: \`/name ${BUILTIN_HINT_NAME}\``
export const builtinTextName = (name: string): string => `Session name: ${name}`
export const builtinTextNameSet = (name: string): string => `Session name set: ${name}`
export const builtinTextNameNormalized = (typed: string, stored: string | undefined): string =>
  `Session name was normalized from ${JSON.stringify(typed)} to ${JSON.stringify(stored)}`
export const builtinTextCompacted = (tokensBefore: string): string => `Compacted from ${tokensBefore} tokens`
export const builtinTextCompactionFailed = (reason: string): string => `Compaction failed: ${reason}`
// Pi's reason when an extension vetoes the compaction; the TUI shows it bare.
export const PI_COMPACTION_CANCELLED = 'Compaction cancelled'
export const BUILTIN_TEXT_LINE_BREAK = '  \n'
export const BUILTIN_TEXT_PARAGRAPH_BREAK = '\n\n'
export const SESSION_INFO_INDENT = '  '
export const SESSION_INFO_IN_MEMORY = 'In-memory'
export const SESSION_INFO_HIT_RATE_DIGITS = 1
export const SESSION_INFO_COST_DIGITS = 3
export const SESSION_INFO_LABELS = {
  title: 'Session Info',
  name: 'Name:',
  file: 'File:',
  id: 'ID:',
  messages: 'Messages',
  total: 'Total:',
  user: 'User:',
  assistant: 'Assistant:',
  tools: 'Tools:',
  calls: 'calls',
  results: 'results',
  tokens: 'Tokens',
  input: 'Input:',
  cached: 'Cached:',
  uncached: 'Uncached:',
  writtenToCache: 'written to cache',
  output: 'Output:',
  cost: 'Cost',
} as const

// ── Tool calls ────────────────────────────────────────────────────────────────
//
// Pi tool names → ACP ToolKind (a closed union; an unknown tool maps to `other`).
// The edit tool's v1 diff is built from its INPUT (`{path, edits:[{oldText,newText}]}`);
// its v2 diff carries Pi's `result.details.patch`, which has no v1 oldText/newText form.

export const TOOL_KIND_DEFAULT: ToolKind = 'other'
export const TOOL_KIND_MAP: Readonly<Record<string, ToolKind>> = {
  read: 'read',
  ls: 'read',
  bash: 'execute',
  powershell: 'execute',
  edit: 'edit',
  write: 'edit',
  grep: 'search',
  find: 'search',
}
export const TOOL_NAME_EDIT = 'edit'

// ── Tool path arguments ───────────────────────────────────────────────────────
//
// A path argument resolves as Pi's `resolveToCwd` resolves it, so diffs and
// locations name the file Pi touched. The bundle may not import Pi, so its rules
// are restated here.

export const WINDOWS_PLATFORM = 'win32'
export const PI_PATH_UNICODE_SPACES = /[  -   　]/g
export const PI_PATH_UNICODE_SPACE_REPLACEMENT = ' '
export const PI_PATH_MENTION_PREFIX = '@'
export const FILE_URL_PATTERN = /^file:\/\//
/** A Git Bash, MSYS, Cygwin or WSL drive path, such as `/c/x` or `/mnt/c/x`. */
export const WINDOWS_SHELL_DRIVE_PATH = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i
export const POSIX_SEPARATOR = '/'
export const WINDOWS_SEPARATOR = '\\'

// ── Shell tool → terminal entry ──────────────────────────────────────────────
//
// Pi's shell tools render as ACP terminal entries: the `tool_call` carries a
// `terminal` content item and the output/exit ride the Zed `_meta` side channel
// (`terminal_info` / `terminal_output_delta` / `terminal_output` / `terminal_exit`),
// keyed by a terminal id equal to the tool call id. Emitted unconditionally.
// Pi's shell tool gives no exit code of its own: a failure appends the status
// line below to the output text, which is parsed for the code and dropped from
// the terminal data; any other failure (denied, aborted, timed out) reports 1.
// Pi substitutes a placeholder for empty output on the model-facing text; the
// terminal gets the empty data instead.

export const SHELL_TOOL_NAMES: readonly string[] = ['bash', 'powershell']
export const SHELL_EXIT_STATUS_PATTERN = /\n\nCommand exited with code (\d+)$/
export const SHELL_EMPTY_OUTPUT_PLACEHOLDER = '(no output)'
export const SHELL_FAILURE_EXIT_CODE = 1
export const SHELL_SUCCESS_EXIT_CODE = 0

// ── Log-backed terminals ─────────────────────────────────────────────────────
//
// A shell call whose result names an output log (the background bash extension's)
// streams from that file instead of Pi's capped snapshots.

/** How often a running call's log is read for new output. */
export const TERMINAL_LOG_POLL_MS = 250
/** The most a single delta carries, so one burst of output never becomes one huge frame. */
export const TERMINAL_CHUNK_MAX_BYTES = 1_048_576
/** How much of each log `session/load` replays: `tail` (the last lines) or `full`.
 * Read from the launch env at each load, so a launch env request changes it live. */
export const ENV_TERMINAL_REPLAY = 'PI_ACP_TERMINAL_REPLAY'
export const ENV_TERMINAL_REPLAY_LINES = 'PI_ACP_TERMINAL_REPLAY_LINES'
export const ENV_TERMINAL_REPLAY_BYTES = 'PI_ACP_TERMINAL_REPLAY_BYTES'
// Pi's `DEFAULT_MAX_LINES` and `DEFAULT_MAX_BYTES`, the limits of a shell result's
// content block, so a tail replay shows what the model saw. The adapter bundle
// may not import Pi values, so they are restated here.
export const TERMINAL_REPLAY_LINES_DEFAULT = 2_000
export const TERMINAL_REPLAY_BYTES_DEFAULT = 51_200
export const TERMINAL_REPLAY_MODES = ['tail', 'full'] as const
export type TerminalReplayMode = (typeof TERMINAL_REPLAY_MODES)[number]
/** The caps apply in `tail` mode only; each setting is kept apart so a launch env
 * request can change one and keep the others. */
export interface TerminalReplay {
  readonly mode: TerminalReplayMode
  readonly lines: number
  readonly bytes: number
}
export const DEFAULT_TERMINAL_REPLAY: TerminalReplay = {
  mode: 'tail',
  lines: TERMINAL_REPLAY_LINES_DEFAULT,
  bytes: TERMINAL_REPLAY_BYTES_DEFAULT,
}
/** `_meta.runtime.backgrounded` on the end of a call whose process moved to the background. */
export const META_KEY_BACKGROUNDED = 'backgrounded'
export const terminalLogLine = (sessionId: string, message: string): string =>
  `[${AGENT_NAME}] [${sessionId}] terminal log: ${message}`

// ── ACP v2 translation ───────────────────────────────────────────────────────
//
// The v2 agent sends the v1 shapes these layers produce through pure translations.
// The Zed terminal `_meta` keys above become v2 terminal updates, v2 location
// lines are 1-based, and a v2 permission prompt carries a title of its own.

export const ZED_TERMINAL_META_KEYS: readonly string[] = ['terminal_info', 'terminal_output_delta', 'terminal_output', 'terminal_exit']
export const V2_FIRST_LINE = 1
export const PERMISSION_TITLE_FALLBACK = 'Allow tool call'
/** Where Pi's edit patch starts its hunks, after its `---`/`+++` lines. */
export const PI_PATCH_FIRST_HUNK = /^@@ /m
// Git's path quoting with `core.quotePath` on (quote.c `cq_lookup`): a path with a
// byte outside the printable range, `"` or `\` is C-quoted, with named escapes where
// Git has them and 3-digit octal for any other quoted byte.
export const GIT_QUOTE_PRINTABLE_FIRST = 0x20
export const GIT_QUOTE_PRINTABLE_LAST = 0x7e
export const GIT_QUOTE_OCTAL_WIDTH = 3
export const GIT_QUOTE_NAMED_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x07, 'a'],
  [0x08, 'b'],
  [0x09, 't'],
  [0x0a, 'n'],
  [0x0b, 'v'],
  [0x0c, 'f'],
  [0x0d, 'r'],
  [0x22, '"'],
  [0x5c, '\\'],
])

// ── ACP protocol selection ────────────────────────────────────────────────────
//
// Which ACP versions the adapter serves on stdio: `v1` connects the v1 agent
// directly, `v2` only the v2 agent through the protocol router, and `auto` both,
// letting the client's `initialize` pick.
export const ENV_PROTOCOL = 'PI_ACP_PROTOCOL'
export const PROTOCOL_SETTINGS = ['auto', 'v1', 'v2'] as const
export type ProtocolSetting = (typeof PROTOCOL_SETTINGS)[number]
export const DEFAULT_PROTOCOL_SETTING: ProtocolSetting = 'v1'

// ── Usage ─────────────────────────────────────────────────────────────────────
//
// `usage_update` is synthesized at turn end from `get_session_stats.contextUsage`
// (authoritative context occupancy); Pi has no `usage_update` event. ACP's cost is
// an amount + ISO-4217 currency; Pi reports a bare number, taken as USD.
export const USAGE_COST_CURRENCY = 'USD'
/** The cost spent since the previous `usage_update`, sent as
 * `_meta.runtime.turnCost` when the session total rose. */
export const META_KEY_TURN_COST = 'turnCost'
/** The model value of the Roam model that answers for the session's own, sent in a
 * `session_info_update` as `_meta.runtime.answeredBy` once a turn. */
export const META_KEY_ANSWERED_BY = 'answeredBy'

// ── Permissions (pi-acp-owned Pi extension loaded with `-e`) ───────────────────
//
// The gate's `ctx.ui.select` title carries a sentinel JSON payload; the adapter
// decodes it and maps to `session/request_permission`. The three option ids are
// shared by the gate's select options, the ACP PermissionOption.optionId, AND the
// PermissionOptionKind (they coincide), so a selected outcome echoes straight back.
export const SENTINEL_PREFIX = 'pi-acp-permission:'
export const PERMISSION_OPTION_ALLOW_ONCE = 'allow_once'
export const PERMISSION_OPTION_ALLOW_ALWAYS = 'allow_always'
export const PERMISSION_OPTION_REJECT_ONCE = 'reject_once'
export const PERMISSION_DENIED_REASON = 'Denied by the ACP client'
// Mutating built-ins the gate intercepts; every other built-in runs ungated
// (MCP tools are gated by their name prefix, not by this list).
export const MUTATING_TOOL_NAMES: readonly string[] = ['bash', 'powershell', 'edit', 'write']
// A real user answers, so the window is generous; a timeout fails closed (deny).
export const PERMISSION_REQUEST_TIMEOUT_MS = 300_000
export const GATE_DIR_PREFIX = 'pi-acp-'
export const GATE_FILENAME = 'permission-gate.mjs'

// ── MCP ───────────────────────────────────────────────────────────────────────
//
// The extension bundle cannot import this file (its ACP SDK value import would
// be bundled too), so the MCP constants live in a leaf, re-exported here.

export * from './mcp/mcpConstants.js'

// ── Catalog refresh (pi-acp-owned Pi extension loaded with `-e`) ──────────────
//
// A Pi subprocess of the adapter's own runs Pi's network refresh of its model
// catalog, which Pi saves for every Pi started afterward. The first runs well past
// the few seconds a client that only reads the model list keeps the adapter up.

export const CATALOG_REFRESH_STARTUP_DELAY_MS = 60_000
export const CATALOG_REFRESH_INTERVAL_MS = 3_600_000
/** Pi's own budget for the refresh, the cap Pi puts on its startup refresh. */
export const CATALOG_REFRESH_TIMEOUT_MS = 15_000
export const CATALOG_REFRESH_COMMAND = 'pi-acp-catalog-refresh'
export const CATALOG_REFRESH_EXTENSION_FILENAME = 'catalog-refresh.mjs'
// `--offline` skips Pi's own startup refresh; the command's explicit network
// refresh still runs. The subprocess runs no turn, so it files no session, and
// the refresh needs no MCP servers.
export const CATALOG_REFRESH_PI_ARGS: readonly string[] = ['--no-session', '--offline', '--no-mcp']
export const catalogRefreshLogLine = (message: string): string => `[${AGENT_NAME}] catalog refresh: ${message}`

// ── Prompt keys (pi-acp-owned Pi extension loaded with `-e`) ──────────────────
//
// ACP v2 records a prompt's `idempotencyKey` with its user message as a custom
// entry in Pi's session. Only an adapter serving v2 loads the extension; its
// command is never advertised.

export const PROMPT_KEY_COMMAND = 'pi-acp-prompt-key'
export const PROMPT_KEY_ENTRY_TYPE = 'pi-acp-prompt-key'
export const PROMPT_KEY_EXTENSION_FILENAME = 'prompt-key.mjs'
export const SESSION_ENTRY_TYPE_CUSTOM = 'custom'

// ── Extension notify ──────────────────────────────────────────────────────────
//
// A Pi extension's `ctx.ui.notify` becomes an ACP `notice` for a client that
// advertised `session.notices`, and a stderr line for any other.

/** Pi's own severity for a notify that names no type. */
export const NOTICE_SEVERITY_DEFAULT: NoticeSeverity = 'info'
export const extensionNotifyLogLine = (message: string): string => `[${AGENT_NAME}] Pi extension notify: ${message}`

// ── Self-started turn ─────────────────────────────────────────────────────────
//
// A run Pi starts with no `prompt` command, as an extension can. A failed one has
// no `session/prompt` to fail, so it becomes a stderr line and, for a client that
// takes notices, an error `notice`.

export const SELF_STARTED_TURN_NOTICE_SEVERITY: NoticeSeverity = 'error'
/** A v1 client is told each one's span by `session_info_update`s carrying
 * `_meta.runtime.agentTurn: { state }`, `running` at its start and `ended` once
 * it settles, fails or Pi exits. Advertised as `agentCapabilities._meta.runtime.agentTurns`. */
export const META_KEY_AGENT_TURN = 'agentTurn'
export const META_KEY_AGENT_TURNS = 'agentTurns'
export type AgentTurnState = 'running' | 'ended'
export const selfStartedTurnFailedLogLine = (sessionId: string, message: string): string =>
  `[${AGENT_NAME}] [${sessionId}] self-started Pi turn failed: ${message}`

// ── Subagents (pi-acp-owned Pi extension loaded with `-e`) ────────────────────
//
// The extension's tools reach the adapter through a sentinel `ctx.ui.input` whose
// title carries a JSON payload naming its operation. Its `events` dialog stays
// open, and each answer is one finished subagent turn.

export const SUBAGENT_SENTINEL_PREFIX = 'pi-acp-subagent:'
export const SUBAGENT_OPERATION_START = 'start'
export const SUBAGENT_OPERATION_EVENTS = 'events'
export const SUBAGENT_OPERATION_MESSAGE = 'message'
export const SUBAGENT_OPERATION_LIST = 'list'
export const SUBAGENT_OPERATION_WAIT = 'wait'
export const SUBAGENT_TOOL_START = 'start_subagent'
export const SUBAGENT_TOOL_MESSAGE = 'message_subagent'
export const SUBAGENT_TOOL_LIST = 'list_subagents'
export const SUBAGENT_TOOL_WAIT = 'wait_subagent'
/** The shortest `interval` a `wait_subagent` waits before its progress snapshot. */
export const SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS = 30
/** How much of a subagent's latest activity a progress snapshot carries. */
export const SUBAGENT_ACTIVITY_MAX_CHARS = 200
export const MS_PER_SECOND = 1_000
export const SUBAGENT_EXTENSION_FILENAME = 'subagents.mjs'
/** The `customType` of the message that hands a subagent's result to its main agent. */
export const SUBAGENT_RESULT_MESSAGE_TYPE = 'pi-acp-subagent-result'
/** How long a delivered finish may go without Pi reporting its result message;
 * the run it triggers can compact first, as a prompt's preflight can. */
export const SUBAGENT_RESULT_REPORT_TIMEOUT_MS = PROMPT_ACK_TIMEOUT_MS
/** The `kind` of the usage record a subagent's turn adds to its main session. */
export const SUBAGENT_USAGE_KIND = 'subagent'
/** How a subagent turn that failed ended, beside ACP's stop reasons. */
export const SUBAGENT_OUTCOME_ERROR = 'error'
/** How a turn the user stopped ended, with `session/cancel` on the subagent or its main session. */
export const SUBAGENT_OUTCOME_USER_STOPPED = 'stopped_by_user'
/** Under the agent dir, then the main session's id: outside Pi's session store,
 * so no listing shows a subagent. */
export const SUBAGENT_SESSION_DIR_SEGMENTS: readonly string[] = ['pi-acp', 'subagents']
export const ENV_SUBAGENTS = 'PI_ACP_SUBAGENTS'
export const SUBAGENTS_ON = '1'
export const SUBAGENTS_OFF = '0'
/** How many subagents one main session runs at once. */
export const ENV_SUBAGENT_LIMIT = 'PI_ACP_SUBAGENT_LIMIT'
export const DEFAULT_SUBAGENT_LIMIT = 5
export const SUBAGENT_LIMIT_NONE = 0
/** At `1`, `start_subagent` requires `model` and `thinking_level`; the extension
 * reads it from the environment Pi inherits, the adapter from the launch env. */
export const ENV_SUBAGENT_MODEL_REQUIRED = 'PI_ACP_SUBAGENT_MODEL_REQUIRED'
export const SUBAGENT_MODEL_REQUIRED_ON = '1'
export const SUBAGENT_MODEL_REQUIRED_OFF = '0'
/** The models a subagent takes when the agent names none, and when its own is gone or its provider fails. */
export const ENV_SUBAGENT_MODELS = 'PI_ACP_SUBAGENT_MODELS'
const SUBAGENT_MODELS_SHAPE =
  'a JSON object with exactly the keys default and fallback, each null or an object with exactly the keys model (provider/id) and thinkingLevel (a level or null)'
const SUBAGENT_MODELS_KEYS: readonly string[] = ['default', 'fallback']
const SUBAGENT_MODEL_KEYS: readonly string[] = ['model', 'thinkingLevel']
const MODEL_VALUE_PATTERN = /^[^/]+\/.+$/

export interface SubagentModel {
  /** As the model option values it, `provider/id`. */
  readonly model: string
  /** Null keeps the level Pi resolves for the model. */
  readonly thinkingLevel: string | null
}

export interface SubagentModels {
  readonly default: SubagentModel | null
  readonly fallback: SubagentModel | null
}

export const NO_SUBAGENT_MODELS: SubagentModels = { default: null, fallback: null }
export const subagentLogLine = (sessionId: string, message: string): string =>
  `[${AGENT_NAME}] [${sessionId}] subagents: ${message}`

// ── Plan tool (pi-acp-owned Pi extension loaded with `-e`) ────────────────────
//
// At `1` every session, subagents included, loads an extension whose tool takes
// the whole plan each call; the adapter sends each accepted plan as a `plan`
// update in place of the tool call.

export const ENV_PLAN_TOOL = 'PI_ACP_PLAN_TOOL'
export const PLAN_TOOL_ON = '1'
export const PLAN_TOOL_OFF = '0'
export const PLAN_TOOL = 'update_plan'
export const PLAN_EXTENSION_FILENAME = 'plan.mjs'
/** Set in the details of each plan the extension's tool returns, which tells the
 * adapter's `update_plan` from another extension's on replay. */
export const PLAN_RESULT_MARKER = 'piAcpPlan'
export const PLAN_ENTRY_STATUSES = ['pending', 'in_progress', 'completed'] as const
export type PlanEntryStatus = (typeof PLAN_ENTRY_STATUSES)[number]
/** ACP requires a priority on each entry, which the tool does not ask for. */
export const PLAN_ENTRY_PRIORITY = 'medium'
/** v2 names each plan; a session keeps one. */
export const V2_PLAN_ID = 'plan'

// ── Decide tool (pi-acp-owned Pi extension loaded with `-e`) ──────────────────
//
// Every session loads it, and it registers its tool while Pi has a decision model
// with working credentials. Bundled like background bash, with the same limit on
// what this file may import for it.

export const DECIDE_TOOL = 'decide'
export const DECIDE_EXTENSION_FILENAME = 'decide.js'
/** The `kind` of the usage record a decision adds to its session, which names the model that answered. */
export const DECIDE_USAGE_KIND = 'decide'
export const DECIDE_DEFAULT_MODEL = `${ROAM_PROVIDER_ID}${MODEL_VALUE_SEPARATOR}decide`
/** Decision models give a bool as the probability of true. */
export const DECIDE_TRUE_PROBABILITY = 0.5
/** What every decision model takes; an image in another format is sent as PNG. */
export const DECIDE_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg']
/** Roam's limit on one image, in the base64 it is sent as. */
export const DECIDE_IMAGE_MAX_BASE64_BYTES = Math.floor(1_048_576 / 3) * 4

// ── Background bash (pi-acp-owned Pi extension loaded with `-e`) ──────────────
//
// The extension replaces Pi's `bash`, logs every process's raw output to a file
// beside the session file, and moves long commands to the background. It is
// bundled from `src/extensions/backgroundBash.ts`, so everything here must stay
// free of ACP SDK values the bundle would otherwise carry.

export const ENV_BASH_AUTO_BACKGROUND_SECONDS = 'PI_ACP_BASH_AUTO_BACKGROUND_SECONDS'
export const BASH_AUTO_BACKGROUND_SECONDS_DEFAULT = 120
const MIB = 1_048_576
// A log stays readable by the tools and the terminal; the process keeps running past it.
export const BASH_LOG_MAX_BYTES_PER_PROCESS = 64 * MIB
// The oldest logs of ended processes are deleted to stay under this.
export const BASH_LOG_MAX_BYTES_PER_SESSION = 512 * MIB
export const BASH_LOG_CAP_MARKER = `[${AGENT_NAME}: log stopped at ${BASH_LOG_MAX_BYTES_PER_PROCESS / MIB} MiB]`
export const BASH_LOG_DIR_SUFFIX = '.bash'
export const BASH_LOG_FILE_SUFFIX = '.log'
export const BASH_TEMP_LOG_DIR_PREFIX = 'pi-acp-bash-'
// Minted by the extension: a provider's tool call id can be 400+ characters and contain `/`.
export const BASH_PROCESS_ID_PREFIX = 'sh-'
export const BASH_PROCESS_ID_PATTERN = /^sh-\d+$/
export const BASH_EXIT_NOTICE_TAIL_LINES = 20
export const BASH_OUTPUT_PAGE_LINES_DEFAULT = 200
export const BASH_OUTPUT_PAGE_LINES_MAX = 2_000
export const BASH_WAIT_SECONDS_DEFAULT = 30
export const BASH_WAIT_SECONDS_MAX = 600
export const BASH_EXIT_CUSTOM_TYPE = 'pi-acp.bash-exit'
export const BASH_EXTENSION_FILENAME = 'background-bash.js'
export const BASH_TOOL = 'bash'
export const BASH_TOOL_READ = 'read_bash'
export const BASH_TOOL_WAIT = 'wait_bash'
export const BASH_TOOL_KILL = 'kill_bash'
export const BASH_TOOL_LIST = 'list_bash'
export const BASH_STATUS_KEY = 'bash'
/** The extension's hidden command an ACP v2 `terminal/cancel` sends, with JSON `{ toolCallId }`. */
export const BASH_KILL_COMMAND = 'pi-acp-bash-kill'
/** Commands of the adapter's own extensions: Pi lists them, the client never sees them. */
export const ADAPTER_COMMANDS: readonly string[] = [PROMPT_KEY_COMMAND, BASH_KILL_COMMAND, TURN_START_COMMAND]
/** The status Pi's bash tool appends to the error message of an aborted command. */
export const PI_BASH_ABORTED_STATUS = 'Command aborted'
export const bashLogLine = (message: string): string => `[${AGENT_NAME}] background bash: ${message}`

/** The data of the custom session entry written when a background process ends. */
export interface BashExitEntry {
  readonly processId: string
  readonly toolCallId: string
  readonly exitCode: number | null
  readonly killed: boolean
  readonly durationMs: number
  readonly logLines: number
  readonly logCapped: boolean
}

/** `<session file without .jsonl>.bash`, or a temp directory for a session without a file. */
export function bashLogDir(sessionFile: string | undefined, sessionId: string, tempDir: string): string {
  if (sessionFile === undefined) return join(tempDir, BASH_TEMP_LOG_DIR_PREFIX + sessionId)
  return join(dirname(sessionFile), basename(sessionFile, SESSION_FILE_EXTENSION) + BASH_LOG_DIR_SUFFIX)
}

// ── Startup timing ────────────────────────────────────────────────────────────
//
// `PI_TIMING` is Pi's own startup-profiling switch. The subprocess inherits it
// and prints one block per namespace to stderr, which the adapter parses into
// its own per-session line.

export const ENV_PI_TIMING = 'PI_TIMING'
/** Pi's exact check; any other value leaves profiling off. */
export const PI_TIMING_ON = '1'
export const PI_TIMING_BLOCK_HEADER = /^--- Startup Timings: (.+) ---$/
// Greedy, so a label that itself holds `: ` (an extension path) anchors on the trailing count.
export const PI_TIMING_BLOCK_ENTRY = /^ {2}(.+): (\d+)ms$/
export const PI_TIMING_BLOCK_FOOTER = /^-+$/

// ── Warm spare ────────────────────────────────────────────────────────────────
//
// Opt-in: one Pi subprocess started ahead of the next `session/new` with the same
// cwd and MCP servers. The setting is the spare's age cap; unset leaves it off.

export const ENV_WARM_SPARE_MAX_AGE_MS = 'PI_ACP_WARM_SPARE_MAX_AGE_MS'
export const warmSpareLogLine = (message: string): string => `[${AGENT_NAME}] warm spare: ${message}`

// ── Idle teardown ─────────────────────────────────────────────────────────────
//
// Opt-in: a registered session idle this long has its Pi subprocess stopped,
// and the next prompt, config change or load relaunches it. Unset leaves it off.

export const ENV_IDLE_TIMEOUT_MS = 'PI_ACP_IDLE_TIMEOUT_MS'
export const idleTeardownLogLine = (sessionId: string, message: string): string =>
  `[${AGENT_NAME}] [${sessionId}] idle teardown: ${message}`

// ── Session title ──────────────────────────────────────────────────────────────
//
// A nameless session is titled from the first user message's first line, so Pi's
// own session picker shows the same name. Pi rejects an empty-trim name.
export const SESSION_TITLE_MAX_CHARS = 80
// With this set to `1`, for a client that names its sessions itself, the adapter
// derives no name and `session/list` titles an unnamed session `null`.
export const ENV_MANUAL_SESSION_TITLES = 'PI_ACP_MANUAL_SESSION_TITLES'
export const MANUAL_SESSION_TITLES_ON = '1'

// ── Pi session store ──────────────────────────────────────────────────────────
//
// Pi's own on-disk session directory, which the adapter reads and never writes.
// The subprocess inherits this environment, so both sides resolve the same
// directory. Pi's app-name override (`piConfig`, which renames both env vars and
// the `.pi` directory) is not honored.

export const ENV_PI_AGENT_DIR = 'PI_CODING_AGENT_DIR'
export const ENV_PI_SESSION_DIR = 'PI_CODING_AGENT_SESSION_DIR'
export const DEFAULT_PI_AGENT_DIR_SEGMENTS: readonly string[] = ['.pi', 'agent']
export const PI_SESSIONS_DIR_NAME = 'sessions'
export const PI_SETTINGS_FILE_NAME = 'settings.json'
export const SESSION_FILE_EXTENSION = '.jsonl'
/** Wraps the encoded cwd in a per-project directory name: `--home-user-app--`. */
export const SESSION_DIR_WRAP = '--'
export const SESSION_ENTRY_TYPE_HEADER = 'session'
export const SESSION_ENTRY_TYPE_INFO = 'session_info'
export const SESSION_ENTRY_TYPE_MESSAGE = 'message'
export const SESSION_ENTRY_TYPE_CUSTOM_MESSAGE = 'custom_message'
export const SESSION_ENTRY_TYPE_USAGE = 'usage'
export const SESSION_ENTRY_TYPE_CONTEXT_EDIT = 'context_edit'
/** Pi's current session file version, written into a fork's header. */
export const SESSION_FILE_VERSION = 3
/** Reopens a stored session; the value is always an absolute `.jsonl` path,
 * since a bare id can hit Pi's interactive resolution on the CLI. */
export const PI_SESSION_ARG = '--session'
/** Opens the project session with this exact id, creating it when Pi never
 * filed one; how a woken session that was never prompted gets its id back. */
export const PI_SESSION_ID_ARG = '--session-id'
/** Where Pi files and looks up the session, in place of its session store. */
export const PI_SESSION_DIR_ARG = '--session-dir'
export const SESSION_LIST_PAGE_SIZE = 50
/** `session/list` cursors are a decimal offset into the freshly sorted list. */
export const SESSION_LIST_CURSOR_PATTERN = /^\d+$/
/** Pi's own `MAX_CONCURRENT_SESSION_INFO_LOADS`. */
export const SESSION_INFO_LOAD_CONCURRENCY = 10

// ── Session cursors ───────────────────────────────────────────────────────────

/** A cursor id is this prefix plus the Pi entry id of the user message it lies before. */
export const CURSOR_ID_PREFIX = 'before:'
/** The cursor id before the prompt a `session/prompt` ran, returned as
 * `_meta.runtime.promptCursorId` on its response. */
export const META_KEY_PROMPT_CURSOR_ID = 'promptCursorId'

// ── Launch env (extension request) ────────────────────────────────────────────
//
// A parent process replaces the provider env every later Pi launch takes, without
// restarting the adapter. Advertised as `agentCapabilities._meta.runtime.launchEnv`.

export const META_KEY_RUNTIME_NAMESPACE = 'runtime'
export const META_KEY_ACP_STACK_NAMESPACE = 'acpStack'
/** The `_meta` namespaces of every extension field, in the order they are read.
 * Each outgoing field is sent under both. */
export const EXTENSION_META_NAMESPACES = [META_KEY_RUNTIME_NAMESPACE, META_KEY_ACP_STACK_NAMESPACE] as const
export const META_KEY_LAUNCH_ENV = 'launchEnv'
export const LAUNCH_ENV_METHOD = '_runtime/launch_env'
/** The same request under the `acpStack` namespace. */
export const ACP_STACK_LAUNCH_ENV_METHOD = '_acpStack/launch_env'
// Node's spawn refuses a NUL byte with an error that quotes the value, so a name
// or value holding one is refused before it gets there.
export const LAUNCH_ENV_NAME_PATTERN = /^[^=\0]+$/
export const LAUNCH_ENV_VALUE_PATTERN = /^[^\0]*$/

// ── Fork instructions (`session/fork` extension field) ────────────────────────
//
// `_meta.runtime.forkInstructions` on a `session/fork` request becomes a hidden
// Pi `custom_message` entry at the end of the fork's file, which the model reads
// and no client sees. Advertised as `agentCapabilities._meta.runtime.forkInstructions`.

export const META_KEY_FORK_INSTRUCTIONS = 'forkInstructions'
export const FORK_INSTRUCTIONS_ENTRY_TYPE = 'pi-acp-fork-instructions'
/** UTF-8 bytes. */
export const FORK_INSTRUCTIONS_MAX_BYTES = 8_192

// ── Fork into another cwd ─────────────────────────────────────────────────────
//
// A fork into a cwd other than its parent's ends the copied history with a hidden
// `custom_message` whose details name both cwds, so the model and the replay
// resolve each relative path in the history against the cwd it ran in.

export const FORK_CWD_ENTRY_TYPE = 'pi-acp-fork-cwd'
export const forkCwdNotice = (from: string, to: string): string =>
  `The conversation above ran in ${from}. The working directory is now ${to}, and relative paths resolve against it.`

// ── Fork trim (`session/fork` extension field) ────────────────────────────────
//
// `_meta.runtime.forkTrim: true` writes the fork's copied entries with tool and
// shell output, reasoning and images removed and long tool call arguments cut,
// prompts and replies kept word for word. Advertised as `agentCapabilities._meta.runtime.forkTrim`.

export const META_KEY_FORK_TRIM = 'forkTrim'
/** A hidden `custom_message` ahead of the instructions, saying what was removed and where the full transcript is. */
export const FORK_TRIM_NOTICE_ENTRY_TYPE = 'pi-acp-fork-trim-notice'
export const forkTrimNotice = (parentPath: string): string =>
  `Tool output, reasoning and images from before this point were removed, and long tool call arguments shortened, to save context. The full transcript is in the file at ${parentPath}.`
/** Stands in for a tool result's content and a shell run's output. */
export const FORK_TRIM_TOOL_RESULT_STUB = '[Tool output removed to save context.]'
export const FORK_TRIM_IMAGE_STUB = '[Image removed to save context.]'
/** UTF-8 bytes per string inside a tool call's arguments. Bash commands and file
 * paths stay whole; the file bodies of `write` and `edit` calls are what it cuts. */
export const FORK_TRIM_ARGUMENT_MAX_BYTES = 2_048
export const FORK_TRIM_ARGUMENT_MARKER = '\n[Cut to save context.]'
/** The `kind` of the Pi `usage` entries that carry the kept assistant messages' usage. */
export const FORK_TRIM_USAGE_KIND = 'pi-acp-fork-trim'

// ── Fork through a cursor (`session/fork` extension field) ────────────────────
//
// `_meta.runtime.forkThroughCursorId` names the cursor before the last prompt the
// client holds, and a head fork keeps that prompt's whole turn and nothing after,
// so the client and the adapter cut at the same turn. Advertised as
// `agentCapabilities._meta.runtime.forkThroughCursor`.

export const META_KEY_FORK_THROUGH_CURSOR_ID = 'forkThroughCursorId'
export const META_KEY_FORK_THROUGH_CURSOR = 'forkThroughCursor'

// ── ACP / JSON-RPC ────────────────────────────────────────────────────────────
//
// The SDK's RequestError statics bury the message as literal "Internal error",
// so errors are thrown with `new RequestError(code, message)` and these codes.
export const JSONRPC_INVALID_REQUEST = -32_600
export const JSONRPC_INVALID_PARAMS = -32_602
export const JSONRPC_INTERNAL_ERROR = -32_603
/** ACP's code for a missing resource or session (`RequestError.resourceNotFound`). */
export const JSONRPC_RESOURCE_NOT_FOUND = -32_002

// ── Composition edge (env → resolved config) ──────────────────────────────────
//
// With `resolvePiLaunch` (src/pi/launch.ts), the only places env is read;
// handlers and session setup take resolved values.

// Above this, Node's setTimeout overflows its 32-bit delay and fires after ~1ms,
// turning a "very patient" timeout into "instant".
export const MAX_TIMER_MS = 2_147_483_647
const WHOLE_NUMBER_PATTERN = /^\d+$/
/** Separates the names in a hide list (`PI_ACP_HIDE_COMMANDS`, `PI_ACP_HIDE_PROVIDERS`). */
export const HIDE_LIST_SEPARATOR = ','

function readTimerMs(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === '') return undefined
  if (!WHOLE_NUMBER_PATTERN.test(raw)) throw new Error(`${name}="${raw}" must be a whole number of milliseconds`)
  const ms = Number(raw)
  if (ms <= 0) throw new Error(`${name}="${raw}" must be greater than zero`)
  if (ms > MAX_TIMER_MS) throw new Error(`${name}="${raw}" exceeds the maximum ${MAX_TIMER_MS}`)
  return ms
}

export function resolveRpcTimeoutMs(env: NodeJS.ProcessEnv): number {
  return readTimerMs(env, ENV_RPC_TIMEOUT_MS) ?? DEFAULT_RPC_TIMEOUT_MS
}

export function resolveWarmSpareMaxAgeMs(env: NodeJS.ProcessEnv): number | undefined {
  return readTimerMs(env, ENV_WARM_SPARE_MAX_AGE_MS)
}

export function resolveIdleTimeoutMs(env: NodeJS.ProcessEnv): number | undefined {
  return readTimerMs(env, ENV_IDLE_TIMEOUT_MS)
}

/** `v1` when unset or empty; any value but the accepted ones fails startup. */
export function resolveProtocol(env: NodeJS.ProcessEnv): ProtocolSetting {
  const raw = env[ENV_PROTOCOL]?.trim()
  if (raw === undefined || raw === '') return DEFAULT_PROTOCOL_SETTING
  const setting = PROTOCOL_SETTINGS.find((candidate) => candidate === raw)
  if (setting === undefined) throw new Error(`${ENV_PROTOCOL}="${raw}" must be one of ${PROTOCOL_SETTINGS.join(', ')}`)
  return setting
}

/** The default when unset or empty; `0` turns automatic backgrounding off. */
export function resolveBashAutoBackgroundSeconds(env: NodeJS.ProcessEnv): number {
  const name = ENV_BASH_AUTO_BACKGROUND_SECONDS
  const raw = env[name]?.trim()
  if (raw === undefined || raw === '') return BASH_AUTO_BACKGROUND_SECONDS_DEFAULT
  if (!/^\d+$/.test(raw)) throw new Error(`${name}="${raw}" must be a whole number of seconds`)
  const seconds = Number(raw)
  if (seconds * 1_000 > MAX_TIMER_MS) throw new Error(`${name}="${raw}" exceeds the maximum ${Math.floor(MAX_TIMER_MS / 1_000)}`)
  return seconds
}

/** `tail` with the default caps when unset or empty; the caps are validated in either mode. */
export function resolveTerminalReplay(env: NodeJS.ProcessEnv): TerminalReplay {
  const fail = (message: string): Error => new Error(message)
  return {
    mode: parseTerminalReplayMode(env[ENV_TERMINAL_REPLAY], fail),
    lines: parseTerminalReplayLines(env[ENV_TERMINAL_REPLAY_LINES], fail),
    bytes: parseTerminalReplayBytes(env[ENV_TERMINAL_REPLAY_BYTES], fail),
  }
}

// Each takes its default when unset or empty, and refuses anything else it cannot
// read through `fail`, never quoting the value, as a launch env refusal must not.

export function parseTerminalReplayMode(raw: string | undefined, fail: (message: string) => Error): TerminalReplayMode {
  const value = raw?.trim()
  if (value === undefined || value === '') return DEFAULT_TERMINAL_REPLAY.mode
  const mode = TERMINAL_REPLAY_MODES.find((candidate) => candidate === value)
  if (mode === undefined) throw fail(`${ENV_TERMINAL_REPLAY} must be one of ${TERMINAL_REPLAY_MODES.join(', ')}`)
  return mode
}

export function parseTerminalReplayLines(raw: string | undefined, fail: (message: string) => Error): number {
  return parseReplayCap(raw, { name: ENV_TERMINAL_REPLAY_LINES, unit: 'lines', fallback: TERMINAL_REPLAY_LINES_DEFAULT }, fail)
}

export function parseTerminalReplayBytes(raw: string | undefined, fail: (message: string) => Error): number {
  return parseReplayCap(raw, { name: ENV_TERMINAL_REPLAY_BYTES, unit: 'bytes', fallback: TERMINAL_REPLAY_BYTES_DEFAULT }, fail)
}

function parseReplayCap(
  raw: string | undefined,
  cap: { readonly name: string; readonly unit: string; readonly fallback: number },
  fail: (message: string) => Error,
): number {
  const value = raw?.trim()
  if (value === undefined || value === '') return cap.fallback
  const count = Number(value)
  if (!WHOLE_NUMBER_PATTERN.test(value) || count <= 0 || !Number.isSafeInteger(count)) {
    throw fail(`${cap.name} must be a whole number of ${cap.unit} greater than zero`)
  }
  return count
}

export function resolveStartupTiming(env: NodeJS.ProcessEnv): boolean {
  return env[ENV_PI_TIMING] === PI_TIMING_ON
}

function readHideList(env: NodeJS.ProcessEnv, name: string): ReadonlySet<string> {
  const raw = env[name] ?? ''
  return new Set(
    raw
      .split(HIDE_LIST_SEPARATOR)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
  )
}

export function resolveHiddenCommands(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  return readHideList(env, ENV_HIDE_COMMANDS)
}

export function resolveHiddenProviders(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  return readHideList(env, ENV_HIDE_PROVIDERS)
}

export function resolveManualSessionTitles(env: NodeJS.ProcessEnv): boolean {
  return parseManualSessionTitles(env[ENV_MANUAL_SESSION_TITLES], (message) => new Error(message))
}

/** Off when unset or empty; any value but `1` is refused through `fail`. */
export function parseManualSessionTitles(raw: string | undefined, fail: (message: string) => Error): boolean {
  if (raw === undefined || raw === '') return false
  if (raw === MANUAL_SESSION_TITLES_ON) return true
  throw fail(`${ENV_MANUAL_SESSION_TITLES} must be ${MANUAL_SESSION_TITLES_ON} or unset`)
}

export function resolveSubagents(env: NodeJS.ProcessEnv): boolean {
  return parseSubagents(env[ENV_SUBAGENTS], (message) => new Error(message))
}

/** On when unset, empty or `1`, off at `0`; any other value is refused through `fail`. */
export function parseSubagents(raw: string | undefined, fail: (message: string) => Error): boolean {
  if (raw === undefined || raw === '' || raw === SUBAGENTS_ON) return true
  if (raw === SUBAGENTS_OFF) return false
  throw fail(`${ENV_SUBAGENTS} must be ${SUBAGENTS_OFF}, ${SUBAGENTS_ON} or unset`)
}

export function resolveSubagentLimit(env: NodeJS.ProcessEnv): number {
  return parseSubagentLimit(env[ENV_SUBAGENT_LIMIT], (message) => new Error(message))
}

/** DEFAULT_SUBAGENT_LIMIT when unset or empty; anything but a whole number is
 * refused through `fail`, whose message never quotes the value. */
export function parseSubagentLimit(raw: string | undefined, fail: (message: string) => Error): number {
  if (raw === undefined || raw === '') return DEFAULT_SUBAGENT_LIMIT
  const limit = Number(raw)
  if (!WHOLE_NUMBER_PATTERN.test(raw) || !Number.isSafeInteger(limit)) {
    throw fail(`${ENV_SUBAGENT_LIMIT} must be a whole number, ${SUBAGENT_LIMIT_NONE} for no limit`)
  }
  return limit
}

export function resolveSubagentModelRequired(env: NodeJS.ProcessEnv): boolean {
  return parseSubagentModelRequired(env[ENV_SUBAGENT_MODEL_REQUIRED], (message) => new Error(message))
}

/** Off when unset, empty or `0`, on at `1`; any other value is refused through `fail`. */
export function parseSubagentModelRequired(raw: string | undefined, fail: (message: string) => Error): boolean {
  if (raw === undefined || raw === '' || raw === SUBAGENT_MODEL_REQUIRED_OFF) return false
  if (raw === SUBAGENT_MODEL_REQUIRED_ON) return true
  throw fail(`${ENV_SUBAGENT_MODEL_REQUIRED} must be ${SUBAGENT_MODEL_REQUIRED_OFF}, ${SUBAGENT_MODEL_REQUIRED_ON} or unset`)
}

export function resolveSubagentModels(env: NodeJS.ProcessEnv): SubagentModels {
  return parseSubagentModels(env[ENV_SUBAGENT_MODELS], (message) => new Error(message))
}

/** Neither when unset or empty; any other shape is refused through `fail`, whose message never quotes the value. */
export function parseSubagentModels(raw: string | undefined, fail: (message: string) => Error): SubagentModels {
  if (raw === undefined || raw === '') return NO_SUBAGENT_MODELS
  const malformed = (): Error => fail(`${ENV_SUBAGENT_MODELS} must be ${SUBAGENT_MODELS_SHAPE}`)
  const models: unknown = Object.fromEntries(parseJsonObject(raw, malformed))
  if (!isSubagentModels(models)) throw malformed()
  return models
}

function isSubagentModels(value: unknown): value is SubagentModels {
  return hasExactKeys(value, SUBAGENT_MODELS_KEYS) && Object.values(value).every((model) => model === null || isSubagentModel(model))
}

function isSubagentModel(value: unknown): value is SubagentModel {
  if (!hasExactKeys(value, SUBAGENT_MODEL_KEYS)) return false
  const { model, thinkingLevel } = value
  return (
    typeof model === 'string' &&
    MODEL_VALUE_PATTERN.test(model) &&
    (thinkingLevel === null || (typeof thinkingLevel === 'string' && thinkingLevel !== ''))
  )
}

export function resolvePlanTool(env: NodeJS.ProcessEnv): boolean {
  return parsePlanTool(env[ENV_PLAN_TOOL], (message) => new Error(message))
}

/** Off when unset, empty or `0`, on at `1`; any other value is refused through `fail`. */
export function parsePlanTool(raw: string | undefined, fail: (message: string) => Error): boolean {
  if (raw === undefined || raw === '' || raw === PLAN_TOOL_OFF) return false
  if (raw === PLAN_TOOL_ON) return true
  throw fail(`${ENV_PLAN_TOOL} must be ${PLAN_TOOL_OFF}, ${PLAN_TOOL_ON} or unset`)
}

export type ProviderModels = ReadonlyMap<string, ReadonlySet<string>>

export function resolveProviderModels(env: NodeJS.ProcessEnv): ProviderModels | undefined {
  return parseProviderModels(env[ENV_PROVIDER_MODELS], (message) => new Error(message))
}

/** Undefined when unset or empty. `fail` builds the refusal, whose message never
 * quotes the value, since a launch env request's params are never echoed. */
export function parseProviderModels(
  raw: string | undefined,
  fail: (message: string) => Error,
): ProviderModels | undefined {
  if (raw === undefined || raw === '') return undefined
  const malformed = (): Error => fail(`${ENV_PROVIDER_MODELS} must be ${PROVIDER_MODELS_SHAPE}`)
  const providerModels = new Map<string, ReadonlySet<string>>()
  for (const [provider, ids] of parseJsonObject(raw, malformed)) {
    if (!isModelIdList(ids)) throw malformed()
    providerModels.set(provider, new Set(ids))
  }
  return providerModels
}

export function resolveDeclaresProviders(env: NodeJS.ProcessEnv): boolean {
  return parseDeclaresProviders(env[ENV_PROVIDERS], (message) => new Error(message))
}

/** Whether the value declares any provider. Pi checks each config as it registers it. */
export function parseDeclaresProviders(raw: string | undefined, fail: (message: string) => Error): boolean {
  if (raw === undefined || raw === '') return false
  const malformed = (): Error => fail(`${ENV_PROVIDERS} must be ${PROVIDERS_SHAPE}`)
  const entries = parseJsonObject(raw, malformed)
  if (!entries.every(([, config]) => isJsonObject(config))) throw malformed()
  return entries.length > 0
}

function parseJsonObject(raw: string, malformed: () => Error): [string, unknown][] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw malformed()
  }
  if (!isJsonObject(parsed)) throw malformed()
  return Object.entries(parsed)
}

function isJsonObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isJsonObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function isModelIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === 'string')
}
