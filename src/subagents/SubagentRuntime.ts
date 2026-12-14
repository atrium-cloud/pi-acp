import { join } from 'node:path'

import type { SessionConfigOption, SessionUpdate, StopReason, Usage } from '@agentclientprotocol/sdk/unstable'

import {
  CONFIG_ID_MODEL,
  CONFIG_ID_THOUGHT_LEVEL,
  ENV_PI_AGENT_DIR,
  ENV_SUBAGENT_LIMIT,
  META_KEY_ACP_STACK_NAMESPACE,
  META_KEY_TURN_COST,
  SUBAGENT_LIMIT_NONE,
  SUBAGENT_OPERATION_EVENTS,
  SUBAGENT_OPERATION_START,
  SUBAGENT_OUTCOME_ERROR,
  SUBAGENT_SESSION_DIR_SEGMENTS,
  SUBAGENT_TOOL_START,
  subagentLogLine,
} from '../constants.js'
import type { RpcExtensionUIResponse } from '../pi/types.js'
import type { ClientSink } from '../server/clientSink.js'
import { asMessage } from '../server/errors.js'
import type {
  LaunchEnvironment,
  SessionConnection,
  SubagentDialogRequest,
  SubagentHost,
} from '../session/SessionConnection.js'
import { resolveAgentDir } from '../session/sessionDirectory.js'
import { establishSession, type SessionSetupDeps, type SessionSetupRequest } from '../session/sessionSetup.js'
import { type StartAnswer, type StartParams, decodeSubagentTitle } from './extension.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const VALUE_LIST_SEPARATOR = ', '
const NO_VALUES = 'none'
const ZERO_COST = 0
const NO_TOKENS = 0

// ── Types ─────────────────────────────────────────────────────────────────────

/** Pi's `Usage`, the shape `pi.appendUsage` records; only `cost.total` reaches
 * Pi's session totals, and the adapter knows no finer split of it. */
export interface PiUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly totalTokens: number
  readonly cost: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
    readonly total: number
  }
}

/** One finished subagent turn, the answer to the main session's `events` dialog. */
export interface SubagentFinish {
  readonly subagentId: string
  readonly title: string
  readonly outcome: StopReason | typeof SUBAGENT_OUTCOME_ERROR
  /** Set only on an `error` outcome. */
  readonly error?: string
  /** The text of the turn's last assistant message; empty when it had none. */
  readonly text: string
  readonly provider: string | null
  readonly model: string | null
  /** Null when the turn's usage is unknown, as for a failed turn. */
  readonly usage: PiUsage | null
}

export interface SubagentRuntimeOptions {
  /** The setup request of a registered main session. */
  readonly setupOf: (sessionId: string) => SessionSetupRequest | undefined
  /** The deps a session set up for `sink` takes. */
  readonly setupDeps: (sink: ClientSink) => SessionSetupDeps
  readonly launchEnvironment: () => LaunchEnvironment
  /** Pi's agent dir as the adapter started with it. */
  readonly agentDir: string
  readonly idleTimeoutMs: number | undefined
}

/** A start between its sentinel and its answer; it holds a place under the limit. */
interface Start {
  cancelled: boolean
}

interface Channel {
  readonly answer: (value: string) => void
  readonly cancel: () => void
}

/** A session with the subagent extension, from its first dialog until its Pi ends. */
interface MainSession {
  readonly connection: SessionConnection
  /** The open `events` dialog of the session's current Pi. */
  channel: Channel | undefined
  /** Finished turns waiting for a channel, oldest first. */
  readonly undelivered: SubagentFinish[]
  /** An event was answered and the extension has not reopened the channel since,
   * which is when its answer is known to have reached Pi. */
  awaitingReopen: boolean
  readonly subagents: Set<Subagent>
  readonly starts: Set<Start>
  /** Every tool call a start sentinel named, so one call starts one subagent. */
  readonly startToolCalls: Set<string>
  /** Releases the busy hold the session keeps while it has subagent work. */
  release: (() => void) | undefined
  ended: boolean
}

interface Subagent {
  /** Its Pi session id. */
  readonly id: string
  readonly title: string
  readonly main: MainSession
  readonly connection: SessionConnection
  readonly recorder: SubagentRecorder
  running: boolean
}

type TurnEnding = { readonly stopReason: StopReason; readonly usage: Usage | undefined } | { readonly error: unknown }

