import { join } from 'node:path'

import type { SessionConfigOption, SessionUpdate, StopReason, Usage } from '@agentclientprotocol/sdk/unstable'

import {
  CONFIG_ID_MODEL,
  CONFIG_ID_THOUGHT_LEVEL,
  ENV_PI_AGENT_DIR,
  ENV_SUBAGENT_LIMIT,
  META_KEY_ACP_STACK_NAMESPACE,
  META_KEY_TURN_COST,
  MS_PER_SECOND,
  SUBAGENT_ACTIVITY_MAX_CHARS,
  SUBAGENT_LIMIT_NONE,
  SUBAGENT_OPERATION_EVENTS,
  SUBAGENT_OPERATION_LIST,
  SUBAGENT_OPERATION_MESSAGE,
  SUBAGENT_OPERATION_START,
  SUBAGENT_OPERATION_WAIT,
  SUBAGENT_OUTCOME_ERROR,
  SUBAGENT_SESSION_DIR_SEGMENTS,
  SUBAGENT_TOOL_LIST,
  SUBAGENT_TOOL_MESSAGE,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
  SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS,
  subagentLogLine,
} from '../constants.js'
import { PiRpcError } from '../pi/errors.js'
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
import {
  type MessageParams,
  type StartAnswer,
  type StartParams,
  type WaitParams,
  decodeSubagentTitle,
} from './extension.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const VALUE_LIST_SEPARATOR = ', '
const LINE_SEPARATOR = '\n'
const NO_VALUES = 'none'
const ZERO_COST = 0
const NO_TOKENS = 0
const NO_SUBAGENTS_TEXT = 'This session has no subagents.'
const NOTHING_RUNNING_TEXT = 'No subagent of this session is running, and no result is waiting.'
const NO_ACTIVITY_TEXT = 'no output yet'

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

/** One finished subagent turn, delivered to a wait or the `events` dialog. */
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

/** A subagent as `list_subagents` reports it. */
export type SubagentListing =
  | { readonly subagentId: string; readonly title: string; readonly state: 'running' }
  | { readonly subagentId: string; readonly title: string; readonly state: 'idle'; readonly outcome: SubagentFinish['outcome'] }

/** A running subagent in a `wait_subagent` progress snapshot. */
export interface SubagentProgress {
  readonly subagentId: string
  readonly title: string
  readonly secondsRunning: number
  /** Its latest tool call's title or the tail of its latest assistant text. */
  readonly activity: string
}

/** The text the model reads and the result's structured details, which the
 * extension returns as they are. */
interface ToolReply<Details> {
  readonly text: string
  readonly details: Details
}

interface Refusal {
  readonly error: string
}

export type MessageAnswer = ToolReply<{ readonly subagentId: string; readonly title: string; readonly delivery: 'prompted' | 'steered' }> | Refusal
export type ListAnswer = ToolReply<{ readonly subagents: readonly SubagentListing[] }>
/** A finish, which the extension records and words as the channel does, or a progress snapshot. */
export type WaitAnswer = { readonly finish: SubagentFinish } | ToolReply<{ readonly subagents: readonly SubagentProgress[] }> | Refusal

type ToolAnswer = StartAnswer | MessageAnswer | ListAnswer | WaitAnswer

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

/** A `wait_subagent` call whose dialog the adapter holds until a finish, its
 * interval or its end. */
interface Wait {
  readonly toolCallId: string
  readonly answer: (answer: WaitAnswer) => void
  readonly cancel: () => void
  timer: NodeJS.Timeout | undefined
}

/** A session with the subagent extension, from its first dialog until its Pi ends. */
interface MainSession {
  readonly connection: SessionConnection
  /** The open `events` dialog of the session's current Pi. */
  channel: Channel | undefined
  /** Finished turns waiting for a wait or a channel, oldest first. */
  readonly undelivered: SubagentFinish[]
  /** An event was answered and the extension has not reopened the channel since,
   * which is when its answer is known to have reached Pi. */
  awaitingReopen: boolean
  /** The one `wait_subagent` call the session may have pending. */
  wait: Wait | undefined
  readonly subagents: Set<Subagent>
  readonly starts: Set<Start>
  /** Every tool call a sentinel named, so one call runs once. */
  readonly toolCalls: Set<string>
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
  /** How its last turn ended; undefined until one has. */
  lastOutcome: SubagentFinish['outcome'] | undefined
  /** The last steer sent to it; the next one goes after it. */
  lastSteer: Promise<unknown>
}

