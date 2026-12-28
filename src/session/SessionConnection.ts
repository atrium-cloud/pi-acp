import { existsSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import * as acp from '@agentclientprotocol/sdk/unstable'
import type { AvailableCommand, SessionConfigOption, SessionUpdate, StopReason, Usage } from '@agentclientprotocol/sdk/unstable'

import {
  AGENT_NAME,
  AGENT_START_GRACE_MS,
  type AgentTurnState,
  BASH_EXIT_CUSTOM_TYPE,
  BASH_KILL_COMMAND,
  BUILTIN_COMMAND_COMPACT,
  BUILTIN_COMMAND_NAME,
  BUILTIN_COMMAND_SESSION,
  BUILTIN_TEXT_NAME_USAGE,
  BUILTIN_TEXT_PARAGRAPH_BREAK,
  builtinTextCompacted,
  builtinTextCompactionFailed,
  builtinTextName,
  builtinTextNameNormalized,
  builtinTextNameSet,
  COMMAND_ARG_SEPARATOR,
  COMMAND_PREFIX,
  COMPACT_TIMEOUT_MS,
  CONFIG_ID_MODEL,
  CONFIG_ID_THOUGHT_LEVEL,
  extensionNotifyLogLine,
  idleTeardownLogLine,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  NOTICE_SEVERITY_DEFAULT,
  PERMISSION_OPTION_ALLOW_ALWAYS,
  PERMISSION_OPTION_ALLOW_ONCE,
  PERMISSION_REQUEST_TIMEOUT_MS,
  PI_COMPACTION_CANCELLED,
  PROMPT_ACK_TIMEOUT_MS,
  PROMPT_KEY_COMMAND,
  PROMPT_KEY_ENTRY_TYPE,
  type ProviderModels,
  SELF_STARTED_TURN_NOTICE_SEVERITY,
  selfStartedTurnFailedLogLine,
  SUBAGENT_RESULT_MESSAGE_TYPE,
  SUBAGENT_SENTINEL_PREFIX,
  SESSION_ENTRY_TYPE_CUSTOM,
  SESSION_ENTRY_TYPE_MESSAGE,
  TURN_START_COMMAND,
  subagentLogLine,
  type SubagentModels,
  terminalLogLine,
  type TerminalReplay,
} from '../constants.js'
import type { McpServerSpec } from '../mcp/servers.js'
import { buildPermissionOptions, decodeSentinelTitle } from '../permissions/gate.js'
import { PiRpcError } from '../pi/errors.js'
import type { PiRpcClient, PiRpcClientOptions, RpcNotifyRequest, StartupTiming } from '../pi/PiRpcClient.js'
import type {
  JsonAgentSessionEvent,
  RpcCommand,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResponse,
  RpcSessionState,
  SessionStats,
  SteerDisposition,
} from '../pi/types.js'
import type { ClientSink } from '../server/clientSink.js'
import { asMessage } from '../server/errors.js'
import { buildConfigOptions, type ModelChoice, resolveModelSelection, toModelChoices } from '../turn/configOptions.js'
import {
  agentTurnUpdate,
  type BashExit,
  configOptionUpdate,
  readBashExit,
  sessionInfoUpdate,
  terminalChunk,
  terminalExited,
  toolKind,
  toolTitle,
  turnUsage,
  usageUpdate,
} from '../turn/mappers.js'
import type { FlattenedPrompt } from '../turn/promptContent.js'
import { type CursorEntity, cursorEntityOf, cursorIdForEntry, forkCursorUpdate } from '../turn/cursors.js'
import { type AnnouncedToolCall, type TerminalFinish, type TurnEventSink, TurnHandler, type TurnTerminals } from '../turn/TurnHandler.js'
import { type BuiltinCommand, BuiltinCommandRun, formatSessionInfo, parseBuiltinCommand } from './builtinCommands.js'
import {
  holdsBackgroundedShellResult,
  type ReplayFrame,
  type ReplayIds,
  type ReplayMessage,
  type ReplayShell,
  replayFrames,
  replayUpdates,
  type SubagentReplay,
} from './replay.js'
import { branchPromptKeys, branchUserEntryIds, branchUserEntryMatcher, type SessionFileEntry, type UnsettledTurn } from './sessionDirectory.js'
import { SteerLedger } from './steerLedger.js'
import { readLogForReplay, TerminalLogs } from './terminalLogs.js'
import { deriveTitle } from './title.js'
import { uuidv7 } from './uuidv7.js'

// The exact `set_thinking_level` payload type, without importing the Pi package's
// `ThinkingLevel` name (it is not re-exported from the package root).
type ThinkingLevelValue = Extract<RpcCommand, { type: 'set_thinking_level' }>['level']
type StoredEntry = Extract<RpcResponse, { command: 'get_entries'; success: true }>['data']['entries'][number]

/** Pi's running session totals that a turn is metered against. */
type SessionTotals = Pick<SessionStats, 'tokens' | 'cost'>

/** The subset of `PiRpcClient` the session layer drives. `request` keeps the
 * client's per-command typing so responses narrow by command type. */
export interface PiClientLike {
  start(): Promise<RpcSessionState>
  request: PiRpcClient['request']
  stop(): Promise<void>
  readonly startupTiming: StartupTiming | undefined
  stderrTail(): string
}

export type CreatePiClient = (options: PiRpcClientOptions) => PiClientLike

/** What every Pi launch takes beyond the adapter's own env: `unset` names are
 * removed from the inherited env, then `env` is set over it. A parent process
 * replaces the whole of it; until then it carries the start-time hide list. */
export interface LaunchEnvironment {
  readonly env: Readonly<Record<string, string>>
  readonly unset: readonly string[]
  /** Provider ids whose models are left out of the model list; undefined hides none. */
  readonly hiddenProviders: ReadonlySet<string> | undefined
  /** `PI_ACP_PROVIDER_MODELS` as this env leaves it; undefined narrows nothing. */
  readonly providerModels: ProviderModels | undefined
  /** `PI_ACP_MANUAL_SESSION_TITLES` as this env leaves it. */
  readonly manualSessionTitles: boolean
  /** `PI_ACP_SUBAGENTS` as this env leaves it: whether a main session loads the subagent extension. */
  readonly subagents: boolean
  /** `PI_ACP_SUBAGENT_LIMIT` as this env leaves it. */
  readonly subagentLimit: number
  /** `PI_ACP_SUBAGENT_MODEL_REQUIRED` as this env leaves it. */
  readonly subagentModelRequired: boolean
  /** `PI_ACP_SUBAGENT_MODELS` as this env leaves it. */
  readonly subagentModels: SubagentModels
  /** `PI_ACP_PLAN_TOOL` as this env leaves it: whether every session loads the plan extension. */
  readonly planTool: boolean
  /** Whether `PI_ACP_PROVIDERS` as this env leaves it declares any provider. */
  readonly declaresProviders: boolean
  /** `PI_ACP_TERMINAL_REPLAY` and its caps as this env leaves them, read at each replay. */
  readonly terminalReplay: TerminalReplay
}

/** The `ctx.ui.input` dialog the subagent extension opens with a sentinel title. */
export type SubagentDialogRequest = Extract<RpcExtensionUIRequest, { method: 'input' }>

/** The subagent runtime's side of a session: it answers the subagent extension's
 * sentinel dialogs and learns when the session's Pi goes away. */
export interface SubagentHost {
  /** Never rejects. */
  answer(connection: SessionConnection, request: SubagentDialogRequest): Promise<RpcExtensionUIResponse>
  /** `ended` when the session never runs Pi again (an exit, a close or a stop);
   * otherwise an idle teardown, which a wake follows. */
  piStopped(connection: SessionConnection, ended: boolean): void
  /** The session's turn was asked to abort; Pi ends that turn's dialogs unannounced. */
  turnCancelled(connection: SessionConnection): void
  /** Pi reported a subagent result message, the one a delivered finish turns into. */
  resultReported(connection: SessionConnection): void
  /** A prompt or a self-started turn of the session ended; a finish held behind it may go now. */
  turnEnded(connection: SessionConnection): void
  /** Whether the session's client was sent a `subagent_update` for `sessionId`. */
  isAnnounced(connection: SessionConnection, sessionId: string): boolean
}

/** A started Pi subprocess and what a session is built from. */
export interface LaunchedPi {
  readonly piClient: PiClientLike
  readonly state: RpcSessionState
  readonly models: readonly ModelChoice[]
  readonly levels: readonly ThinkingLevelValue[]
  readonly commands: readonly AvailableCommand[]
  /** Whether Pi listed the prompt key command, which `commands` never advertises. */
  readonly promptKeyCommandListed: boolean
  /** Whether Pi listed the background bash kill command, which `commands` never advertises. */
  readonly bashKillCommandListed: boolean
  /** Whether Pi listed the turn start command, which `commands` never advertises. */
  readonly turnStartCommandListed: boolean
  readonly environment: LaunchEnvironment
  /** Whether Pi loaded the plan extension, which makes every `update_plan` call the adapter's. */
  readonly planTool: boolean
  /** The MCP servers Pi registered at startup, its only chance to. */
  readonly mcpServers: readonly McpServerSpec[]
}

/** Where a wake points Pi: the session's file once Pi has written one, else its
 * exact id, since Pi files a session only once its tree holds a message. */
export type RelaunchTarget =
  | { readonly kind: 'file'; readonly sessionFile: string; readonly sessionId: string }
  | { readonly kind: 'id'; readonly sessionId: string }

/** Launches a fresh subprocess for this session, wired to it like the first. */
export type Relaunch = (target: RelaunchTarget, mcpServers: readonly McpServerSpec[]) => Promise<LaunchedPi>

interface ConfigState {
  readonly models: readonly ModelChoice[]
  readonly levels: readonly ThinkingLevelValue[]
  readonly currentModel: { readonly provider: string; readonly id: string } | undefined
  readonly currentLevel: ThinkingLevelValue
  readonly options: SessionConfigOption[]
}

/** A prompt key command in flight, and whether Pi reported its entry stored. */
interface KeyRecord {
  readonly key: string
  readonly messageId: string
  readonly sessionId: string
  stored: boolean
}

/** A prompt waiting on a wake or a self-started turn: a cancel answers it
 * `cancelled`, a stop fails it. */
interface PromptWaiter {
  readonly cancel: () => void
  readonly fail: (error: Error) => void
}

/** The result of one `session/prompt`. `usage` is set only when a turn or
 * compaction ran and both stats reads held. */
export interface PromptOutcome {
  readonly stopReason: StopReason
  readonly usage: Usage | undefined
  /** The cursor before this prompt, once Pi stored it, for a client that handles cursors. */
  readonly promptCursorId?: string
}

const CANCELLED_OUTCOME: PromptOutcome = { stopReason: 'cancelled', usage: undefined }

/** How a prompt entered the session: `stored` as a user entry in Pi's tree, or
 * `unstored` when a built-in or an extension command consumed it without one. */
export type PromptInsertion = 'stored' | 'unstored'

/** Whoever sent a `steer`; the connection only hands it back. */
export type SteerOwner = object

/** Runs inline like `onUpdate`, so it must not throw. `steer` names the steer
 * whose queued message a stored user message is. */
export type UserMessageHook = (insertion: PromptInsertion, steer: SteerOwner | undefined) => void

/** A run Pi started with no `session/prompt`, as an extension can. `outcome`
 * rejects with the turn's error. */
export interface SelfStartedTurn {
  readonly sessionId: string
  readonly outcome: Promise<PromptOutcome>
}

/** Runs inline at the turn's `agent_start`, before any of its updates, so it must
 * not throw. A hook given to `reportUserMessages` there is told of each user
 * message the turn reports, with the steer it lands. */
export type SelfStartedTurnHook = (turn: SelfStartedTurn, reportUserMessages: (hook: UserMessageHook) => void) => void

/** Persistent per-session object, created at `session/new` and living until the
 * client closes it or the connection ends. It owns the single exhaustive router
 * over `JsonAgentSessionEvent`: session-level arms it handles itself; turn-scoped arms
 * it forwards to the active turn. Subscribing here once (rather than per turn)
 * keeps session-level updates that fire between turns from being lost. */
export class SessionConnection {
  private readonly sink: ClientSink
  private readonly clientSupportsNotices: boolean
  private readonly clientSupportsCursors: boolean
  /** Whether streamed chunks carry a `messageId`. */
  readonly chunkMessageIds: boolean
  /** Whether the client takes this session's subagents as ACP subagent sessions. */
  readonly exposesSubagents: boolean
  /** Whether each self-started turn is bracketed by `agentTurn` updates. */
  private readonly reportsAgentTurns: boolean
  /** Read at use, since a parent process can replace it while the session lives. */
  private readonly launchEnvironment: () => LaunchEnvironment
  private readonly relaunch: Relaunch
  readonly cwd: string
  private piClient: PiClientLike | null = null
  /** The launch env the attached subprocess was started with. */
  private launchedOn: LaunchEnvironment | null = null
  /** Whether the attached subprocess loaded the plan extension. */
  private planTool = false
  /** The MCP servers the session asks for; a wake starts Pi on them. */
  private mcpServers: readonly McpServerSpec[]
  private launchedMcpServers: readonly McpServerSpec[] = []
  private sessionId = ''
  private config: ConfigState | null = null
  /** The advertised commands as last read from Pi; resume and load re-announce them. */
  private commands: readonly AvailableCommand[] = []
  private promptKeyCommandListed = false
  private bashKillCommandListed = false
  private turnStartCommandListed = false
  /** Pi's name for the session, kept so a wake can give it back to a Pi that lost it. */
  private sessionName: string | undefined
  /** Which `set_*` may have applied before its follow-up re-read landed; when that
   * read fails the cache no longer reflects Pi, so the next change re-reads first. */
  private configStale: 'model' | 'level' | null = null
  /** The last config change asked for. Each runs after it, since a change's stale
   * mark, cached lists and re-read belong to it alone. */
  private lastConfigChange: Promise<unknown> = Promise.resolve()
  private activeTurn: TurnEventSink | null = null
  /** Set while a prompt's ack is out. A run that starts then may be one Pi started
   * itself, whose span opens ahead of what it sends, so from its `agent_start`
   * updates wait in order until the ack says whose run it is. */
  private promptAckPending = false
  private heldUpdates: SessionUpdate[] | undefined
  /** Turns send through the session, so a held prompt holds its turn's updates too. */
  private readonly turnSink: ClientSink = {
    update: (_sessionId, update) => {
      this.send(update)
      return Promise.resolve()
    },
    requestPermission: (params, cancellationSignal) => this.sink.requestPermission(params, cancellationSignal),
  }
  /** The self-started turn until its end-of-turn work is done; `done` never rejects. */
  private selfStartedTurn: { readonly turn: TurnHandler; readonly done: Promise<void> } | null = null
  private readonly selfStartedTurnListeners = new Set<(outcome: Promise<PromptOutcome>) => void>()
  private readonly backgroundHoldListeners = new Set<(holding: boolean) => void>()
  /** Background processes holding the session, each until its exit's grace ends. */
  private backgroundHolds = 0
  private readonly onSelfStartedTurn: SelfStartedTurnHook | undefined
  private readonly subagentHost: SubagentHost | undefined
  /** The subagents a tool call's end may name as `session` content: those the client was announced. */
  private readonly referableSubagents: ((sessionId: string) => boolean) | undefined
  private readonly adapterTitled: boolean
  /** Tool names the client allowed always. */
  private readonly grantedTools = new Set<string>()
  /** Set once the subprocess dies; a later request answers with this cause. */
  private exitError: Error | null = null
  /** Set by `close()`; a closed session is never used again, so every later
   * request is rejected rather than raced against the teardown. */
  private closing = false
  /** Set by `stop()`, the connection-close teardown. */
  private stopped = false
  private idleTimeoutMs: number | null = null
  private idleTimer: NodeJS.Timeout | null = null
  /** Prompts, config changes and replays in flight; idle teardown waits for none. */
  private busy = 0
  /** Prompts from their request to their answer, a wait for a wake or a turn included. */
  private prompts = 0
  /** From an idle teardown until a wake attaches a new subprocess. */
  private dormant = false
  /** The idle teardown's stop. A wake awaits it, since two Pi processes on one
   * file would interleave appends. */
  private teardown: Promise<void> | null = null
  private waking: Promise<PiClientLike> | null = null
  /** An exit the wake's own subprocess reported before the wake attached it. */
  private relaunchExit: Error | null = null
  private readonly promptWaiters = new Set<PromptWaiter>()
  /** True until this session gets a name; the first prompt derives one. */
  private needsTitle = false
  /** Pi's own file for this session, undefined when Pi persists nothing. */
  private sessionFile: string | undefined
  /** Pi's session cost total as of the last `usage_update`, the baseline of the
   * next update's turn cost. */
  private lastReportedCost: number | undefined
  /** The last anchorable entity this client was sent; a live prompt's cursor
   * lies after it. */
  private lastEntity: CursorEntity | undefined
  /** False until the first command snapshot goes out; a notice that arrives
   * before then waits in `pendingNotices`, since the client could not route it. */
  private announced = false
  private pendingNotices: SessionUpdate[] = []
  /** The user message Pi reported last, as Pi stores it. */
  private lastReportedUserMessage: unknown = undefined
  private readonly steerLedger = new SteerLedger<SteerOwner>()
  /** Key commands awaiting their ack; Pi reports a stored entry before it. */
  private readonly keyRecords = new Set<KeyRecord>()
  /** Its deltas go out through `emit`, the sink the turn sends through, so they
   * keep their place among the turn's own updates. */
  private readonly terminalLogs = new TerminalLogs({
    sessionId: () => this.sessionId,
    onData: (terminalId, text) => this.emit(terminalChunk(terminalId, text)),
  })
  private readonly turnTerminals: TurnTerminals = {
    attach: (toolCallId, logPath) => this.terminalLogs.attach(toolCallId, logPath),
    finish: (toolCallId, backgrounded) => this.finishTerminal(toolCallId, backgrounded),
  }
  /** Tool calls whose process moved to the background and has not exited, each
   * with its `holdBusy` release; each keeps its tailer, if its log could be opened. */
  private readonly backgroundTerminals = new Map<string, () => void>()
  /** Exit codes of processes that ended before their call's end reached the turn
   * (Pi can still be finalizing the call); the end then closes the terminal at once. */
  private readonly earlyExits = new Map<string, number | null>()
  /** Exits that arrived while a replay was read or sent; they follow its frames. */
  private heldExits: BashExit[] = []

  constructor(init: {
    sink: ClientSink
    cwd: string
    clientSupportsNotices: boolean
    clientSupportsCursors: boolean
    chunkMessageIds: boolean
    clientSupportsSubagents: boolean
    reportsAgentTurns: boolean
    launchEnvironment: () => LaunchEnvironment
    mcpServers: readonly McpServerSpec[]
    relaunch: Relaunch
    onSelfStartedTurn?: SelfStartedTurnHook | undefined
    subagentHost?: SubagentHost | undefined
    /** A subagent's session: the adapter names it whatever the client's setting,
     * since its stored name is how the subagent is found again by title. */
    adapterTitled?: boolean | undefined
  }) {
    this.sink = init.sink
    this.cwd = init.cwd
    this.clientSupportsNotices = init.clientSupportsNotices
    this.clientSupportsCursors = init.clientSupportsCursors
    this.chunkMessageIds = init.chunkMessageIds
    this.exposesSubagents = init.clientSupportsSubagents
    this.reportsAgentTurns = init.reportsAgentTurns
    this.launchEnvironment = init.launchEnvironment
    this.mcpServers = init.mcpServers
    this.relaunch = init.relaunch
    this.onSelfStartedTurn = init.onSelfStartedTurn
    const subagentHost = init.subagentHost
    this.subagentHost = subagentHost
    this.referableSubagents =
      init.clientSupportsSubagents && subagentHost !== undefined ? (sessionId) => subagentHost.isAnnounced(this, sessionId) : undefined
    this.adapterTitled = init.adapterTitled === true
  }

  attach(launched: LaunchedPi): void {
    const { state } = launched
    this.piClient = launched.piClient
    this.launchedOn = launched.environment
    this.planTool = launched.planTool
    this.launchedMcpServers = launched.mcpServers
    this.sessionId = state.sessionId
    this.config = this.buildConfig(state, launched.models, launched.levels)
    this.configStale = null
    this.commands = launched.commands
    this.promptKeyCommandListed = launched.promptKeyCommandListed
    this.bashKillCommandListed = launched.bashKillCommandListed
    this.turnStartCommandListed = launched.turnStartCommandListed
    this.sessionName = state.sessionName
    this.needsTitle = isUnnamed(state.sessionName)
    this.sessionFile = state.sessionFile
    this.steerLedger.reset()
  }

  /** Stops the subprocess once the session has been idle `ms`; the next prompt,
   * config change or load relaunches it. Only a registered session is armed: a
   * held warm spare has its own age cap. */
  enableIdleTeardown(ms: number): void {
    this.idleTimeoutMs = ms
    this.armIdleTimer()
  }

  get configOptions(): SessionConfigOption[] {
    return this.requireConfig().options
  }

  get dead(): Error | null {
    return this.exitError
  }

  /** Pi's id for the session; empty until the first launch attaches. */
  get id(): string {
    return this.sessionId
  }

  get clientSink(): ClientSink {
    return this.sink
  }

  /** Pi's own file for the session, undefined when Pi persists nothing. */
  get sessionFilePath(): string | undefined {
    return this.sessionFile
  }

  /** The current model, undefined until Pi resolves one. */
  get currentModel(): { readonly provider: string; readonly id: string } | undefined {
    return this.requireConfig().currentModel
  }

  /** A prompt, a built-in command or a self-started turn is live: Pi would queue
   * a message an extension sends now behind it. */
  get turnInFlight(): boolean {
    return this.activeTurn !== null || this.prompts > 0
  }

  /** When the live turn began, in Unix milliseconds. */
  get turnStartedAt(): number | undefined {
    return this.activeTurn instanceof TurnHandler ? this.activeTurn.startedAt : undefined
  }

  /** A tool call the active turn announced and has not ended. */
  announcedToolCall(toolCallId: string): AnnouncedToolCall | undefined {
    return this.activeTurn?.announcedToolCall(toolCallId)
  }

  /** Keeps the session busy, so neither idle teardown nor a stale launch env
   * stops its subprocess, until the returned release runs. */
  holdBusy(): () => void {
    this.clearIdleTimer()
    this.busy++
    let released = false
    return () => {
      if (released) return
      released = true
      this.busy--
      this.relaunchIfStale()
      this.armIdleTimer()
    }
  }

  /** Hands `listener` the outcome of each self-started turn as it starts, until the
   * returned stop runs. It runs inline at `agent_start`, so it must not throw. */
  watchSelfStartedTurns(listener: (outcome: Promise<PromptOutcome>) => void): () => void {
    this.selfStartedTurnListeners.add(listener)
    return () => this.selfStartedTurnListeners.delete(listener)
  }

  /** Tells `listener` when background processes start and stop holding the session,
   * an exit's agent-start grace included, until the returned stop runs. It must not throw. */
  watchBackgroundHold(listener: (holding: boolean) => void): () => void {
    this.backgroundHoldListeners.add(listener)
    return () => this.backgroundHoldListeners.delete(listener)
  }

  private holdForBackground(): () => void {
    const release = this.holdBusy()
    if (++this.backgroundHolds === 1) for (const listener of this.backgroundHoldListeners) listener(true)
    let released = false
    return () => {
      if (released) return
      released = true
      release()
      if (--this.backgroundHolds === 0) for (const listener of this.backgroundHoldListeners) listener(false)
    }
  }

  /** True from a teardown until a wake: Pi's queues went with the stopped subprocess. */
  get isDormant(): boolean {
    return this.dormant
  }

  get availableCommands(): AvailableCommand[] {
    return [...this.commands]
  }

  /** Pi's current name for the session, undefined while it has none. */
  get title(): string | undefined {
    return isUnnamed(this.sessionName) ? undefined : this.sessionName
  }

  /** True while the store's tail is a turn Pi is still appending: from its report
   * of the turn's user message until the turn settles. A built-in never counts,
   * since its writes each land whole. */
  get hasUnsettledTurnInStore(): boolean {
    return this.unsettledTurnInStore !== undefined
  }

  /** How the turn Pi is still appending began, which is where a fork cuts it. Pi
   * stores a self-started turn's triggering message before it reports it. */
  get unsettledTurnInStore(): UnsettledTurn | undefined {
    const turn = this.activeTurn
    if (!(turn instanceof TurnHandler) || turn.isSettled) return undefined
    if (turn !== this.selfStartedTurn?.turn) return turn.reportedUserMessage ? 'prompted' : undefined
    return turn.reportedUserMessage || turn.reportedCustomMessage ? 'self_started' : undefined
  }

  /** Sends the command snapshot after `session/new` has returned. It is deferred
   * a macrotask because the SDK client only attaches its session-update queue
   * inside the `session/new` response callback (bindings.js SessionUpdateRouter), so an
   * update sent before that response lands is dropped for an unknown session.
   * Notices held back during setup follow it, in arrival order. */
  announceCommands(): void {
    setTimeout(() => {
      if (this.exitError || this.closing) return
      void this.sink
        .update(this.sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [...this.commands] })
        .catch((error: unknown) => {
          console.error(`[${AGENT_NAME}] [${this.sessionId}] failed to send available_commands_update: ${asMessage(error)}`)
        })
      this.announced = true
      const notices = this.pendingNotices
      this.pendingNotices = []
      for (const notice of notices) this.emit(notice)
    }, 0)
  }

  /** Replays the stored transcript for `session/load`. ACP puts the history
   * before the response, so unlike `emit` these are awaited in order rather than
   * fired and forgotten, and a failure fails the load. */
  async replayHistory(subagents?: (messages: readonly ReplayMessage[]) => Promise<SubagentReplay>): Promise<void> {
    await this.whileBusy(() =>
      this.holdingTerminals(async (hold) => {
        const frames = await this.readHistory(false, subagents, hold)
        // The replay rebuilds what the client holds, so its anchors start over.
        this.lastEntity = undefined
        for (const { sessionId, update } of frames) {
          if (sessionId === this.sessionId) this.track(update)
          await this.sink.update(sessionId, update)
        }
      }),
    )
  }

  /** The stored transcript as the frames a replay of it sends, for a caller
   * that sends them itself, with the tool calls still running, whose ends the
   * live turn reports. Wakes a dormant session. The caller holds live frames
   * until it has sent these, so terminals are held only while they are read. */
  async historyFrames(subagents?: (messages: readonly ReplayMessage[]) => Promise<SubagentReplay>): Promise<ReplayFrame[]> {
    return await this.whileBusy(() => this.holdingTerminals((hold) => this.readHistory(true, subagents, hold)))
  }

  /** Holds this session's terminals, and those `work` hands to `hold`, until it ends. */
  private async holdingTerminals<T>(work: (hold: (release: () => void) => void) => Promise<T>): Promise<T> {
    const releases = [this.holdTerminals()]
    try {
      return await work((release) => releases.push(release))
    } finally {
      for (const release of releases) release()
    }
  }

  /** Pauses live terminal output and exits until the returned release: a replay
   * reads each running terminal's log only up to what its tailer sent, so the
   * rest must follow the replay out. */
  holdTerminals(): () => void {
    this.terminalLogs.pause()
    let released = false
    return () => {
      if (released) return
      released = true
      this.terminalLogs.resume()
      if (this.terminalLogs.paused) return
      const held = this.heldExits
      this.heldExits = []
      for (const exit of held) this.applyExit(exit)
    }
  }

  /** How a replay reads this session's logs and ends its backgrounded calls,
   * taken under `holdTerminals`. Exit entries on any branch count; a terminal
   * still tracked has its exit held, which ends it after the replay. */
  replayShell(entries: readonly SessionFileEntry[]): ReplayShell {
    const exits = new Map<string, number | null>()
    for (const entry of entries) {
      const exit = this.readBashExitEntry(entry)
      if (exit !== undefined && !this.backgroundTerminals.has(exit.toolCallId)) exits.set(exit.toolCallId, exit.exitCode)
    }
    const terminalReplay = this.launchEnvironment().terminalReplay
    return {
      readLog: (path) => readLogForReplay(path, terminalReplay, this.sessionId, this.terminalLogs.sentBytes(path)),
      exits,
      running: new Set(this.backgroundTerminals.keys()),
    }
  }

  private async readHistory(
    withRunningToolCalls: boolean,
    subagents: ((messages: readonly ReplayMessage[]) => Promise<SubagentReplay>) | undefined,
    hold: (release: () => void) => void,
  ): Promise<ReplayFrame[]> {
    const client = await this.awakeClient()
    const history = await client.request({ type: 'get_messages' })
    // Taken as the history lands: Pi answers after the events that wrote it.
    const running = withRunningToolCalls ? this.runningToolCallIds() : undefined
    const messages = history.data.messages
    const backgrounded = holdsBackgroundedShellResult(messages) || this.backgroundTerminals.size > 0
    const tree = this.chunkMessageIds || backgrounded ? (await client.request({ type: 'get_entries' })).data : undefined
    const ids: ReplayIds | undefined =
      this.chunkMessageIds && tree !== undefined ? { userEntryId: branchUserEntryMatcher(tree.entries, tree.leafId), mintMessageId: uuidv7 } : undefined
    const entries = backgrounded ? (tree?.entries ?? []) : []
    const shell = this.replayShell(entries)
    let frames: ReplayFrame[]
    if (subagents === undefined) {
      frames = replayUpdates(messages, this.cwd, ids, running, shell).map((update) => ({ sessionId: this.sessionId, update }))
    } else {
      const replay = await subagents(messages)
      hold(replay.release)
      frames = replayFrames(messages, this.cwd, replay, ids, running, shell)
    }
    return [...frames, ...this.cutTerminalFrames(frames, entries, shell)]
  }

  /** A compaction can cut a running terminal's call from the history; it is replayed
   * from the store after the rest, so the client can still see and cancel it. A
   * subagent's replay reads its whole stored branch, which no compaction cuts. */
  private cutTerminalFrames(frames: readonly ReplayFrame[], entries: readonly StoredEntry[], shell: ReplayShell): ReplayFrame[] {
    const replayed = new Set(
      frames.flatMap(({ sessionId, update }) => (sessionId === this.sessionId && update.sessionUpdate === 'tool_call' ? [update.toolCallId] : [])),
    )
    const cut = new Set([...shell.running].filter((toolCallId) => !replayed.has(toolCallId)))
    if (cut.size === 0) return []
    return replayUpdates(storedCalls(entries, cut), this.cwd, undefined, undefined, shell).map((update) => ({ sessionId: this.sessionId, update }))
  }

  /** The tool calls of the live turn that have not ended. */
  runningToolCallIds(): ReadonlySet<string> {
    return this.activeTurn instanceof TurnHandler ? this.activeTurn.runningToolCallIds() : new Set()
  }

  private track(update: SessionUpdate): void {
    // Always a fresh object, so identity tells whether a turn reported any entity.
    this.lastEntity = cursorEntityOf(update) ?? this.lastEntity
  }

  async applyConfigOption(configId: string, value: string): Promise<SessionConfigOption[]> {
    return await this.whileBusy(async () => {
      const apply = () => this.applyConfigOptionAwake(configId, value)
      // A failed change is its own caller's to report, and the next still runs.
      const change = this.lastConfigChange.then(apply, apply)
      this.lastConfigChange = change
      return await change
    })
  }

  private async applyConfigOptionAwake(configId: string, value: string): Promise<SessionConfigOption[]> {
    const client = await this.awakeClient()
    if (this.configStale) await this.refresh(client)
    const config = this.requireConfig()

    if (configId === CONFIG_ID_MODEL) {
      const selection = resolveModelSelection(value, config.models)
      if (selection === undefined) throw invalidParams(`no model matches "${value}"`)
      // The set may apply even if the re-read fails, so the cache is marked
      // stale until the rebuild confirms the new current values.
      this.configStale = 'model'
      await client.request({ type: 'set_model', provider: selection.provider, modelId: selection.modelId })
      // Levels are per-model, so both are re-read after a model switch.
      const [levels, state] = await Promise.all([
        client.request({ type: 'get_available_thinking_levels' }),
        client.request({ type: 'get_state' }),
      ])
      this.config = this.buildConfig(state.data, config.models, levels.data.levels)
      this.configStale = null
      return this.config.options
    }

    if (configId === CONFIG_ID_THOUGHT_LEVEL) {
      const level = config.levels.find((candidate) => candidate === value)
      if (level === undefined) throw invalidParams(`no thinking level matches "${value}"`)
      this.configStale = 'level'
      await client.request({ type: 'set_thinking_level', level })
      const state = await client.request({ type: 'get_state' })
      this.config = this.buildConfig(state.data, config.models, config.levels)
      this.configStale = null
      return this.config.options
    }

    throw invalidParams(`unknown config option "${configId}"`)
  }

  /** Re-reads the whole option set for a warm spare as it is taken: Pi refreshes
   * its model catalog in the background after startup, so the list read at
   * build time can be stale. */
  async refreshConfig(): Promise<SessionConfigOption[]> {
    await this.refresh(this.requireClient())
    return this.requireConfig().options
  }

  /** Rebuilds the cache from a full fresh read, recovering from a set whose
   * follow-up re-read failed. */
  private async refresh(client: PiClientLike): Promise<void> {
    const [models, levels, state] = await Promise.all([
      client.request({ type: 'get_available_models' }),
      client.request({ type: 'get_available_thinking_levels' }),
      client.request({ type: 'get_state' }),
    ])
    const modelChoices = toModelChoices(models.data.models, this.launchEnvironment().hiddenProviders)
    this.config = this.buildConfig(state.data, modelChoices, levels.data.levels)
    this.configStale = null
  }

  routeEvent(event: JsonAgentSessionEvent): void {
    // Until a wake attaches, events are its restore `set_*` echoes (an id wake's
    // `set_model` passes through Pi's default level); the wake reports the outcome.
    if (this.dormant) return
    switch (event.type) {
      // Session-level arms handled here, not by the turn (they can fire between
      // turns, which is why the router — not a per-turn handler — subscribes).
      case 'session_info_changed':
        this.handleSessionInfoChanged(event)
        return
      case 'thinking_level_changed':
        this.handleThinkingLevelChanged(event)
        return
      case 'queue_update':
        if (this.steerLedger.update(event.steering, event.followUp) === 'unexplained') {
          console.error(`[${AGENT_NAME}] [${this.sessionId}] steer ledger: no append, landing or clear explains Pi's queue update; its ACP steers are taken as lost`)
        }
        return
      case 'entry_appended':
        if (this.keyRecords.size > 0) this.noteAppendedEntry(event.entry)
        this.endBackgroundTerminal(event.entry)
        return
      case 'message_start':
        // Pi takes a queued message off its queue just before this frame.
        if ('role' in event.message && event.message.role === 'user') this.steerLedger.userMessageStarted()
        this.activeTurn?.handleEvent(event)
        return
      case 'message_end':
        if ('role' in event.message && event.message.role === 'custom' && event.message.customType === SUBAGENT_RESULT_MESSAGE_TYPE) {
          this.subagentHost?.resultReported(this)
        }
        this.activeTurn?.handleEvent(event)
        return
      case 'agent_start':
        if (this.canServeSelfStartedTurn) {
          this.serveSelfStartedTurn(event)
          return
        }
        if (this.promptAckPending) this.heldUpdates ??= []
        this.activeTurn?.handleEvent(event)
        return
      // Turn-scoped arms forwarded to the active turn (§2 batch C).
      case 'agent_end':
      case 'agent_settled':
      case 'turn_start':
      case 'turn_end':
      case 'message_update':
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end':
      case 'compaction_start':
      case 'compaction_end':
      case 'auto_retry_start':
      case 'auto_retry_end':
      case 'summarization_retry_scheduled':
      case 'summarization_retry_attempt_start':
      case 'summarization_retry_finished':
      case 'bash_execution_update':
        this.activeTurn?.handleEvent(event)
        return
    }
    // tsc enforces the switch is exhaustive: a Pi bump that adds an event type
    // stops compiling here. At runtime this runs inside the transport's stdout
    // handler, so it logs and drops rather than throwing (a throw would escape
    // to an uncaughtException and take down every session), and no caller is
    // waiting on an event the way one waits on an extension_ui_request.
    const unhandled: never = event
    console.error(`[${AGENT_NAME}] [${this.sessionId}] dropping unrecognized Pi session event: ${JSON.stringify(unhandled)}`)
  }

  private handleSessionInfoChanged(event: Extract<JsonAgentSessionEvent, { type: 'session_info_changed' }>): void {
    if (typeof event.name !== 'string') return
    this.sessionName = event.name
    this.needsTitle = isUnnamed(event.name)
    this.emit(sessionInfoUpdate(event.name))
  }

  /** Rebuilds the option set with the new level (no round-trip; the current model
   * is cached) and pushes the full set. A client-initiated level set already
   * returned the same set, so the client tolerates this idempotent echo. A model
   * switch that moves the level goes unannounced: the cached model is the outgoing
   * one until the switch's re-read, whose answer carries the fresh set. */
  private handleThinkingLevelChanged(event: Extract<JsonAgentSessionEvent, { type: 'thinking_level_changed' }>): void {
    const config = this.config
    if (config === null || this.configStale === 'model') return
    const options = buildConfigOptions({
      models: config.models,
      currentModel: config.currentModel,
      levels: config.levels,
      currentLevel: event.level,
      providerModels: this.launchEnvironment().providerModels,
    })
    this.config = { ...config, currentLevel: event.level, options }
    this.emit(configOptionUpdate(options))
  }

  private emit(update: SessionUpdate): void {
    if (this.exitError || this.closing) return
    this.send(update)
  }

  private send(update: SessionUpdate): void {
    if (this.heldUpdates === undefined) this.deliver(update)
    else this.heldUpdates.push(update)
  }

  private releaseUpdates(): void {
    const held = this.heldUpdates ?? []
    this.promptAckPending = false
    this.heldUpdates = undefined
    for (const update of held) this.deliver(update)
  }

  private deliver(update: SessionUpdate): void {
    this.track(update)
    void this.sink
      .update(this.sessionId, update)
      .catch((error: unknown) => {
        console.error(`[${AGENT_NAME}] [${this.sessionId}] failed to send ${update.sessionUpdate}: ${asMessage(error)}`)
      })
  }

  /** A foreground call's log is complete on disk by its end. A backgrounded one
   * keeps being written, so its tailer runs on until the exit entry. */
  private finishTerminal(toolCallId: string, backgrounded: boolean): TerminalFinish {
    const earlyExit = this.earlyExits.get(toolCallId)
    this.earlyExits.delete(toolCallId)
    if (!backgrounded) return { streamed: this.terminalLogs.end(toolCallId) }
    if (earlyExit !== undefined) return { streamed: this.terminalLogs.end(toolCallId), exit: terminalExited(toolCallId, earlyExit) }
    this.backgroundTerminals.set(toolCallId, this.holdForBackground())
    return { streamed: this.terminalLogs.drain(toolCallId) }
  }

  private endBackgroundTerminal(entry: SessionFileEntry): void {
    const exit = this.readBashExitEntry(entry)
    if (exit === undefined) return
    if (this.terminalLogs.paused) this.heldExits.push(exit)
    else this.applyExit(exit)
  }

  /** The extension writes the exit entry once the log is finished, so the end sends all of it. */
  private applyExit(exit: BashExit): void {
    const release = this.backgroundTerminals.get(exit.toolCallId)
    if (release === undefined) {
      if (this.activeTurn?.announcedToolCall(exit.toolCallId) !== undefined) this.earlyExits.set(exit.toolCallId, exit.exitCode)
      return
    }
    this.backgroundTerminals.delete(exit.toolCallId)
    this.terminalLogs.end(exit.toolCallId)
    this.emit(terminalExited(exit.toolCallId, exit.exitCode))
    // On an idle Pi the exit message starts a run right after its entry; the hold
    // outlasts the exit by the agent-start grace, so that run takes it over first.
    setTimeout(release, AGENT_START_GRACE_MS).unref()
  }

  /** An early exit is kept only while its call can still end in the turn. */
  private endTurn(): void {
    this.activeTurn = null
    this.earlyExits.clear()
  }

  /** Forgets the background terminals and their holds once the session is ending. */
  private dropBackgroundTerminals(): void {
    const releases = [...this.backgroundTerminals.values()]
    this.backgroundTerminals.clear()
    this.earlyExits.clear()
    this.heldExits = []
    for (const release of releases) release()
  }

  /** The exit a background bash exit entry records; any other entry, or a malformed one (logged), has none. */
  private readBashExitEntry(entry: SessionFileEntry): BashExit | undefined {
    if (entry.type !== SESSION_ENTRY_TYPE_CUSTOM || entry.customType !== BASH_EXIT_CUSTOM_TYPE) return undefined
    const exit = readBashExit(entry.data)
    if (exit === undefined) console.error(terminalLogLine(this.sessionId, `ignoring a malformed exit entry: ${JSON.stringify(entry.data)}`))
    return exit
  }

  /** Wakes a dormant session first. A cancel, the prompt's abort signal or a
   * close during the wake answers `cancelled` without sending the prompt; the
   * turn checks run only once the wake lands, so two prompts racing one wake
   * cannot both start a turn. */
  async runPrompt(
    prompt: FlattenedPrompt,
    signal: AbortSignal,
    onUserMessage?: UserMessageHook,
  ): Promise<PromptOutcome> {
    this.prompts++
    try {
      return await this.whileBusy(async () => {
        if (this.dormant && (signal.aborted || !(await this.awaitWaiter(signal, this.ensureAwake())))) return CANCELLED_OUTCOME
        return await this.runLivePrompt(prompt, signal, onUserMessage)
      })
    } finally {
      this.prompts--
      this.subagentHost?.turnEnded(this)
    }
  }

  /** Runs one turn: register the turn BEFORE sending the prompt, because the ack
   * and a synchronously-dispatched `agent_start` can arrive in one stdout chunk,
   * ahead of the `await request` continuation — subscribing after would miss it.
   * Both cancel paths (`session/cancel` and the prompt's own `$/cancel_request`
   * abort signal) converge on `cancel()`. */
  private async runLivePrompt(
    prompt: FlattenedPrompt,
    signal: AbortSignal,
    onUserMessage: UserMessageHook | undefined,
  ): Promise<PromptOutcome> {
    let client = this.liveClient()
    // A cancel, the prompt's abort signal or a close during the wait answers
    // `cancelled` unsent; another self-started turn can start in one's usage read.
    while (this.selfStartedTurn !== null) {
      if (signal.aborted || !(await this.awaitWaiter(signal, this.selfStartedTurn.done))) return CANCELLED_OUTCOME
      client = this.liveClient()
    }
    if (this.activeTurn !== null) {
      throw new acp.RequestError(JSONRPC_INVALID_REQUEST, 'a turn is already in progress for this session')
    }
    // Already cancelled before anything was sent: no turn runs, nothing to abort.
    if (signal.aborted) return CANCELLED_OUTCOME
    // Checked before anything reaches Pi, so a built-in shadows a same-named
    // extension command the way it does in Pi's own TUI.
    const builtin = parseBuiltinCommand(prompt.message)
    if (builtin !== undefined) return await this.runBuiltinCommand(client, builtin, signal, onUserMessage)

    // Read before the turn's own output moves it: the prompt lies after this entity.
    const entityBeforePrompt = this.lastEntity
    let userMessageHook = onUserMessage
    let handedOver = false
    const turn = new TurnHandler({
      sink: this.turnSink,
      sessionId: this.sessionId,
      cwd: this.cwd,
      requestAbort: () => this.requestAbort(),
      mintMessageId: this.chunkMessageIds ? uuidv7 : undefined,
      sessionReferences: this.referableSubagents,
      terminals: this.turnTerminals,
      planTool: this.planTool,
      onUserMessage: (message) => {
        this.lastReportedUserMessage = message
        userMessageHook?.('stored', this.steerLedger.takeLanded())
      },
    })
    this.activeTurn = turn
    const onAbort = (): void => this.cancel()
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const before = this.readSessionTotals(client)
      // Pi writes a prompt's own `started` ack ahead of its run, so a run this turn
      // took up before any other answer is one Pi started itself. This turn serves
      // it on, keeping the tool calls it announced, and stops reporting to the prompt.
      const handOver = (): boolean => {
        if (!turn.startedTurn || turn.isSettled || this.activeTurn !== turn) return false
        handedOver = true
        userMessageHook = undefined
        this.serveAsSelfStarted(client, turn, before, (hook) => {
          userMessageHook = hook
        })
        return true
      }
      this.promptAckPending = true
      try {
        if (prompt.turnStartedAt !== undefined && this.turnStartCommandListed) {
          const message = `${COMMAND_PREFIX}${TURN_START_COMMAND}${COMMAND_ARG_SEPARATOR}${prompt.turnStartedAt}`
          await client.request({ type: 'prompt', message })
        }
        // The ack returns only after preflight (which can run a compaction), so it
        // gets a far more generous bound than a metadata round-trip. Its
        // disposition says whether a run started or an extension command handled
        // the prompt without one.
        const ack = await client.request(
          { type: 'prompt', message: prompt.message, images: prompt.images },
          { timeoutMs: PROMPT_ACK_TIMEOUT_MS },
        )
        // Before `acknowledge`, which settles a handled turn at once.
        if (ack.data.disposition === 'handled') {
          onUserMessage?.('unstored', undefined)
          // An extension command can trigger a run whose `agent_start` beat this ack.
          if (handOver()) return { stopReason: turn.isCancelled ? 'cancelled' : 'end_turn', usage: undefined }
        }
        this.releaseUpdates()
        turn.acknowledge(ack.data.disposition)
      } catch (ackFailure) {
        // A close during preflight rejects the in-flight ack through the
        // transport. The turn was abandoned in the same breath, so it already
        // holds `cancelled`; reporting the teardown as a prompt failure would
        // turn the client's own close into an error.
        if (!this.closing) {
          // Pi refuses a prompt while a run of its own is active; that run is served to its end.
          handOver()
          throw ackFailure
        }
      }
      const reason = await turn.settled
      // Nothing left to name or meter on a session whose subprocess is stopping,
      // nor on a prompt an extension command handled without running a turn:
      // its text is the command line, not a title, and no tokens were spent.
      if (this.closing || !turn.startedTurn) return { stopReason: reason, usage: undefined }
      await this.maybeSetTitle(client, prompt.firstText)
      const usage = await this.reportEndOfTurnUsage(client, await before)
      // Only a reported user message is in Pi's tree; before that report the last
      // user entry is the previous prompt's.
      const entryId = turn.reportedUserMessage ? await this.promptEntryId() : undefined
      if (entryId === undefined) return { stopReason: reason, usage }
      // v1 never reports a prompt to its sender, hence the anchor after the entity before it.
      if (entityBeforePrompt !== undefined) this.emit(forkCursorUpdate(entryId, entityBeforePrompt, 'after'))
      return { stopReason: reason, usage, promptCursorId: cursorIdForEntry(entryId) }
    } finally {
      this.releaseUpdates()
      signal.removeEventListener('abort', onAbort)
      // A self-started turn can have taken over once this one settled, or this one become it.
      if (this.activeTurn === turn && !handedOver) this.endTurn()
      // A prompt Pi stored whose turn showed the client nothing now lies after
      // that entity, unseen, so the entity no longer marks where the next begins.
      if (turn.reportedUserMessage && this.lastEntity === entityBeforePrompt) this.lastEntity = undefined
    }
  }

  /** Runs one of Pi's TUI built-ins through its RPC equivalent. It holds the
   * session like a turn does, but Pi appends no user entry for it, so nothing is
   * titled or recorded. */
  private async runBuiltinCommand(
    client: PiClientLike,
    command: BuiltinCommand,
    signal: AbortSignal,
    onUserMessage: UserMessageHook | undefined,
  ): Promise<PromptOutcome> {
    const run = new BuiltinCommandRun()
    this.activeTurn = run
    const onAbort = (): void => this.cancel()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      onUserMessage?.('unstored', undefined)
      run.track(this.executeBuiltinCommand(client, command, run))
      const stopReason = await run.settled
      return { stopReason, usage: run.usage }
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (this.activeTurn === run) this.activeTurn = null
    }
  }

  /** No turn is live, or only a prompted one that settled and awaits its title
   * and usage reads; Pi starts a run then when an extension triggers one. */
  private get canServeSelfStartedTurn(): boolean {
    const turn = this.activeTurn
    const idle = turn === null || (turn instanceof TurnHandler && turn.isSettled)
    return idle && this.piClient !== null && !this.closing && !this.stopped && this.exitError === null
  }

  /** Serves a run Pi started with no prompt like a prompted turn, minus what
   * needs prompt text: no title and no cursor. Called from the stdout handler,
   * so nothing here may throw. */
  private serveSelfStartedTurn(start: Extract<JsonAgentSessionEvent, { type: 'agent_start' }>): void {
    const client = this.requireClient()
    let onUserMessage: UserMessageHook | undefined
    const turn = new TurnHandler({
      sink: this.turnSink,
      sessionId: this.sessionId,
      cwd: this.cwd,
      requestAbort: () => this.requestAbort(),
      mintMessageId: this.chunkMessageIds ? uuidv7 : undefined,
      sessionReferences: this.referableSubagents,
      terminals: this.turnTerminals,
      planTool: this.planTool,
      onUserMessage: (message) => {
        this.lastReportedUserMessage = message
        onUserMessage?.('stored', this.steerLedger.takeLanded())
      },
    })
    this.activeTurn = turn
    this.serveAsSelfStarted(client, turn, this.readSessionTotals(client), (hook) => {
      onUserMessage = hook
    })
    // Marks the turn started, as it does a prompted one; no prompt ack arms a start timer.
    turn.handleEvent(start)
  }

  private serveAsSelfStarted(
    client: PiClientLike,
    turn: TurnHandler,
    before: Promise<SessionTotals | undefined>,
    reportUserMessages: (hook: UserMessageHook) => void,
  ): void {
    this.reportAgentTurn('running')
    const outcome = this.whileBusy(async (): Promise<PromptOutcome> => {
      try {
        const stopReason = await turn.settled
        if (this.closing) return { stopReason, usage: undefined }
        return { stopReason, usage: await this.reportEndOfTurnUsage(client, await before) }
      } finally {
        if (this.activeTurn === turn) this.endTurn()
        if (this.selfStartedTurn?.turn === turn) this.selfStartedTurn = null
        this.reportAgentTurn('ended')
        this.subagentHost?.turnEnded(this)
      }
    })
    outcome.catch((error: unknown) => this.reportSelfStartedTurnFailure(error))
    this.selfStartedTurn = { turn, done: outcome.then(() => undefined, () => undefined) }
    this.onSelfStartedTurn?.({ sessionId: this.sessionId, outcome }, reportUserMessages)
    for (const listener of this.selfStartedTurnListeners) listener(outcome)
  }

  /** Sent past Pi's exit, which silences `emit`: the client must still see the span
   * close. Also past a held prompt's updates, which are the handed-over run's own. */
  private reportAgentTurn(state: AgentTurnState): void {
    if (!this.reportsAgentTurns || this.closing || this.stopped) return
    this.deliver(agentTurnUpdate(state))
  }

  private reportSelfStartedTurnFailure(error: unknown): void {
    const message = asMessage(error)
    console.error(selfStartedTurnFailedLogLine(this.sessionId, message))
    // A stop means the client connection is gone.
    if (!this.clientSupportsNotices || this.stopped) return
    const notice: SessionUpdate = { sessionUpdate: 'notice', severity: SELF_STARTED_TURN_NOTICE_SEVERITY, title: message }
    // `emit` goes quiet once Pi exits, the failure the client most needs to hear of.
    if (this.exitError !== null && this.announced && !this.closing) this.send(notice)
    else this.sendNotice(notice)
  }

  private async executeBuiltinCommand(
    client: PiClientLike,
    command: BuiltinCommand,
    run: BuiltinCommandRun,
  ): Promise<Usage | undefined> {
    switch (command.kind) {
      case BUILTIN_COMMAND_COMPACT: {
        const { customInstructions } = command
        const before = this.readSessionTotals(client)
        let compaction
        try {
          compaction = await client.request(
            { type: 'compact', ...(customInstructions === undefined ? {} : { customInstructions }) },
            { timeoutMs: COMPACT_TIMEOUT_MS },
          )
        } catch (error) {
          // Pi refuses before it writes anything, so the session carries on unchanged.
          if (!(error instanceof PiRpcError) || run.isCancelled) throw error
          const reason = error.piMessage
          this.emitAgentText(reason === PI_COMPACTION_CANCELLED ? reason : builtinTextCompactionFailed(reason))
          return undefined
        }
        this.emitAgentText(builtinTextCompacted(compaction.data.tokensBefore.toLocaleString()))
        return await this.reportEndOfTurnUsage(client, await before)
      }
      case BUILTIN_COMMAND_NAME: {
        if (command.name === '') {
          const state = await client.request({ type: 'get_state' })
          const current = state.data.sessionName
          this.emitAgentText(current ? builtinTextName(current) : BUILTIN_TEXT_NAME_USAGE)
          return undefined
        }
        await client.request({ type: 'set_session_name', name: command.name })
        this.needsTitle = false
        // Pi normalizes the name it stores (a newline becomes a space), so the
        // reply reads back what it kept.
        const stored = (await client.request({ type: 'get_state' })).data.sessionName
        this.sessionName = stored
        const set = builtinTextNameSet(stored ?? command.name)
        this.emitAgentText(
          stored === command.name ? set : `${builtinTextNameNormalized(command.name, stored)}${BUILTIN_TEXT_PARAGRAPH_BREAK}${set}`,
        )
        return undefined
      }
      case BUILTIN_COMMAND_SESSION: {
        const [stats, state] = await Promise.all([
          client.request({ type: 'get_session_stats' }),
          client.request({ type: 'get_state' }),
        ])
        this.emitAgentText(formatSessionInfo(stats.data, state.data.sessionName))
        return undefined
      }
    }
  }

  private emitAgentText(text: string): void {
    this.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  }

  /** Pi's session token and cost totals, read just before the command that runs a
   * turn, with no await in between: Pi answers in arrival order, so the read
   * predates the turn, and a cancel cannot slip in before that command is sent. */
  private readSessionTotals(client: PiClientLike): Promise<SessionTotals | undefined> {
    return client.request({ type: 'get_session_stats' }).then(
      (stats) => ({ tokens: stats.data.tokens, cost: stats.data.cost }),
      (error: unknown) => {
        console.error(`[${AGENT_NAME}] [${this.sessionId}] failed to read session totals before the turn: ${asMessage(error)}`)
        return undefined
      },
    )
  }

  /** Synthesizes `usage_update` from the authoritative post-turn context stats,
   * with the cost spent since the last update when the session total rose, and
   * returns the turn's token usage. Best-effort: usage never fails a turn, and
   * `null` context tokens (right after a compaction, before the next response)
   * skip the update, whose cost the next update carries, as it does a failed read's. */
  private async reportEndOfTurnUsage(client: PiClientLike, before: SessionTotals | undefined): Promise<Usage | undefined> {
    this.lastReportedCost ??= before?.cost
    try {
      const stats = await client.request({ type: 'get_session_stats' })
      const context = stats.data.contextUsage
      if (context !== undefined && context.tokens !== null) {
        const turnCost = this.lastReportedCost === undefined ? undefined : stats.data.cost - this.lastReportedCost
        const reportedTurnCost = turnCost !== undefined && Number.isFinite(turnCost) && turnCost > 0 ? turnCost : undefined
        this.emit(usageUpdate(context.tokens, context.contextWindow, stats.data.cost, reportedTurnCost))
        this.lastReportedCost = stats.data.cost
      }
      return before === undefined ? undefined : turnUsage(before.tokens, stats.data.tokens)
    } catch (error) {
      console.error(`[${AGENT_NAME}] [${this.sessionId}] failed to report end-of-turn usage: ${asMessage(error)}`)
      return undefined
    }
  }

  /** The Pi entry id of the prompt this turn just ran, for a client that handles
   * cursors. Called once Pi has reported the turn's user message, which it
   * appends before the report reaches stdout, so the prompt is the last user
   * message on the branch. A failure costs the cursor, never the turn. */
  private async promptEntryId(): Promise<string | undefined> {
    if (!this.clientSupportsCursors || this.sessionFile === undefined) return undefined
    try {
      return await this.lastUserEntryId()
    } catch (error) {
      console.error(`[${AGENT_NAME}] [${this.sessionId}] failed to resolve the prompt's cursor: ${asMessage(error)}`)
      return undefined
    }
  }

  /** The id of the last user message entry on Pi's current branch. */
  private async lastUserEntryId(): Promise<string> {
    const tree = (await this.requireClient().request({ type: 'get_entries' })).data
    const entryId = branchUserEntryIds(tree.entries, tree.leafId).at(-1)
    if (entryId === undefined) throw new Error('the session tree holds no user message entry')
    return entryId
  }

  /** The id of the one entry on Pi's branch storing exactly the user message Pi
   * reported last as of this call. */
  async reportedUserEntryId(): Promise<string> {
    const message = this.lastReportedUserMessage
    const tree = (await this.requireClient().request({ type: 'get_entries' })).data
    const entryId = branchUserEntryMatcher(tree.entries, tree.leafId)(message)
    if (entryId === undefined) {
      throw new Error("user entry id read: no single entry on Pi's branch stores the user message Pi reported last")
    }
    return entryId
  }

  /** Stores a prompt key with its user message entry through the prompt key
   * extension's command, which Pi runs at once, mid-turn too. A Pi without the
   * command would take it as a user prompt, so it is never sent one. Pi answers
   * a handler that threw `handled` too, so only the entry's report proves it stored. */
  async recordPromptKey(key: string, messageId: string): Promise<void> {
    if (!this.promptKeyCommandListed) {
      throw new Error('prompt key record: Pi did not list the key command, so the prompt key extension is not loaded')
    }
    const record: KeyRecord = { key, messageId, sessionId: this.sessionId, stored: false }
    const message = `${COMMAND_PREFIX}${PROMPT_KEY_COMMAND}${COMMAND_ARG_SEPARATOR}${JSON.stringify({ key, messageId, sessionId: record.sessionId })}`
    const ack = await this.whileBusy(async () => {
      const client = this.liveClient()
      this.keyRecords.add(record)
      try {
        return await client.request({ type: 'prompt', message })
      } finally {
        this.keyRecords.delete(record)
      }
    })
    if (ack.data.disposition !== 'handled') {
      throw new Error(`prompt key record: Pi answered the key command "${ack.data.disposition}", so the prompt key extension is not loaded`)
    }
    if (!record.stored) throw new Error('prompt key record: Pi ran the key command without storing its entry')
  }

  /** True while the process runs; a tracked terminal also holds Pi from an idle teardown. */
  runsBackgroundTerminal(toolCallId: string): boolean {
    return this.backgroundTerminals.has(toolCallId)
  }

  /** Asks the background bash extension to stop a background process, mid-turn
   * too; its exit entry later ends the terminal. Like the key command, it is
   * never sent to a Pi that did not list it, which would take it as a prompt. */
  async killBackgroundTerminal(toolCallId: string): Promise<void> {
    if (!this.bashKillCommandListed) {
      throw new Error('background terminal kill: Pi did not list the kill command, so the background bash extension is not loaded')
    }
    const message = `${COMMAND_PREFIX}${BASH_KILL_COMMAND}${COMMAND_ARG_SEPARATOR}${JSON.stringify({ toolCallId })}`
    const ack = await this.whileBusy(() => this.liveClient().request({ type: 'prompt', message }))
    if (ack.data.disposition !== 'handled') {
      throw new Error(`background terminal kill: Pi answered the kill command "${ack.data.disposition}"`)
    }
  }

  /** Marks the key record an appended entry stores. */
  private noteAppendedEntry(entry: Extract<JsonAgentSessionEvent, { type: 'entry_appended' }>['entry']): void {
    if (entry.type !== 'custom' || entry.customType !== PROMPT_KEY_ENTRY_TYPE) return
    const data: unknown = entry.data
    if (typeof data !== 'object' || data === null) return
    const stored = data as Record<string, unknown>
    for (const record of this.keyRecords) {
      if (stored['key'] === record.key && stored['messageId'] === record.messageId && stored['sessionId'] === record.sessionId) {
        record.stored = true
      }
    }
  }

  /** The prompt keys stored on Pi's current branch, each mapped to its user
   * message entry's id. Wakes a dormant session. */
  async storedPromptKeys(): Promise<Map<string, string>> {
    return await this.whileBusy(async () => {
      const tree = (await (await this.awakeClient()).request({ type: 'get_entries' })).data
      return branchPromptKeys(tree.entries, tree.leafId, this.sessionId)
    })
  }

  /** Logs an extension's `ctx.ui.notify` and forwards it as a `notice` too. The
   * line stays either way, so a server log keeps it whatever the client shows;
   * a blank message is never forwarded, since a notice needs a title. */
  handleNotify(request: RpcNotifyRequest): void {
    console.error(extensionNotifyLogLine(request.message))
    if (!this.clientSupportsNotices || request.message.trim() === '') return
    this.sendNotice({ sessionUpdate: 'notice', severity: request.notifyType ?? NOTICE_SEVERITY_DEFAULT, title: request.message })
  }

  private sendNotice(notice: SessionUpdate): void {
    if (this.announced) this.emit(notice)
    else this.pendingNotices.push(notice)
  }

  /** Answers a Pi extension dialog. Only a sentinel `select` from the permission
   * gate is mapped to `session/request_permission` (or answered from this
   * session's grants); every other dialog fails closed (the gate reads a cancel
   * as deny). Never throws — a rejection here would escape the transport's sync
   * stdout handler. */
  async handleExtensionUiRequest(request: RpcExtensionUIRequest): Promise<RpcExtensionUIResponse> {
    const cancelled: RpcExtensionUIResponse = { type: 'extension_ui_response', id: request.id, cancelled: true }
    if (request.method === 'input' && request.title.startsWith(SUBAGENT_SENTINEL_PREFIX)) {
      if (this.subagentHost !== undefined) return await this.subagentHost.answer(this, request)
      console.error(subagentLogLine(this.sessionId, 'a subagent sentinel reached a session that runs no subagent extension, cancelling it'))
      return cancelled
    }
    if (request.method !== 'select') return cancelled
    const decoded = decodeSentinelTitle(request.title)
    if (decoded === null) return cancelled
    // Pi emits `tool_execution_start` before running the `tool_call` hook, so the
    // turn already announced this id and cached its input. A miss is a sentinel
    // from outside a live tool call (no turn, or a forged title): deny silently.
    const announced = this.activeTurn?.announcedToolCall(decoded.toolCallId)
    if (announced === undefined) {
      console.error(`[${AGENT_NAME}] [${this.sessionId}] permission sentinel for unannounced tool call ${decoded.toolCallId}, denying`)
      return cancelled
    }
    // Keyed on the name Pi announced, never `decoded.toolName`: the sentinel's
    // claim can be forged by another extension.
    if (this.grantedTools.has(announced.toolName)) {
      return { type: 'extension_ui_response', id: request.id, value: PERMISSION_OPTION_ALLOW_ONCE }
    }
    const optionId = await this.requestPermission(decoded.toolCallId, announced)
    if (optionId === PERMISSION_OPTION_ALLOW_ALWAYS) this.grantedTools.add(announced.toolName)
    // Mirror the gate's default-deny: only an explicit allow runs the tool. A
    // blocked tool still gets a failed `tool_execution_end` from Pi, which
    // closes the announced row.
    if (optionId === PERMISSION_OPTION_ALLOW_ONCE || optionId === PERMISSION_OPTION_ALLOW_ALWAYS) {
      return { type: 'extension_ui_response', id: request.id, value: optionId }
    }
    return cancelled
  }

  /** The selected option id (echoed verbatim to the gate) or null on
   * cancel/timeout/closed — all of which the gate treats as deny. On timeout the
   * client is sent `$/cancel_request` so its dialog closes too; cancellation is
   * cooperative, so the timer stays the hard bound. */
  private async requestPermission(toolCallId: string, tool: AnnouncedToolCall): Promise<string | null> {
    const cancellation = new AbortController()
    try {
      const response = await withTimeout(
        this.sink.requestPermission(
          {
            sessionId: this.sessionId,
            toolCall: {
              toolCallId,
              title: toolTitle(tool.toolName, tool.args),
              kind: toolKind(tool.toolName),
              rawInput: tool.args,
            },
            options: buildPermissionOptions(),
          },
          cancellation.signal,
        ),
        PERMISSION_REQUEST_TIMEOUT_MS,
        () => cancellation.abort(),
      )
      return response.outcome.outcome === 'selected' ? response.outcome.optionId : null
    } catch (error) {
      console.error(`[${AGENT_NAME}] [${this.sessionId}] permission request failed, denying: ${asMessage(error)}`)
      return null
    }
  }

  /** Titles a nameless session from the first line of the prompt's first text
   * block (never an inlined resource's `uri:` header). Skipped when that trims
   * empty (an image- or resource-only prompt), since Pi rejects an empty name.
   * Fire-and-forget: the resulting `session_info_changed` drives the update.
   * Manual session titles leave the naming to the client. */
  private async maybeSetTitle(client: PiClientLike, firstText: string): Promise<void> {
    if (!this.needsTitle || (this.launchEnvironment().manualSessionTitles && !this.adapterTitled)) return
    const title = deriveTitle(firstText)
    if (title === '') return
    this.needsTitle = false
    try {
      await client.request({ type: 'set_session_name', name: title })
    } catch (error) {
      console.error(`[${AGENT_NAME}] [${this.sessionId}] failed to set the session name: ${asMessage(error)}`)
    }
  }

  /** Sticky-cancels the active turn and asks Pi to abort. The abort is fire and
   * forget: Pi defers it until the run is idle, so its ack can lag `agent_settled`
   * or race teardown; the turn resolves off `agent_settled`/the sticky flag. A
   * prompt still waiting on a wake or a self-started turn answers `cancelled` at once. */
  cancel(): void {
    for (const waiter of [...this.promptWaiters]) waiter.cancel()
    if (this.activeTurn === null) return
    this.activeTurn.cancel()
    this.subagentHost?.turnCancelled(this)
    this.requestAbort()
  }

  /** `cancel`, with Pi's queue emptied first: `abort` alone still inserts a
   * queued steer. Resolves with the steers Pi removed. */
  cancelClearingQueue(): Promise<SteerOwner[]> {
    const cleared = this.clearQueue()
    this.cancel()
    return cleared
  }

  /** Queues a prompt into the running turn with Pi's `steer`; Pi reports it as a
   * user message at a later turn boundary, handing `owner` to that report's hook.
   * Rejects with a `PiRpcError` when Pi refuses it, as it does an extension command. */
  async steer(prompt: FlattenedPrompt, owner: SteerOwner): Promise<SteerDisposition> {
    // A subagent's prompt can still be waking the session; Pi queues a steer that
    // reaches it idle and lands it in the run the prompt starts.
    const client = await this.awakeClient()
    this.steerLedger.send(owner, prompt.message)
    try {
      const response = await client.request({ type: 'steer', message: prompt.message, images: prompt.images })
      this.steerLedger.acked(owner, response.data.disposition)
      return response.data.disposition
    } catch (error) {
      this.steerLedger.failed(owner)
      throw error
    }
  }

  /** Empties Pi's steering and follow-up queues; resolves with the steers it
   * removed. The command is written before this returns. */
  async clearQueue(): Promise<SteerOwner[]> {
    // Pi's queues went with the stopped subprocess.
    if (this.dormant) return []
    const response = await this.liveClient().request({ type: 'clear_queue' })
    return this.steerLedger.cleared(response.data.steering, response.data.followUp)
  }

  private requestAbort(): void {
    void this.piClient?.request({ type: 'abort' }).catch(() => undefined)
  }

  handleExit(error: Error): void {
    // While dormant only a wake's own subprocess can exit (an intentional stop
    // is silent); that fails the wake alone, and the next request retries.
    if (this.dormant) {
      this.relaunchExit = error
      return
    }
    // Before the exit is recorded, which silences `emit`: Pi took its processes with it.
    for (const toolCallId of this.backgroundTerminals.keys()) {
      this.terminalLogs.end(toolCallId)
      this.emit(terminalExited(toolCallId, null))
    }
    if (this.exitError === null) this.exitError = error
    this.dropBackgroundTerminals()
    this.steerLedger.reset()
    this.terminalLogs.detachAll()
    this.activeTurn?.fail(error)
    this.subagentHost?.piStopped(this, true)
  }

  /** Ends the session at the client's request (`session/close`). The abort goes
   * out before the teardown so Pi stops the run while its stdin is still open,
   * and the turn is abandoned rather than failed: the client asked for this, so
   * its pending `session/prompt` answers `cancelled` instead of erroring. */
  async close(): Promise<void> {
    this.closing = true
    this.subagentHost?.piStopped(this, true)
    this.clearIdleTimer()
    this.cancel()
    this.activeTurn?.abandon()
    this.steerLedger.reset()
    this.terminalLogs.detachAll()
    this.dropBackgroundTerminals()
    await this.settleIdleWork()
    await this.piClient?.stop()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.subagentHost?.piStopped(this, true)
    this.clearIdleTimer()
    // An intentional stop suppresses the client's onExit, so handleExit won't
    // fire; fail the active turn here or runPrompt hangs on a promise nobody
    // resolves. This is connection-close teardown, not `session/close` — the
    // client is gone, so the turn ends as an error rather than a cancel.
    const error = new Error('the session was closed while a turn was in progress')
    for (const waiter of [...this.promptWaiters]) waiter.fail(error)
    this.terminalLogs.detachAll()
    this.dropBackgroundTerminals()
    this.activeTurn?.fail(error)
    await this.settleIdleWork()
    await this.piClient?.stop()
  }

  // ── Idle teardown and wake ──────────────────────────────────────────────────

  /** Stops a subprocess started on an earlier launch env or MCP server list, so
   * the next request wakes the session on the current ones. One in use is
   * stopped once its last request ends, and a dormant one already wakes on them. */
  relaunchIfStale(): void {
    const stale = this.launchedOn !== this.launchEnvironment() || !isDeepStrictEqual(this.launchedMcpServers, this.mcpServers)
    if (stale) this.tearDownIfIdle()
  }

  /** Pi registers MCP servers only at startup, so a changed list takes a restart
   * through `relaunchIfStale`; an equal one changes nothing. */
  replaceMcpServers(mcpServers: readonly McpServerSpec[]): void {
    if (isDeepStrictEqual(mcpServers, this.mcpServers)) return
    this.mcpServers = mcpServers
    this.relaunchIfStale()
  }

  private async whileBusy<T>(work: () => Promise<T>): Promise<T> {
    this.clearIdleTimer()
    this.busy++
    try {
      return await work()
    } finally {
      this.busy--
      this.relaunchIfStale()
      this.armIdleTimer()
    }
  }

  private get isIdle(): boolean {
    return this.busy === 0 && !this.dormant && !this.closing && !this.stopped && this.exitError === null
  }

  private armIdleTimer(): void {
    if (this.idleTimeoutMs === null || this.idleTimer !== null || !this.isIdle) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.tearDownIfIdle()
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === null) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private tearDownIfIdle(): void {
    const client = this.piClient
    if (!this.isIdle || client === null) return
    this.clearIdleTimer()
    this.dormant = true
    this.piClient = null
    this.steerLedger.reset()
    this.subagentHost?.piStopped(this, false)
    this.teardown = client.stop().catch((error: unknown) => {
      console.error(idleTeardownLogLine(this.sessionId, `failed to stop the idle Pi subprocess: ${asMessage(error)}`))
    })
  }

  /** Lets a pending idle stop and any wake land first, so the client a wake
   * attached is the one stopped. A failed wake already answered its requests. */
  private async settleIdleWork(): Promise<void> {
    await this.teardown
    await this.waking?.catch(() => undefined)
  }

  private async awakeClient(): Promise<PiClientLike> {
    if (this.dormant) await this.ensureAwake()
    return this.liveClient()
  }

  private liveClient(): PiClientLike {
    if (this.closing) throw closingError()
    if (this.exitError) throw this.exitError
    return this.requireClient()
  }

  /** Waits on a wake or a self-started turn for a prompt. Resolves false when a
   * cancel, the prompt's abort signal or a close lands first, so the prompt
   * answers without waiting on it. */
  private awaitWaiter(signal: AbortSignal, work: Promise<unknown>): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const settle = (done: () => void): void => {
        this.promptWaiters.delete(waiter)
        signal.removeEventListener('abort', waiter.cancel)
        done()
      }
      const waiter: PromptWaiter = {
        cancel: () => settle(() => resolve(false)),
        fail: (error) => settle(() => reject(error)),
      }
      this.promptWaiters.add(waiter)
      signal.addEventListener('abort', waiter.cancel, { once: true })
      work.then(
        () => settle(() => resolve(true)),
        (error: unknown) => settle(() => reject(error)),
      )
    })
  }

  /** One wake at a time: every request that finds the session dormant shares it.
   * A failure is logged too, since a cancelled prompt may leave nobody to receive it. */
  private ensureAwake(): Promise<PiClientLike> {
    if (this.waking === null) {
      this.waking = this.wake().finally(() => {
        this.waking = null
      })
      this.waking.catch((error: unknown) => {
        console.error(idleTeardownLogLine(this.sessionId, `wake failed: ${asMessage(error)}`))
        // The failed Pi may have opened dialogs before it went.
        this.subagentHost?.piStopped(this, false)
      })
    }
    return this.waking
  }

  /** Relaunches the subprocess an idle teardown stopped. A failure goes to the
   * requests waiting on it and leaves the session dormant for the next to retry. */
  private async wake(): Promise<PiClientLike> {
    await this.teardown
    this.throwIfEnded()
    // Taken before the relaunch: a restore `set_*` echoes back into the cache.
    const wanted = { config: this.requireConfig(), name: this.sessionName }
    const sessionFile = this.sessionFile
    this.relaunchExit = null
    const launched = await this.relaunch(
      sessionFile !== undefined && existsSync(sessionFile)
        ? { kind: 'file', sessionFile, sessionId: this.sessionId }
        : { kind: 'id', sessionId: this.sessionId },
      this.mcpServers,
    )
    let restored: LaunchedPi
    try {
      this.throwIfEnded()
      restored = await this.restore(launched, wanted)
      this.throwIfEnded()
      // The restore swallows a failed `set_*`, so an exit it hit only shows here.
      if (this.relaunchExit !== null) throw this.relaunchExit
    } catch (error) {
      await launched.piClient.stop()
      throw error
    }
    const seen = { options: this.configOptions, commands: this.commands }
    this.attach(restored)
    this.dormant = false
    this.teardown = null
    if (!sameJson(this.configOptions, seen.options)) this.emit(configOptionUpdate(this.configOptions))
    if (!sameJson(this.commands, seen.commands)) {
      this.emit({ sessionUpdate: 'available_commands_update', availableCommands: [...this.commands] })
    }
    // A prompt cancelled during the wake has already left, so nothing else re-arms it
    // or catches a launch env that arrived while this subprocess started.
    this.relaunchIfStale()
    this.armIdleTimer()
    return launched.piClient
  }

  /** Gives a relaunched Pi back what it lost: one that opened by id (never
   * filed) starts on its defaults. Model before level, since `set_model`
   * re-resolves the level. Returns the launch with what Pi then reports. */
  private async restore(
    launched: LaunchedPi,
    wanted: { readonly config: ConfigState; readonly name: string | undefined },
  ): Promise<LaunchedPi> {
    const client = launched.piClient
    let { state, levels } = launched
    let reapplied = false
    const model = wanted.config.currentModel
    const modelDiffers = state.model?.provider !== model?.provider || state.model?.id !== model?.id
    if (model !== undefined && modelDiffers) {
      const set = () => client.request({ type: 'set_model', provider: model.provider, modelId: model.id })
      if (await this.reapply('model', set)) {
        reapplied = true
        const [after, levelsAfter] = await Promise.all([
          client.request({ type: 'get_state' }),
          client.request({ type: 'get_available_thinking_levels' }),
        ])
        state = after.data
        levels = levelsAfter.data.levels
      }
    }
    const level = wanted.config.currentLevel
    if (state.thinkingLevel !== level) {
      const set = () => client.request({ type: 'set_thinking_level', level })
      if (await this.reapply('thinking level', set)) reapplied = true
    }
    const name = wanted.name
    if (name !== undefined && !isUnnamed(name) && state.sessionName !== name) {
      const set = () => client.request({ type: 'set_session_name', name })
      if (await this.reapply('session name', set)) reapplied = true
    }
    if (reapplied) state = (await client.request({ type: 'get_state' })).data
    return { ...launched, state, levels }
  }

  /** Best effort: a failed re-apply is logged, and the wake carries on with what Pi reports. */
  private async reapply(what: string, apply: () => Promise<unknown>): Promise<boolean> {
    try {
      await apply()
      return true
    } catch (error) {
      console.error(idleTeardownLogLine(this.sessionId, `failed to re-apply the ${what} on wake: ${asMessage(error)}`))
      return false
    }
  }

  /** A wake that lands after `close()` or `stop()` attaches nothing. */
  private throwIfEnded(): void {
    if (this.closing) throw closingError()
    if (this.stopped) throw new Error('the client connection closed')
  }

  private buildConfig(
    state: RpcSessionState,
    models: readonly ModelChoice[],
    levels: readonly ThinkingLevelValue[],
  ): ConfigState {
    const currentModel = state.model === undefined ? undefined : { provider: state.model.provider, id: state.model.id }
    const options = buildConfigOptions({
      models,
      currentModel,
      levels,
      currentLevel: state.thinkingLevel,
      providerModels: this.launchEnvironment().providerModels,
    })
    return { models, levels, currentModel, currentLevel: state.thinkingLevel, options }
  }

  private requireClient(): PiClientLike {
    if (this.piClient === null) throw new Error('session connection used before attach()')
    return this.piClient
  }

  private requireConfig(): ConfigState {
    if (this.config === null) throw new Error('session connection used before attach()')
    return this.config
  }
}