// ── Recording sink ────────────────────────────────────────────────────────────

/** What the runtime reads off a subagent's updates: the text of its turn's last
 * assistant message and the turn cost its `usage_update` reports. */
export class SubagentRecorder {
  private messageId: string | undefined
  private text = ''
  private cost = ZERO_COST

  /** Called as each turn starts. */
  reset(): void {
    this.messageId = undefined
    this.text = ''
    this.cost = ZERO_COST
  }

  observe(update: SessionUpdate): void {
    if (update.sessionUpdate === 'tool_call') {
      // Text before a tool call belongs to an assistant message the turn went on from.
      this.messageId = undefined
      this.text = ''
    } else if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      const messageId = update.messageId ?? undefined
      if (messageId !== this.messageId) {
        this.messageId = messageId
        this.text = ''
      }
      this.text += update.content.text
    } else if (update.sessionUpdate === 'usage_update') {
      this.cost += turnCostOf(update._meta)
    }
  }

  get finalText(): string {
    return this.text
  }

  get turnCost(): number {
    return this.cost
  }
}

/** A subagent's sink while subagents have no ACP surface: its updates only feed
 * the recorder, and its permission requests reach the client on the main
 * session's id. A sink that also forwards the updates can take its place. */
export function recordingSink(recorder: SubagentRecorder, main: SessionConnection): ClientSink {
  return {
    update: (_sessionId, update) => {
      recorder.observe(update)
      return Promise.resolve()
    },
    requestPermission: (params, cancellationSignal) =>
      main.clientSink.requestPermission({ ...params, sessionId: main.id }, cancellationSignal),
  }
}

// ── Runtime ───────────────────────────────────────────────────────────────────

/** Starts and runs the subagents of every main session and delivers their
 * finished turns. Subagents are sessions of their own that no client request can
 * name, so the server's session map never holds one. */
export class SubagentRuntime implements SubagentHost {
  private readonly options: SubagentRuntimeOptions
  /** Weak, since a warm spare opens its channel and may be dropped unregistered. */
  private readonly mains = new WeakMap<SessionConnection, MainSession>()
  private readonly live = new Set<Subagent>()
  /** Subagent closes in flight; each never rejects. */
  private readonly closing = new Set<Promise<void>>()
  private stopped = false

  constructor(options: SubagentRuntimeOptions) {
    this.options = options
  }

  async answer(connection: SessionConnection, request: SubagentDialogRequest): Promise<RpcExtensionUIResponse> {
    const sentinel = decodeSubagentTitle(request.title)
    if (sentinel === null) {
      console.error(subagentLogLine(connection.id, 'cancelling a malformed subagent sentinel'))
      return cancelled(request.id)
    }
    const main = this.mainOf(connection)
    switch (sentinel.operation) {
      case SUBAGENT_OPERATION_EVENTS:
        return this.openChannel(main, request.id)
      case SUBAGENT_OPERATION_START:
        try {
          return await this.start(main, request.id, sentinel.toolCallId, sentinel.params)
        } catch (error) {
          console.error(subagentLogLine(connection.id, `starting a subagent failed: ${asMessage(error)}`))
          return answered(request.id, refusal(`starting the subagent failed: ${asMessage(error)}`))
        }
    }
  }

  piStopped(connection: SessionConnection, ended: boolean): void {
    const main = this.mains.get(connection)
    if (main === undefined) return
    // A stopped Pi takes its dialog with it; an answer written to it is lost.
    main.channel = undefined
    main.awaitingReopen = false
    if (!ended) return
    main.ended = true
    this.mains.delete(connection)
    main.undelivered.length = 0
    for (const subagent of [...main.subagents]) this.close(subagent)
    this.updateHold(main)
  }

  /** `session/cancel` on a main session: every running or starting subagent stops. */
  cancel(connection: SessionConnection): void {
    const main = this.mains.get(connection)
    if (main === undefined) return
    for (const start of main.starts) start.cancelled = true
    for (const subagent of main.subagents) if (subagent.running) subagent.connection.cancel()
  }

  /** A changed launch env restarts each idle subagent's Pi on its next request. */
  relaunchIfStale(): void {
    for (const subagent of this.live) subagent.connection.relaunchIfStale()
  }