type TurnEnding = { readonly stopReason: StopReason; readonly usage: Usage | undefined } | { readonly error: unknown }

// ── Recording sink ────────────────────────────────────────────────────────────

/** What the runtime reads off a subagent's updates: the text of its turn's last
 * assistant message, its latest tool call, and the turn cost its `usage_update` reports. */
export class SubagentRecorder {
  private messageId: string | undefined
  private text = ''
  private toolTitle: string | undefined
  private cost = ZERO_COST
  private started = Date.now()

  /** Called as each turn starts. */
  reset(): void {
    this.messageId = undefined
    this.text = ''
    this.toolTitle = undefined
    this.cost = ZERO_COST
    this.started = Date.now()
  }

  observe(update: SessionUpdate): void {
    if (update.sessionUpdate === 'tool_call') {
      // Text before a tool call belongs to an assistant message the turn went on from.
      this.messageId = undefined
      this.text = ''
      this.toolTitle = update.title
    } else if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      const messageId = update.messageId ?? undefined
      if (messageId !== this.messageId) {
        this.messageId = messageId
        this.text = ''
      }
      this.text += update.content.text
      this.toolTitle = undefined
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

  /** When the current turn started, in epoch milliseconds. */
  get startedAt(): number {
    return this.started
  }

  /** The title of the turn's latest tool call, or the tail of its latest assistant text. */
  get latestActivity(): string {
    return this.toolTitle?.slice(0, SUBAGENT_ACTIVITY_MAX_CHARS) ?? this.text.slice(-SUBAGENT_ACTIVITY_MAX_CHARS)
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
        if (!this.accepts(main, sentinel.toolCallId, SUBAGENT_TOOL_START)) return cancelled(request.id)
        try {
          return await this.start(main, request.id, sentinel.toolCallId, sentinel.params)
        } catch (error) {
          console.error(subagentLogLine(connection.id, `starting a subagent failed: ${asMessage(error)}`))
          return answered(request.id, refusal(SUBAGENT_TOOL_START, `starting the subagent failed: ${asMessage(error)}`))
        }
      case SUBAGENT_OPERATION_MESSAGE:
        if (!this.accepts(main, sentinel.toolCallId, SUBAGENT_TOOL_MESSAGE)) return cancelled(request.id)
        return answered(request.id, await this.message(main, sentinel.params))
      case SUBAGENT_OPERATION_LIST:
        if (!this.accepts(main, sentinel.toolCallId, SUBAGENT_TOOL_LIST)) return cancelled(request.id)
        return answered(request.id, list(main))
      case SUBAGENT_OPERATION_WAIT:
        if (!this.accepts(main, sentinel.toolCallId, SUBAGENT_TOOL_WAIT)) return cancelled(request.id)
        return await this.wait(main, request.id, sentinel.toolCallId, sentinel.params)
    }
  }

  piStopped(connection: SessionConnection, ended: boolean): void {
    const main = this.mains.get(connection)
    if (main === undefined) return
    // A stopped Pi takes its dialogs with it; an answer written to one is lost.
    main.channel = undefined
    main.awaitingReopen = false
    takeWait(main)?.cancel()
    if (!ended) return
    main.ended = true
    this.mains.delete(connection)
    main.undelivered.length = 0
    for (const subagent of [...main.subagents]) this.close(subagent)
    this.updateHold(main)
  }

  /** Any abort of a main session's turn, a prompt's own cancel request included:
   * a pending wait goes, so a finish is never answered into its ended dialog. */
  turnCancelled(connection: SessionConnection): void {
    const main = this.mains.get(connection)
    if (main !== undefined) takeWait(main)?.cancel()
  }