/** The stored calls and results of `toolCallIds`, any branch, in store order, each call alone in its message. */
function storedCalls(entries: readonly StoredEntry[], toolCallIds: ReadonlySet<string>): ReplayMessage[] {
  const messages: ReplayMessage[] = []
  for (const entry of entries) {
    if (entry.type !== SESSION_ENTRY_TYPE_MESSAGE) continue
    const message = entry.message
    if (message.role === 'assistant') {
      const calls = message.content.filter((block) => block.type === 'toolCall' && toolCallIds.has(block.id))
      if (calls.length > 0) messages.push({ ...message, content: calls })
    } else if (message.role === 'toolResult' && toolCallIds.has(message.toolCallId)) {
      messages.push(message)
    }
  }
  return messages
}

function isUnnamed(name: string | undefined): boolean {
  return (name ?? '').trim() === ''
}

/** Both sides come from the same builders, so equal values serialize alike. */
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function invalidParams(message: string): acp.RequestError {
  return new acp.RequestError(JSONRPC_INVALID_PARAMS, message)
}

function closingError(): acp.RequestError {
  return new acp.RequestError(JSONRPC_INVALID_REQUEST, 'the session is closing')
}

/** Rejects if the promise has not settled within `ms`, running `onTimeout` first
 * so the caller can cancel the underlying request; a late settle is ignored. */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout()
      reject(new Error(`timed out after ${ms}ms`))
    }, ms)
    timer.unref()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