  /** The client connection closed: stops every subagent. A launch still in flight
   * stops its own subagent when it lands. */
  async stopAll(): Promise<void> {
    this.stopped = true
    for (const subagent of [...this.live]) this.close(subagent)
    await Promise.all([...this.closing])
  }

  private mainOf(connection: SessionConnection): MainSession {
    let main = this.mains.get(connection)
    if (main === undefined) {
      main = {
        connection,
        channel: undefined,
        undelivered: [],
        awaitingReopen: false,
        subagents: new Set(),
        starts: new Set(),
        startToolCalls: new Set(),
        release: undefined,
        ended: false,
      }
      this.mains.set(connection, main)
    }
    return main
  }

  // ── Event channel ───────────────────────────────────────────────────────────

  /** Pi's `session_start` opens it, so it can arrive before the session is
   * registered. A newer one supersedes the last: a wake's Pi, or a repeated start. */
  private openChannel(main: MainSession, requestId: string): Promise<RpcExtensionUIResponse> {
    main.channel?.cancel()
    main.awaitingReopen = false
    return new Promise<RpcExtensionUIResponse>((resolve) => {
      main.channel = {
        answer: (value) => resolve({ type: 'extension_ui_response', id: requestId, value }),
        cancel: () => resolve(cancelled(requestId)),
      }
      this.deliver(main)
      this.updateHold(main)
    })
  }

  /** One event per dialog, oldest first; the extension reopens the dialog after each. */
  private deliver(main: MainSession): void {
    const channel = main.channel
    if (channel === undefined) return
    const event = main.undelivered.shift()
    if (event === undefined) return
    main.channel = undefined
    main.awaitingReopen = true
    channel.answer(JSON.stringify(event))
  }

  /** A session with a subagent starting or running, or a finish not yet received,
   * is kept from idle teardown and stale relaunch, since its Pi holds the channel. */
  private updateHold(main: MainSession): void {
    const working =
      !main.ended &&
      (main.starts.size > 0 ||
        main.undelivered.length > 0 ||
        main.awaitingReopen ||
        [...main.subagents].some((subagent) => subagent.running))
    if (working && main.release === undefined) {
      main.release = main.connection.holdBusy()
    } else if (!working && main.release !== undefined) {
      const release = main.release
      main.release = undefined
      release()
    }
  }

  // ── Start ───────────────────────────────────────────────────────────────────

  private async start(main: MainSession, requestId: string, toolCallId: string, params: StartParams): Promise<RpcExtensionUIResponse> {
    const connection = main.connection
    const sessionId = connection.id
    // The gate's check: Pi announces every call of a message before any `execute`,
    // and the announced name is Pi's, never the sentinel's claim.
    if (connection.announcedToolCall(toolCallId)?.toolName !== SUBAGENT_TOOL_START || main.startToolCalls.has(toolCallId)) {
      console.error(subagentLogLine(sessionId, `cancelling a start sentinel for tool call ${toolCallId}, which is no live ${SUBAGENT_TOOL_START} call`))
      return cancelled(requestId)
    }
    main.startToolCalls.add(toolCallId)
    const setup = this.options.setupOf(sessionId)
    if (setup === undefined) {
      console.error(subagentLogLine(sessionId, 'cancelling a start sentinel from a session that is not registered'))
      return cancelled(requestId)
    }
    const configOptions = connection.configOptions
    const models = selectValues(configOptions, CONFIG_ID_MODEL)
    if (params.model !== undefined && !models.includes(params.model)) {
      return answered(requestId, refusal(`no model "${params.model}" in this session; valid models: ${listOf(models)}`))
    }
    const environment = this.options.launchEnvironment()
    const working = main.starts.size + [...main.subagents].filter((subagent) => subagent.running).length
    if (environment.subagentLimit !== SUBAGENT_LIMIT_NONE && working >= environment.subagentLimit) {
      return answered(
        requestId,
        refusal(`${working} subagents of this session are already running, as many as ${ENV_SUBAGENT_LIMIT} allows; start this one after one finishes`),
      )
    }
    // Held before the first await, since Pi runs one message's tool calls at once.
    const start: Start = { cancelled: false }
    main.starts.add(start)
    this.updateHold(main)
    try {
      const inherited = { model: currentValue(configOptions, CONFIG_ID_MODEL), level: currentValue(configOptions, CONFIG_ID_THOUGHT_LEVEL) }
      return answered(requestId, await this.launch({ main, start, toolCallId, params, setup, environment, inherited }))
    } finally {
      main.starts.delete(start)
      this.updateHold(main)
    }
  }