  /** `session/cancel` on a main session: every running or starting subagent stops. */
  cancel(connection: SessionConnection): void {
    const main = this.mains.get(connection)
    if (main === undefined) return
    takeWait(main)?.cancel()
    for (const start of main.starts) start.cancelled = true
    for (const subagent of main.subagents) {
      if (!subagent.running) continue
      // A steered message still in Pi's queue would outlive a plain abort.
      subagent.connection.cancelClearingQueue().catch((error: unknown) => {
        console.error(subagentLogLine(subagent.id, `failed to clear the subagent's queue on cancel: ${asMessage(error)}`))
      })
    }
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
        wait: undefined,
        subagents: new Set(),
        starts: new Set(),
        toolCalls: new Set(),
        release: undefined,
        ended: false,
      }
      this.mains.set(connection, main)
    }
    return main
  }

  /** The gate's check: Pi announces every call of a message before any `execute`,
   * and the announced name is Pi's, never the sentinel's claim. */
  private accepts(main: MainSession, toolCallId: string, toolName: string): boolean {
    if (main.connection.announcedToolCall(toolCallId)?.toolName !== toolName || main.toolCalls.has(toolCallId)) {
      console.error(subagentLogLine(main.connection.id, `cancelling a sentinel for tool call ${toolCallId}, which is no live ${toolName} call`))
      return false
    }
    main.toolCalls.add(toolCallId)
    return true
  }

  // ── Delivery ────────────────────────────────────────────────────────────────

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

  /** Hands the oldest finish to exactly one place: the live wait, else the open
   * channel, which the extension reopens after each answer. */
  private deliver(main: MainSession): void {
    const wait = this.liveWait(main)
    const channel = main.channel
    if (wait === undefined && channel === undefined) return
    const event = main.undelivered.shift()
    if (event === undefined) return
    if (wait !== undefined) {
      takeWait(main)
      wait.answer({ finish: event })
    } else if (channel !== undefined) {
      main.channel = undefined
      main.awaitingReopen = true
      channel.answer(JSON.stringify(event))
    }
  }

  /** The pending wait while Pi still runs its tool call. One whose call ended is
   * dropped: Pi gave its dialog up, and an answer to it would be lost. */
  private liveWait(main: MainSession): Wait | undefined {
    const wait = main.wait
    if (wait === undefined || main.connection.announcedToolCall(wait.toolCallId)?.toolName === SUBAGENT_TOOL_WAIT) return wait
    console.error(subagentLogLine(main.connection.id, `dropping the wait of tool call ${wait.toolCallId}, which has ended`))
    takeWait(main)?.cancel()
    return undefined
  }

  /** A session with a subagent starting or running, or a finish not yet received,
   * is kept from idle teardown and stale relaunch, since its Pi holds the channel.
   * A pending wait needs no hold of its own: its turn keeps the session busy. */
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
    const setup = this.options.setupOf(sessionId)
    if (setup === undefined) {
      console.error(subagentLogLine(sessionId, 'cancelling a start sentinel from a session that is not registered'))
      return cancelled(requestId)
    }
    const configOptions = connection.configOptions
    const models = selectValues(configOptions, CONFIG_ID_MODEL)
    if (params.model !== undefined && !models.includes(params.model)) {
      return answered(requestId, refusal(SUBAGENT_TOOL_START, `no model "${params.model}" in this session; valid models: ${listOf(models)}`))
    }
    const environment = this.options.launchEnvironment()
    const working = limitReached(main, environment)
    if (working !== undefined) return answered(requestId, refusal(SUBAGENT_TOOL_START, limitReason(working, 'start this one')))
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
      this.endWaitIfNothingRuns(main)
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
      return refusal(SUBAGENT_TOOL_START, refused)
    }
    // Pi gives the dialog up on an abort without telling the adapter.
    if (start.cancelled || main.ended || this.stopped || main.connection.announcedToolCall(toolCallId) === undefined) {
      await this.closeConnection(connection)
      return refusal(SUBAGENT_TOOL_START, 'the start was cancelled')
    }
    const subagent: Subagent = {
      id: established.sessionId,
      title: params.title,
      main,
      connection,
      recorder,
      running: false,
      lastOutcome: undefined,
      lastSteer: Promise.resolve(),
    }
    main.subagents.add(subagent)
    this.live.add(subagent)
    if (this.options.idleTimeoutMs !== undefined) connection.enableIdleTeardown(this.options.idleTimeoutMs)
    this.run(subagent, params.task)
    return { subagentId: subagent.id, title: subagent.title }
  }

  // ── Message ─────────────────────────────────────────────────────────────────

  /** An idle subagent runs the message as its next prompt, under the limit like a
   * start; a running one gets it steered into its turn. */
  private async message(main: MainSession, params: MessageParams): Promise<MessageAnswer> {
    const subagents = [...main.subagents]
    const subagent = subagents.find((candidate) => candidate.id === params.subagentId)
    if (subagent === undefined) {
      const known = listOf(subagents.map((candidate) => candidate.id))
      return refusal(SUBAGENT_TOOL_MESSAGE, `no subagent "${params.subagentId}" in this session; known subagents: ${known}`)
    }
    const named = `subagent "${subagent.title}" (id ${subagent.id})`
    if (!subagent.running) {
      const working = limitReached(main, this.options.launchEnvironment())
      if (working !== undefined) return refusal(SUBAGENT_TOOL_MESSAGE, limitReason(working, 'message this one'))
      this.run(subagent, params.message)
      return {
        text: `Sent the message to ${named}. Its reply arrives as a message when it finishes.`,
        details: { subagentId: subagent.id, title: subagent.title, delivery: 'prompted' },
      }
    }
    try {
      await this.steer(subagent, params.message)
    } catch (error) {
      const reason = error instanceof PiRpcError ? error.piMessage : asMessage(error)
      return refusal(SUBAGENT_TOOL_MESSAGE, `the running subagent did not take the message: ${reason}`)
    }
    return {
      text: `Delivered the message to running ${named}.`,
      details: { subagentId: subagent.id, title: subagent.title, delivery: 'steered' },
    }
  }

  /** One steer at a time, since the connection takes no steer while another is unacked. */
  private steer(subagent: Subagent, message: string): Promise<unknown> {
    const send = (): Promise<unknown> => subagent.connection.steer({ message, images: [], firstText: message }, subagent)
    // The previous steer's failure is its own caller's to report.
    const sent = subagent.lastSteer.then(send, send)
    subagent.lastSteer = sent
    return sent
  }

  // ── Wait ────────────────────────────────────────────────────────────────────

  /** Answers with the oldest undelivered finish, or the next one, or after
   * `interval` a progress snapshot; at once when nothing is left to finish. */
  private wait(main: MainSession, requestId: string, toolCallId: string, params: WaitParams): Promise<RpcExtensionUIResponse> {
    if (this.liveWait(main) !== undefined) {
      return Promise.resolve(answered(requestId, refusal(SUBAGENT_TOOL_WAIT, `another ${SUBAGENT_TOOL_WAIT} call is already waiting`)))
    }
    return new Promise<RpcExtensionUIResponse>((resolve) => {
      const wait: Wait = {
        toolCallId,
        answer: (answer) => resolve(answered(requestId, answer)),
        cancel: () => resolve(cancelled(requestId)),
        timer: undefined,
      }
      main.wait = wait
      if (main.undelivered.length > 0) {
        this.deliver(main)
        this.updateHold(main)
        return
      }
      if (this.endWaitIfNothingRuns(main) || params.interval === undefined) return
      const seconds = Math.max(params.interval, SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS)
      wait.timer = setTimeout(() => this.reportProgress(main, seconds), seconds * MS_PER_SECOND)
    })
  }

  private endWaitIfNothingRuns(main: MainSession): boolean {
    if (main.wait === undefined || workingCount(main) > 0 || main.undelivered.length > 0) return false
    takeWait(main)?.answer({ text: NOTHING_RUNNING_TEXT, details: { subagents: [] } })
    return true
  }

  private reportProgress(main: MainSession, seconds: number): void {
    const wait = takeWait(main)
    if (wait === undefined) return
    const now = Date.now()
    const subagents = [...main.subagents]
      .filter((subagent) => subagent.running)
      .map((subagent) => ({
        subagentId: subagent.id,
        title: subagent.title,
        secondsRunning: Math.floor((now - subagent.recorder.startedAt) / MS_PER_SECOND),
        activity: subagent.recorder.latestActivity,
      }))
    const lines = subagents.map(
      (progress) => `- "${progress.title}" (id ${progress.subagentId}), ${progress.secondsRunning}s: ${progress.activity === '' ? NO_ACTIVITY_TEXT : progress.activity}`,
    )
    const text = [
      `No subagent finished within ${seconds} seconds. Still running:`,
      ...lines,
      `Call ${SUBAGENT_TOOL_WAIT} again to keep waiting.`,
    ].join(LINE_SEPARATOR)
    wait.answer({ text, details: { subagents } })
  }

  // ── Run and finish ──────────────────────────────────────────────────────────

  /** Runs `prompt` as the subagent's next turn in the background, waking its Pi
   * if an idle teardown stopped it; the title names the subagent's Pi session,
   * as a prompt's first line names a nameless one. */
  private run(subagent: Subagent, prompt: string): void {
    subagent.running = true
    subagent.recorder.reset()
    this.updateHold(subagent.main)
    subagent.connection
      .runPrompt({ message: prompt, images: [], firstText: subagent.title }, new AbortController().signal)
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
      const event = finishEvent(subagent, ending)
      subagent.lastOutcome = event.outcome
      main.undelivered.push(event)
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

/** Unregisters the pending wait and stops its timer; the caller answers it. */
function takeWait(main: MainSession): Wait | undefined {
  const wait = main.wait
  if (wait === undefined) return undefined
  main.wait = undefined
  clearTimeout(wait.timer)
  return wait
}

/** Subagents starting or running, the count `PI_ACP_SUBAGENT_LIMIT` bounds. */
function workingCount(main: MainSession): number {
  return main.starts.size + [...main.subagents].filter((subagent) => subagent.running).length
}

/** The working count when it has reached the limit. */
function limitReached(main: MainSession, environment: LaunchEnvironment): number | undefined {
  const working = workingCount(main)
  return environment.subagentLimit !== SUBAGENT_LIMIT_NONE && working >= environment.subagentLimit ? working : undefined
}

function limitReason(working: number, action: string): string {
  return `${working} subagents of this session are already running, as many as ${ENV_SUBAGENT_LIMIT} allows; ${action} after one finishes`
}

function list(main: MainSession): ListAnswer {
  const subagents = [...main.subagents].map((subagent): SubagentListing => {
    const base = { subagentId: subagent.id, title: subagent.title }
    if (subagent.running || subagent.lastOutcome === undefined) return { ...base, state: 'running' }
    return { ...base, state: 'idle', outcome: subagent.lastOutcome }
  })
  const lines = subagents.map((listing) => {
    const state = listing.state === 'running' ? 'running' : `idle, its last turn ended with ${listing.outcome}`
    return `- "${listing.title}" (id ${listing.subagentId}): ${state}`
  })
  return { text: lines.length === 0 ? NO_SUBAGENTS_TEXT : lines.join(LINE_SEPARATOR), details: { subagents } }
}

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

function refusal(toolName: string, reason: string): Refusal {
  return { error: `${toolName}: ${reason}` }
}

function answered(requestId: string, answer: ToolAnswer): RpcExtensionUIResponse {
  return { type: 'extension_ui_response', id: requestId, value: JSON.stringify(answer) }
}

function cancelled(requestId: string): RpcExtensionUIResponse {
  return { type: 'extension_ui_response', id: requestId, cancelled: true }
}