  private async launch(request: {
    readonly main: MainSession
    readonly start: Start
    readonly toolCallId: string
    readonly params: StartParams
    readonly setup: SessionSetupRequest
    readonly environment: LaunchEnvironment
    readonly inherited: { readonly model: string | undefined; readonly level: string | undefined }
  }): Promise<StartAnswer> {
    const { main, start, toolCallId, params } = request
    const sessionId = main.connection.id
    const recorder = new SubagentRecorder()
    const sessionDir = join(agentDirOf(this.options.agentDir, request.environment), ...SUBAGENT_SESSION_DIR_SEGMENTS, sessionId)
    const deps: SessionSetupDeps = {
      ...this.options.setupDeps(recordingSink(recorder, main.connection)),
      clientSupportsNotices: false,
      clientSupportsCursors: false,
      // The recorder tells a turn's assistant messages apart by these ids.
      chunkMessageIds: true,
      onSelfStartedTurn: undefined,
      subagentHost: undefined,
      subagentExtensionPath: undefined,
      subagentSessionDir: sessionDir,
    }
    const established = await establishSession({ cwd: main.connection.cwd, mcpServers: request.setup.mcpServers }, deps)
    const connection = established.connection
    let refused: string | undefined
    try {
      refused = await configure(connection, params, request.inherited)
    } catch (error) {
      refused = `configuring the subagent failed: ${asMessage(error)}`
    }
    if (refused !== undefined) {
      await this.closeConnection(connection)
      return refusal(refused)
    }
    // Pi gives the dialog up on an abort without telling the adapter.
    if (start.cancelled || main.ended || this.stopped || main.connection.announcedToolCall(toolCallId) === undefined) {
      await this.closeConnection(connection)
      return refusal('the start was cancelled')
    }
    const subagent: Subagent = { id: established.sessionId, title: params.title, main, connection, recorder, running: false }
    main.subagents.add(subagent)
    this.live.add(subagent)
    if (this.options.idleTimeoutMs !== undefined) connection.enableIdleTeardown(this.options.idleTimeoutMs)
    this.run(subagent, params.task)
    return { subagentId: subagent.id, title: subagent.title }
  }

  // ── Run and finish ──────────────────────────────────────────────────────────

  /** Runs `task` as the subagent's prompt in the background; the title names the
   * subagent's Pi session, as a prompt's first line names a nameless one. */
  private run(subagent: Subagent, task: string): void {
    subagent.running = true
    subagent.recorder.reset()
    this.updateHold(subagent.main)
    subagent.connection
      .runPrompt({ message: task, images: [], firstText: subagent.title }, new AbortController().signal)
      .then(
        (outcome) => this.finish(subagent, { stopReason: outcome.stopReason, usage: outcome.usage }),
        (error: unknown) => this.finish(subagent, { error }),
      )
      .catch((error: unknown) => {
        console.error(subagentLogLine(subagent.id, `reporting the finished subagent failed: ${asMessage(error)}`))
      })
  }

  private finish(subagent: Subagent, ending: TurnEnding): void {
    subagent.running = false
    const main = subagent.main
    // A closed subagent's main session is gone or no longer holds it.
    if (this.live.has(subagent) && !main.ended) {
      if ('error' in ending) console.error(subagentLogLine(subagent.id, `the subagent's turn failed: ${asMessage(ending.error)}`))
      main.undelivered.push(finishEvent(subagent, ending))
      this.deliver(main)
    }
    this.updateHold(main)
  }

  // ── Teardown ────────────────────────────────────────────────────────────────

  private close(subagent: Subagent): void {
    if (!this.live.delete(subagent)) return
    subagent.main.subagents.delete(subagent)
    void this.closeConnection(subagent.connection)
  }

  /** Never rejects; tracked so `stopAll` waits for it. */
  private closeConnection(connection: SessionConnection): Promise<void> {
    const closed = connection.close().catch((error: unknown) => {
      console.error(subagentLogLine(connection.id, `failed to stop the subagent's Pi: ${asMessage(error)}`))
    })
    this.closing.add(closed)
    void closed.then(() => this.closing.delete(closed))
    return closed
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Model first, since a model set re-resolves the level; each is the given value
 * or the main session's. Returns why the subagent cannot take them. */
async function configure(
  connection: SessionConnection,
  params: StartParams,
  inherited: { readonly model: string | undefined; readonly level: string | undefined },
): Promise<string | undefined> {
  const model = params.model ?? inherited.model
  if (model !== undefined && currentValue(connection.configOptions, CONFIG_ID_MODEL) !== model) {
    await connection.applyConfigOption(CONFIG_ID_MODEL, model)
  }
  const level = params.thinkingLevel ?? inherited.level
  if (level === undefined) return undefined
  const levels = selectValues(connection.configOptions, CONFIG_ID_THOUGHT_LEVEL)
  if (!levels.includes(level)) {
    // Nobody asked for the main session's level: a given model that lacks it
    // keeps the one Pi resolved for it.
    if (params.thinkingLevel === undefined) return undefined
    const modelValue = currentValue(connection.configOptions, CONFIG_ID_MODEL) ?? NO_VALUES
    return `model "${modelValue}" has no thinking level "${level}"; valid levels: ${listOf(levels)}`
  }
  if (currentValue(connection.configOptions, CONFIG_ID_THOUGHT_LEVEL) !== level) {
    await connection.applyConfigOption(CONFIG_ID_THOUGHT_LEVEL, level)
  }
  return undefined
}

function finishEvent(subagent: Subagent, ending: TurnEnding): SubagentFinish {
  const model = subagent.connection.currentModel
  const base = {
    subagentId: subagent.id,
    title: subagent.title,
    text: subagent.recorder.finalText,
    provider: model?.provider ?? null,
    model: model?.id ?? null,
  }
  if ('error' in ending) return { ...base, outcome: SUBAGENT_OUTCOME_ERROR, error: asMessage(ending.error), usage: null }
  const usage = ending.usage === undefined || model === undefined ? null : piUsage(ending.usage, subagent.recorder.turnCost)
  return { ...base, outcome: ending.stopReason, usage }
}

function piUsage(usage: Usage, cost: number): PiUsage {
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cachedReadTokens ?? NO_TOKENS,
    cacheWrite: usage.cachedWriteTokens ?? NO_TOKENS,
    totalTokens: usage.totalTokens,
    cost: { input: ZERO_COST, output: ZERO_COST, cacheRead: ZERO_COST, cacheWrite: ZERO_COST, total: cost },
  }
}

/** The `_meta.acpStack.turnCost.amount` a `usage_update` carries when the session cost rose. */
function turnCostOf(meta: unknown): number {
  const namespace = field(meta, META_KEY_ACP_STACK_NAMESPACE)
  const amount = field(field(namespace, META_KEY_TURN_COST), 'amount')
  return typeof amount === 'number' ? amount : ZERO_COST
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
}

/** The values a select config option offers, grouped or not. */
function selectValues(options: readonly SessionConfigOption[], id: string): string[] {
  const option = options.find((candidate) => candidate.id === id)
  if (option?.type !== 'select') return []
  return option.options.flatMap((entry) => ('group' in entry ? entry.options.map((choice) => choice.value) : [entry.value]))
}

function currentValue(options: readonly SessionConfigOption[], id: string): string | undefined {
  const option = options.find((candidate) => candidate.id === id)
  return option?.type === 'select' ? option.currentValue : undefined
}

/** The launch env's own agent dir when it sets or unsets one, else the adapter's. */
function agentDirOf(startupAgentDir: string, environment: LaunchEnvironment): string {
  const value = environment.env[ENV_PI_AGENT_DIR]
  if (value !== undefined) return resolveAgentDir({ [ENV_PI_AGENT_DIR]: value })
  if (environment.unset.includes(ENV_PI_AGENT_DIR)) return resolveAgentDir({})
  return startupAgentDir
}

function listOf(values: readonly string[]): string {
  return values.length === 0 ? NO_VALUES : values.join(VALUE_LIST_SEPARATOR)
}

function refusal(reason: string): StartAnswer {
  return { error: `${SUBAGENT_TOOL_START}: ${reason}` }
}

function answered(requestId: string, answer: StartAnswer): RpcExtensionUIResponse {
  return { type: 'extension_ui_response', id: requestId, value: JSON.stringify(answer) }
}

function cancelled(requestId: string): RpcExtensionUIResponse {
  return { type: 'extension_ui_response', id: requestId, cancelled: true }
}
