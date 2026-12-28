import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import type { ContentBlock, SessionConfigOption, SessionUpdate, StopReason, Usage } from '@agentclientprotocol/sdk/unstable'

import {
  CONFIG_ID_MODEL,
  CONFIG_ID_THOUGHT_LEVEL,
  ENV_PI_AGENT_DIR,
  ENV_SUBAGENT_LIMIT,
  ENV_SUBAGENT_MODELS,
  JSONRPC_INTERNAL_ERROR,
  MAX_TIMER_MS,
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
  SUBAGENT_OUTCOME_USER_STOPPED,
  SUBAGENT_RESULT_REPORT_TIMEOUT_MS,
  SUBAGENT_SESSION_DIR_SEGMENTS,
  SUBAGENT_TOOL_LIST,
  SUBAGENT_TOOL_MESSAGE,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
  SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS,
  subagentLogLine,
  type SubagentModel,
  type SubagentModels,
} from '../constants.js'
import { PiRpcError } from '../pi/errors.js'
import type { RpcExtensionUIResponse } from '../pi/types.js'
import { pendingSteps, seededTask } from '../plan/extension.js'
import type { ClientSink } from '../server/clientSink.js'
import { asMessage, PiTurnError } from '../server/errors.js'
import type {
  LaunchEnvironment,
  PromptOutcome,
  SessionConnection,
  SubagentDialogRequest,
  SubagentHost,
} from '../session/SessionConnection.js'
import { type OwnedSubagent, type ReplayMessage, startedSubagentIds, type SubagentReplay } from '../session/replay.js'
import { branchMessages, listSessions, readSessionEntries, resolveAgentDir, type SessionFileEntry } from '../session/sessionDirectory.js'
import { type EstablishedSession, establishSession, type SessionSetupDeps, type SessionSetupRequest } from '../session/sessionSetup.js'
import { uuidv7 } from '../session/uuidv7.js'
import { planUpdate } from '../turn/mappers.js'
import {
  type MessageParams,
  type ModelSwitch,
  type StartAnswer,
  type StartParams,
  type WaitParams,
  decodeMessageArgs,
  decodeStartArgs,
  decodeSubagentTitle,
  decodeWaitArgs,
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
const UNKNOWN_OUTCOME_TEXT = 'idle, how its last turn ended is unknown'
const USER_STOPPED_LISTING_TEXT = 'idle, the user stopped its last turn'
const NOT_OFFERED_REASON = 'that model is no longer offered'
const PROVIDER_FAILED_REASON = "that model's provider failed"
const OUTPUT_UPDATES: ReadonlySet<SessionUpdate['sessionUpdate']> = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'plan'])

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
  readonly outcome: StopReason | typeof SUBAGENT_OUTCOME_ERROR | typeof SUBAGENT_OUTCOME_USER_STOPPED
  /** Set only on an `error` outcome. */
  readonly error?: string
  /** The text of the turn's last assistant message; empty when it had none. */
  readonly text: string
  readonly provider: string | null
  readonly model: string | null
  /** Null when the turn's usage is unknown, as for a failed turn. */
  readonly usage: PiUsage | null
  /** Set when the turn moved to the fallback model after its first request. */
  readonly modelSwitch?: ModelSwitch
}

/** A finish as the `events` channel answers it: false `triggerTurn` adds the
 * result to the agent's context without starting a turn. */
export type ChannelEvent = SubagentFinish & { readonly triggerTurn: boolean }

/** A finish no wait or channel has taken yet. */
interface Undelivered {
  readonly finish: SubagentFinish
  /** False once the user stopped the work it reports. */
  triggerTurn: boolean
}

/** A subagent as `list_subagents` reports it. A stored one this adapter has not
 * run has a null outcome: how its last turn ended is unknown. */
export type SubagentListing =
  | { readonly subagentId: string; readonly title: string; readonly state: 'running' }
  | { readonly subagentId: string; readonly title: string; readonly state: 'idle'; readonly outcome: SubagentFinish['outcome'] | null }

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
  readonly undelivered: Undelivered[]
  /** An event was answered and the extension has not reopened the channel since,
   * which is when its answer is known to have reached Pi. */
  awaitingReopen: boolean
  /** The one `wait_subagent` call the session may have pending. */
  wait: Wait | undefined
  readonly subagents: Set<Subagent>
  readonly starts: Set<Start>
  /** Every tool call a sentinel named while its turn lives, so one call runs once. */
  readonly toolCalls: Set<string>
  /** Each subagent id the client was sent a `subagent_update` for, live or replayed. */
  readonly announced: Set<string>
  /** Subagents whose Pi exited, on their way into `stored`. */
  readonly retired: Map<string, StoredSubagent>
  /** Releases the busy hold the session keeps while it has subagent work. */
  release: (() => void) | undefined
  ended: boolean
  /** Whether the client takes its subagents as ACP subagent sessions. */
  readonly exposed: boolean
  /** Finishes answered to the channel whose result message Pi has not reported:
   * the extension reopens the channel before the turn it triggered starts. */
  unreported: number
  /** Gives up on those once Pi has had long enough to start their turn. */
  unreportedTimer: NodeJS.Timeout | undefined
  /** Resolved once the session has no subagent work left. */
  readonly idleWaiters: Set<() => void>
  /** Its directory's subagent sessions no live subagent stands for, read on first
   * need; one leaves it when it is relaunched. */
  stored: Promise<Map<string, StoredSubagent>> | undefined
  /** Relaunches in flight by subagent id, so one file never gets two Pis; each never rejects. */
  readonly relaunching: Map<string, Promise<MessageAnswer>>
}

/** An idle subagent with no Pi: a session file in a main session's directory, or
 * a subagent whose Pi exited. */
interface StoredSubagent {
  readonly id: string
  /** Pi's name for the session, undefined when it has none. */
  readonly name: string | undefined
  /** Undefined for an exited subagent whose Pi never wrote its file. */
  readonly path: string | undefined
  /** How its last turn ended; null when this adapter did not see it end. */
  readonly outcome: SubagentFinish['outcome'] | null
}

interface Subagent {
  /** Its Pi session id. */
  readonly id: string
  readonly title: string
  readonly main: MainSession
  readonly connection: SessionConnection
  readonly recorder: SubagentRecorder
  /** The title the client was last told, to skip an unchanged one. */
  shownTitle: string
  announced: boolean
  /** Permission requests the client has not answered. */
  pendingPermissions: number
  /** Turns in flight: prompted ones and those its Pi starts on its own. */
  turns: number
  /** While any turn is in flight. */
  running: boolean
  /** A background process of its holds its Pi up; its exit starts a turn whose result the main agent takes. */
  backgroundHeld: boolean
  /** The user stopped its current turn, with `session/cancel` on it or on its main session. */
  stoppedByUser: boolean
  /** Its current turn was asked to stop, so it goes from here to `idle`. */
  stopping: boolean
  /** How its last turn ended; undefined until one has. */
  lastOutcome: SubagentFinish['outcome'] | undefined
  /** The idle state its last turn ended in, as the client was told. */
  lastIdleState: SubagentState | undefined
  /** The last steer sent to it; the next one goes after it. */
  lastSteer: Promise<unknown>
  /** Its current turn's move to the fallback model, which that turn's finish reports. */
  modelSwitch: ModelSwitch | undefined
}

/** A subagent settled on its model, or why it cannot start. */
type Configured = { readonly modelSwitch: ModelSwitch | undefined } | { readonly refused: string }

type TurnEnding = { readonly stopReason: StopReason; readonly usage: Usage | undefined } | { readonly error: unknown }

export type SubagentAnnouncement = Extract<SessionUpdate, { sessionUpdate: 'subagent_update' }>
type SubagentPatch = Omit<SubagentAnnouncement, 'sessionUpdate' | 'sessionId'>
type SubagentState = NonNullable<SubagentPatch['state']>

// ── Recording sink ────────────────────────────────────────────────────────────

/** What the runtime reads off a subagent's updates: the text of its turn's last
 * assistant message, its latest tool call, and the turn cost its `usage_update` reports. */
export class SubagentRecorder {
  private messageId: string | undefined
  private text = ''
  private toolTitle: string | undefined
  private cost = ZERO_COST
  private started = Date.now()
  private output = false

  /** Called as each turn starts. */
  reset(): void {
    this.output = false
    this.messageId = undefined
    this.text = ''
    this.toolTitle = undefined
    this.cost = ZERO_COST
    this.started = Date.now()
  }

  observe(update: SessionUpdate): void {
    this.output ||= OUTPUT_UPDATES.has(update.sessionUpdate)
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

  /** Whether the turn has shown any text, thinking, tool call or plan. */
  get hasOutput(): boolean {
    return this.output
  }

  get finalText(): string {
    return this.text
  }

  /** The cost reported since the last take, so a turn that starts while the last
   * one is still being metered never counts that one's cost again. */
  takeTurnCost(): number {
    const cost = this.cost
    this.cost = ZERO_COST
    return cost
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

// ── Runtime ───────────────────────────────────────────────────────────────────

/** Starts and runs the subagents of every main session and delivers their finished
 * turns. A subagent is never in the server's session map: a client that advertised
 * `subagents` sees it as a session it may only cancel, any other only as tool calls. */
export class SubagentRuntime implements SubagentHost {
  private readonly options: SubagentRuntimeOptions
  /** Weak, since a warm spare opens its channel and may be dropped unregistered. */
  private readonly mains = new WeakMap<SessionConnection, MainSession>()
  private readonly live = new Set<Subagent>()
  /** Subagent closes in flight; each never rejects. */
  private readonly closing = new Set<Promise<void>>()
  /** Starts and relaunches in flight, each settled; one that lands too late closes its own Pi. */
  private readonly launches = new Set<Promise<void>>()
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
      case SUBAGENT_OPERATION_START: {
        const accepted = this.accepted(main, request.id, sentinel.toolCallId, SUBAGENT_TOOL_START, decodeStartArgs)
        if ('response' in accepted) return accepted.response
        try {
          return await this.start(main, request.id, sentinel.toolCallId, accepted.params)
        } catch (error) {
          console.error(subagentLogLine(connection.id, `starting a subagent failed: ${asMessage(error)}`))
          return answered(request.id, refusal(SUBAGENT_TOOL_START, `starting the subagent failed: ${asMessage(error)}`))
        }
      }
      case SUBAGENT_OPERATION_MESSAGE: {
        const accepted = this.accepted(main, request.id, sentinel.toolCallId, SUBAGENT_TOOL_MESSAGE, decodeMessageArgs)
        if ('response' in accepted) return accepted.response
        return answered(request.id, await this.message(main, sentinel.toolCallId, accepted.params))
      }
      case SUBAGENT_OPERATION_LIST: {
        const accepted = this.accepted(main, request.id, sentinel.toolCallId, SUBAGENT_TOOL_LIST, takesAnyArgs)
        if ('response' in accepted) return accepted.response
        return answered(request.id, list(main, await this.storedSubagents(main)))
      }
      case SUBAGENT_OPERATION_WAIT: {
        const accepted = this.accepted(main, request.id, sentinel.toolCallId, SUBAGENT_TOOL_WAIT, decodeWaitArgs)
        if ('response' in accepted) return accepted.response
        return await this.wait(main, request.id, sentinel.toolCallId, accepted.params)
      }
    }
  }

  piStopped(connection: SessionConnection, ended: boolean): void {
    const main = this.mains.get(connection)
    if (main === undefined) return
    // A stopped Pi takes its dialogs with it; an answer written to one is lost.
    main.channel = undefined
    main.awaitingReopen = false
    main.unreported = 0
    clearTimeout(main.unreportedTimer)
    takeWait(main)?.cancel()
    if (!ended) {
      this.notifyIfNoWork(main)
      return
    }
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

  resultReported(connection: SessionConnection): void {
    const main = this.mains.get(connection)
    if (main === undefined || main.unreported === 0) return
    main.unreported--
    if (main.unreported === 0) clearTimeout(main.unreportedTimer)
    this.deliver(main)
    this.updateHold(main)
  }

  turnEnded(connection: SessionConnection): void {
    const main = this.mains.get(connection)
    if (main === undefined || connection.turnInFlight) return
    // With no turn live, no tool call a sentinel names can be live either.
    main.toolCalls.clear()
    this.deliver(main)
    this.updateHold(main)
  }

  isAnnounced(connection: SessionConnection, sessionId: string): boolean {
    return this.mains.get(connection)?.announced.has(sessionId) === true
  }

  /** `session/cancel` on a main session: every running or starting subagent stops.
   * The user stopped that work, so its results and those still undelivered join
   * the agent's context without starting a turn. */
  cancel(connection: SessionConnection): void {
    const main = this.mains.get(connection)
    if (main === undefined) return
    takeWait(main)?.cancel()
    for (const pending of main.undelivered) pending.triggerTurn = false
    for (const start of main.starts) start.cancelled = true
    for (const subagent of main.subagents) {
      if (subagent.running) stopTurn(subagent)
    }
  }

  /** Whether `sessionId` names a live subagent. */
  isSubagent(sessionId: string): boolean {
    return this.liveById(sessionId) !== undefined
  }

  /** The connection of a live subagent the client is shown, for a request on its own terminals. */
  connectionOfSubagent(sessionId: string): SessionConnection | undefined {
    const subagent = this.liveById(sessionId)
    return subagent !== undefined && this.visible(subagent) ? subagent.connection : undefined
  }

  /** `session/cancel` naming a subagent: a running one the client was shown stops
   * alone, and anything else is ignored. False when no live subagent has the id.
   * Its result tells the main agent the user stopped it, without starting a turn. */
  cancelSubagent(sessionId: string): boolean {
    const subagent = this.liveById(sessionId)
    if (subagent === undefined) return false
    if (subagent.main.exposed && subagent.running) stopTurn(subagent)
    return true
  }

  /** Whether the main session has a subagent starting or running, or a finish
   * whose result turn has not started. */
  hasWork(connection: SessionConnection): boolean {
    const main = this.mains.get(connection)
    return main !== undefined && hasWork(main)
  }

  /** Resolves once the main session has no subagent work left or has ended. */
  untilNoWork(connection: SessionConnection): Promise<void> {
    const main = this.mains.get(connection)
    if (main === undefined || !hasWork(main)) return Promise.resolve()
    return new Promise((resolve) => main.idleWaiters.add(resolve))
  }

  /** A changed launch env restarts each idle subagent's Pi on its next request. */
  relaunchIfStale(): void {
    for (const subagent of this.live) subagent.connection.relaunchIfStale()
  }

  /** The client connection closed: stops every subagent, a launch still in flight
   * included, which stops its own once it lands. */
  async stopAll(): Promise<void> {
    this.stopped = true
    for (const subagent of [...this.live]) this.close(subagent)
    await this.untilQuiet()
  }

  /** Resolves once no launch is in flight and every Pi closed so far has exited. */
  private async untilQuiet(): Promise<void> {
    await Promise.all([...this.launches])
    await Promise.all([...this.closing])
  }

  private tracked<T>(launch: Promise<T>): Promise<T> {
    const settled = launch.then(
      () => undefined,
      () => undefined,
    )
    this.launches.add(settled)
    void settled.then(() => this.launches.delete(settled))
    return launch
  }

  // ── Persistence ─────────────────────────────────────────────────────────────

  /** What a `session/load` replay of a main session may name: each subagent a
   * `start_subagent` result in `messages` names that the session owns, live or
   * stored in its directory, with the history its session file holds. */
  async replaySubagents(connection: SessionConnection, messages: readonly ReplayMessage[]): Promise<SubagentReplay> {
    const main = this.mainOf(connection)
    const stored = await this.storedSubagents(main)
    const owned = new Map<string, OwnedSubagent>()
    const releases: (() => void)[] = []
    const release = (): void => {
      for (const releaseOne of releases) releaseOne()
    }
    try {
      for (const subagentId of startedSubagentIds(messages)) {
        if (owned.has(subagentId)) continue
        const live = [...main.subagents].find((subagent) => subagent.id === subagentId)
        const source = live === undefined ? stored.get(subagentId) : { name: live.shownTitle, path: live.connection.sessionFilePath }
        if (source === undefined) continue
        // Held before the file is read, so an exit is either in it or still held.
        if (live !== undefined) releases.push(live.connection.holdTerminals())
        const history = await storedHistory(subagentId, source.path)
        // A stored subagent's processes ended with its Pi; no call of it is the main session's running one.
        const shell = (live?.connection ?? connection).replayShell(history.entries)
        // Taken once the file is read: Pi writes a call's message before it runs the call.
        const runningToolCallIds = live?.connection.runningToolCallIds() ?? new Set<string>()
        owned.set(subagentId, { title: source.name, messages: history.messages, runningToolCallIds, shell })
      }
    } catch (error) {
      release()
      throw error
    }
    // The replay announces each one it owns.
    for (const subagentId of owned.keys()) main.announced.add(subagentId)
    return { sessionId: connection.id, owned, mintMessageId: uuidv7, chunkMessageIds: connection.chunkMessageIds, release }
  }

  /** Each live subagent's title and current state, once the `session/load` or
   * `session/resume` response is out: the client may have dropped what it held. */
  announceCurrent(connection: SessionConnection): void {
    setTimeout(() => {
      const main = this.mains.get(connection)
      if (main === undefined) return
      for (const subagent of main.subagents) {
        if (subagent.announced) this.report(subagent, { title: subagent.shownTitle, ...currentState(subagent) })
      }
    }, 0)
  }

  /** Each live subagent the client was shown, with its title and current state. */
  currentSubagents(connection: SessionConnection): SubagentAnnouncement[] {
    const main = this.mains.get(connection)
    if (main === undefined) return []
    return [...main.subagents].flatMap((subagent): SubagentAnnouncement[] =>
      subagent.announced && this.visible(subagent)
        ? [{ sessionUpdate: 'subagent_update', sessionId: subagent.id, title: subagent.shownTitle, ...currentState(subagent) }]
        : [],
    )
  }

  /** `session/delete` of a main session: its subagent sessions go with it. They
   * stopped with it, and their Pis are let exit first so none writes afterwards. */
  async deleteStored(sessionId: string): Promise<void> {
    await this.untilQuiet()
    await rm(this.subagentDir(sessionId, this.options.launchEnvironment()), { recursive: true, force: true })
  }

  /** Read from the directory once per main session, off `start_subagent`'s path,
   * and joined by each subagent whose Pi has exited since. A failed read logs and
   * leaves the session with no stored subagents from its directory. */
  private async storedSubagents(main: MainSession): Promise<Map<string, StoredSubagent>> {
    main.stored ??= this.readStored(main).catch((error: unknown) => {
      console.error(subagentLogLine(main.connection.id, `reading the stored subagent sessions failed: ${asMessage(error)}`))
      return new Map<string, StoredSubagent>()
    })
    const stored = await main.stored
    // A Pi can exit while its subagent is idle, which no finish reports.
    for (const subagent of [...main.subagents]) {
      if (!subagent.running && subagent.connection.dead !== null) this.retire(subagent)
    }
    for (const [subagentId, retired] of main.retired) stored.set(subagentId, retired)
    main.retired.clear()
    return stored
  }

  private async readStored(main: MainSession): Promise<Map<string, StoredSubagent>> {
    const dir = this.subagentDir(main.connection.id, this.options.launchEnvironment())
    const sessions = await listSessions({ dirs: { mode: 'flat', dir } })
    const live = new Set([...main.subagents].map((subagent) => subagent.id))
    const stored = new Map<string, StoredSubagent>()
    // Listed by last activity, newest first; kept least recent first.
    for (const info of sessions.reverse()) {
      if (!live.has(info.id)) stored.set(info.id, { id: info.id, name: info.name, path: info.path, outcome: null })
    }
    return stored
  }

  /** Where a main session's subagents are filed: under the launch env's agent dir,
   * then the main session's id, which must stay one path segment. */
  private subagentDir(sessionId: string, environment: LaunchEnvironment): string {
    const root = join(agentDirOf(this.options.agentDir, environment), ...SUBAGENT_SESSION_DIR_SEGMENTS)
    const dir = join(root, sessionId)
    if (dirname(dir) !== root || basename(dir) !== sessionId) throw new Error(`session id "${sessionId}" names no subagent directory`)
    return dir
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
        announced: new Set(),
        retired: new Map(),
        release: undefined,
        ended: false,
        exposed: connection.exposesSubagents,
        unreported: 0,
        unreportedTimer: undefined,
        idleWaiters: new Set(),
        stored: undefined,
        relaunching: new Map(),
      }
      this.mains.set(connection, main)
    }
    return main
  }

  /** The gate's check, and the call's parameters: Pi announces every call of a
   * message before any `execute`, and the announced name and arguments are Pi's,
   * never the sentinel's claim. A sentinel no live call stands behind is cancelled;
   * a live call whose arguments do not decode is refused, so the model can retry. */
  private accepted<Params>(
    main: MainSession,
    requestId: string,
    toolCallId: string,
    toolName: string,
    decode: (args: unknown) => Params | null,
  ): { readonly params: Params } | { readonly response: RpcExtensionUIResponse } {
    const announced = main.connection.announcedToolCall(toolCallId)
    if (announced?.toolName !== toolName || main.toolCalls.has(toolCallId)) {
      console.error(subagentLogLine(main.connection.id, `cancelling a sentinel for tool call ${toolCallId}, which is no live ${toolName} call`))
      return { response: cancelled(requestId) }
    }
    main.toolCalls.add(toolCallId)
    const params = decode(announced.args)
    if (params === null) {
      console.error(subagentLogLine(main.connection.id, `refusing tool call ${toolCallId}, whose announced arguments ${toolName} does not take`))
      return { response: answered(requestId, refusal(toolName, 'the arguments of this call do not match its parameters; call it again with them')) }
    }
    return { params }
  }

  // ── Delivery ────────────────────────────────────────────────────────────────

  /** Pi's `session_start` opens it, so it can arrive before the session is
   * registered. Pi opens one per launch and the extension reopens it only after
   * an answer, so a second while one is open is another extension's. */
  private openChannel(main: MainSession, requestId: string): Promise<RpcExtensionUIResponse> {
    if (main.channel !== undefined) {
      console.error(subagentLogLine(main.connection.id, 'cancelling a second events dialog while one is open'))
      return Promise.resolve(cancelled(requestId))
    }
    main.awaitingReopen = false
    if (main.unreported > 0) this.armUnreportedTimer(main)
    return new Promise<RpcExtensionUIResponse>((resolve) => {
      main.channel = {
        answer: (value) => resolve({ type: 'extension_ui_response', id: requestId, value }),
        cancel: () => resolve(cancelled(requestId)),
      }
      this.deliver(main)
      this.updateHold(main)
    })
  }

  /** Hands the oldest finish to the live wait, else to the open channel, but only with no turn
   * in flight and the last result reported: Pi queues a message sent during a run behind it,
   * where an abort strands it and `clear_queue` drops it. */
  private deliver(main: MainSession): void {
    const wait = this.liveWait(main)
    const channel = main.unreported === 0 && !main.connection.turnInFlight ? main.channel : undefined
    if (wait === undefined && channel === undefined) return
    const next = main.undelivered.shift()
    if (next === undefined) return
    if (wait !== undefined) {
      takeWait(main)
      wait.answer({ finish: next.finish })
    } else if (channel !== undefined) {
      main.channel = undefined
      main.awaitingReopen = true
      main.unreported++
      this.armUnreportedTimer(main)
      const event: ChannelEvent = { ...next.finish, triggerTurn: next.triggerTurn }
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

  /** A session with a subagent starting or running, or a finish Pi has not yet
   * reported as a message, is kept from idle teardown and stale relaunch: its Pi
   * holds the channel, then starts the result's turn a moment after taking it.
   * So is one whose subagent holds a background process, whose exit brings a result.
   * A pending wait needs no hold of its own: its turn keeps the session busy. */
  private updateHold(main: MainSession): void {
    const working = hasWork(main) || [...main.subagents].some((subagent) => subagent.backgroundHeld)
    if (working && main.release === undefined) {
      main.release = main.connection.holdBusy()
    } else if (!working && main.release !== undefined) {
      const release = main.release
      main.release = undefined
      release()
    }
    this.notifyIfNoWork(main)
  }

  /** Pi drops a result whose run fails to start, or whose `sendMessage` throws,
   * with no event the adapter sees; an extension that took one may also never
   * reopen the channel. */
  private armUnreportedTimer(main: MainSession): void {
    clearTimeout(main.unreportedTimer)
    main.unreportedTimer = setTimeout(() => {
      main.unreportedTimer = undefined
      console.error(subagentLogLine(main.connection.id, `Pi reported no result message for ${main.unreported} delivered finishes; taking them as dropped`))
      main.unreported = 0
      main.awaitingReopen = false
      this.deliver(main)
      this.updateHold(main)
    }, SUBAGENT_RESULT_REPORT_TIMEOUT_MS)
    main.unreportedTimer.unref()
  }

  private notifyIfNoWork(main: MainSession): void {
    if (hasWork(main)) return
    for (const resolve of main.idleWaiters) resolve()
    main.idleWaiters.clear()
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
    const environment = this.options.launchEnvironment()
    if (environment.subagentModelRequired && params.model === undefined) {
      const models = selectValues(configOptions, CONFIG_ID_MODEL)
      return answered(requestId, refusal(SUBAGENT_TOOL_START, `model is required; valid models: ${listOf(models)}`))
    }
    if (environment.subagentModelRequired && params.thinkingLevel === undefined) {
      const ownModel = currentValue(configOptions, CONFIG_ID_MODEL) ?? NO_VALUES
      const ownLevels = listOf(selectValues(configOptions, CONFIG_ID_THOUGHT_LEVEL))
      return answered(
        requestId,
        refusal(SUBAGENT_TOOL_START, `thinking_level is required; the levels depend on the model, and this session's model "${ownModel}" has: ${ownLevels}`),
      )
    }
    const working = limitReached(main, environment)
    if (working !== undefined) return answered(requestId, refusal(SUBAGENT_TOOL_START, limitReason(working, 'start this one')))
    // Held before the first await, since Pi runs one message's tool calls at once.
    const start: Start = { cancelled: false }
    main.starts.add(start)
    this.updateHold(main)
    try {
      const inherited = { model: currentValue(configOptions, CONFIG_ID_MODEL), level: currentValue(configOptions, CONFIG_ID_THOUGHT_LEVEL) }
      return answered(requestId, await this.tracked(this.launch({ main, start, toolCallId, params, setup, environment, inherited })))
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
    const recorder = new SubagentRecorder()
    const holder: { subagent: Subagent | undefined } = { subagent: undefined }
    const deps = this.subagentDeps(main, recorder, holder, request.environment)
    const established = await establishSession({ cwd: main.connection.cwd, mcpServers: request.setup.mcpServers }, deps)
    const connection = established.connection
    const models = request.environment.subagentModels
    let configured: Configured
    try {
      configured = await configure(connection, params, request.inherited, models)
    } catch (error) {
      configured = { refused: `configuring the subagent failed: ${asMessage(error)}` }
    }
    if ('refused' in configured) {
      await this.closeConnection(connection)
      return refusal(SUBAGENT_TOOL_START, configured.refused)
    }
    const { modelSwitch } = configured
    // Pi gives the dialog up on an abort without telling the adapter.
    if (start.cancelled || main.ended || this.stopped || main.connection.announcedToolCall(toolCallId) === undefined) {
      await this.closeConnection(connection)
      return refusal(SUBAGENT_TOOL_START, 'the start was cancelled')
    }
    const subagent = this.adopt(main, established, params.title, recorder, holder)
    const steps = request.environment.planTool ? params.steps : []
    // Announces it before the answer reaches Pi, whose tool call end then names it.
    this.run(subagent, seededTask(params.task, steps), modelSwitch === undefined ? models.fallback : null)
    const answer = { subagentId: subagent.id, title: subagent.title, ...(modelSwitch === undefined ? {} : { modelSwitch }) }
    if (steps.length === 0) return answer
    // The seeded steps open its plan, which its first plan tool call replaces whole,
    // and the result records them for its replay.
    this.send(subagent.id, planUpdate(pendingSteps(steps)), subagent)
    return { ...answer, steps }
  }

  /** A subagent's session deps: its own sink, and every launch filed in the main
   * session's directory without the subagent extension. */
  private subagentDeps(
    main: MainSession,
    recorder: SubagentRecorder,
    holder: { readonly subagent: Subagent | undefined },
    environment: LaunchEnvironment,
  ): SessionSetupDeps {
    return {
      // The sink exists before the subagent does, and forwards nothing until it is announced.
      ...this.options.setupDeps(this.subagentSink(recorder, main, holder)),
      clientSupportsNotices: false,
      clientSupportsCursors: false,
      clientSupportsSubagents: false,
      // A subagent's own runs are reported through its `subagent_update` state.
      reportsAgentTurns: false,
      // The recorder tells a turn's assistant messages apart by these ids.
      chunkMessageIds: true,
      onSelfStartedTurn: undefined,
      subagentHost: undefined,
      subagentExtensionPath: undefined,
      subagentSessionDir: this.subagentDir(main.connection.id, environment),
    }
  }

  private adopt(
    main: MainSession,
    established: EstablishedSession,
    title: string,
    recorder: SubagentRecorder,
    holder: { subagent: Subagent | undefined },
  ): Subagent {
    const subagent: Subagent = {
      id: established.sessionId,
      title,
      main,
      connection: established.connection,
      recorder,
      shownTitle: title,
      announced: false,
      pendingPermissions: 0,
      turns: 0,
      running: false,
      backgroundHeld: false,
      stoppedByUser: false,
      stopping: false,
      lastOutcome: undefined,
      lastIdleState: undefined,
      lastSteer: Promise.resolve(),
      modelSwitch: undefined,
    }
    holder.subagent = subagent
    main.subagents.add(subagent)
    this.live.add(subagent)
    established.connection.watchSelfStartedTurns((outcome) => this.selfStarted(subagent, outcome))
    established.connection.watchBackgroundHold((holding) => {
      subagent.backgroundHeld = holding
      if (!main.ended) this.updateHold(main)
    })
    if (this.options.idleTimeoutMs !== undefined) established.connection.enableIdleTeardown(this.options.idleTimeoutMs)
    return subagent
  }

  // ── Message ─────────────────────────────────────────────────────────────────

  /** An idle subagent runs the message as its next prompt, under the limit like a
   * start; a running one gets it steered into its turn. */
  private async message(main: MainSession, toolCallId: string, params: MessageParams): Promise<MessageAnswer> {
    const stored = await this.storedSubagents(main)
    // Each await here can outlast the call: Pi gives its dialog up on an abort without a word.
    if (main.ended || this.stopped || main.connection.announcedToolCall(toolCallId) === undefined) {
      return refusal(SUBAGENT_TOOL_MESSAGE, 'the message was cancelled')
    }
    const relaunching = main.relaunching.get(params.subagentId)
    if (relaunching !== undefined) {
      await relaunching
      return await this.message(main, toolCallId, params)
    }
    const subagents = [...main.subagents]
    const subagent = subagents.find((candidate) => candidate.id === params.subagentId)
    if (subagent === undefined) {
      const storedSubagent = stored.get(params.subagentId)
      if (storedSubagent === undefined) {
        const known = listOf([...subagents.map((candidate) => candidate.id), ...stored.keys()])
        return refusal(SUBAGENT_TOOL_MESSAGE, `no subagent "${params.subagentId}" in this session; known subagents: ${known}`)
      }
      const path = storedSubagent.path
      if (path === undefined) {
        return refusal(SUBAGENT_TOOL_MESSAGE, `subagent "${params.subagentId}" ended before it stored anything, so it cannot take a message`)
      }
      const working = limitReached(main, this.options.launchEnvironment())
      if (working !== undefined) return refusal(SUBAGENT_TOOL_MESSAGE, limitReason(working, 'message this one'))
      const relaunch = this.tracked(this.relaunch(main, stored, { ...storedSubagent, path }, toolCallId, params.message))
      main.relaunching.set(params.subagentId, relaunch)
      try {
        return await relaunch
      } finally {
        main.relaunching.delete(params.subagentId)
      }
    }
    if (!subagent.running) {
      const working = limitReached(main, this.options.launchEnvironment())
      if (working !== undefined) return refusal(SUBAGENT_TOOL_MESSAGE, limitReason(working, 'message this one'))
      this.run(subagent, params.message)
      return prompted(subagent)
    }
    const named = `subagent "${subagent.title}" (id ${subagent.id})`
    try {
      await this.steer(subagent, params.message)
    } catch (error) {
      const reason = error instanceof PiRpcError ? error.piMessage : asMessage(error)
      return refusal(SUBAGENT_TOOL_MESSAGE, `the running subagent did not take the message: ${reason}`)
    }
    this.reportTask(subagent, params.message)
    return {
      text: `Delivered the message to running ${named}.`,
      details: { subagentId: subagent.id, title: subagent.title, delivery: 'steered' },
    }
  }

  /** Reopens a stored subagent from its file and runs the message as its next
   * prompt. Pi restores its model and level from the file; nothing is re-applied.
   * Holds a place under the limit while it launches, as a start does. Never rejects. */
  private async relaunch(
    main: MainSession,
    stored: Map<string, StoredSubagent>,
    storedSubagent: StoredSubagent & { readonly path: string },
    toolCallId: string,
    message: string,
  ): Promise<MessageAnswer> {
    const setup = this.options.setupOf(main.connection.id)
    if (setup === undefined) return refusal(SUBAGENT_TOOL_MESSAGE, 'the session is not registered')
    const start: Start = { cancelled: false }
    main.starts.add(start)
    this.updateHold(main)
    try {
      const recorder = new SubagentRecorder()
      const holder: { subagent: Subagent | undefined } = { subagent: undefined }
      let established: EstablishedSession
      try {
        const deps = this.subagentDeps(main, recorder, holder, this.options.launchEnvironment())
        const target = { kind: 'open', sessionFile: storedSubagent.path, expectedSessionId: storedSubagent.id } as const
        established = await establishSession({ cwd: main.connection.cwd, mcpServers: setup.mcpServers }, deps, target)
      } catch (error) {
        console.error(subagentLogLine(main.connection.id, `relaunching subagent ${storedSubagent.id} failed: ${asMessage(error)}`))
        return refusal(SUBAGENT_TOOL_MESSAGE, `relaunching the subagent failed: ${asMessage(error)}`)
      }
      if (start.cancelled || main.ended || this.stopped || main.connection.announcedToolCall(toolCallId) === undefined) {
        await this.closeConnection(established.connection)
        return refusal(SUBAGENT_TOOL_MESSAGE, 'the message was cancelled')
      }
      stored.delete(storedSubagent.id)
      const subagent = this.adopt(main, established, storedSubagent.name ?? storedSubagent.id, recorder, holder)
      // Run before the place is given back, so a pending wait never sees nothing running.
      this.run(subagent, message)
      return prompted(subagent)
    } finally {
      main.starts.delete(start)
      this.updateHold(main)
      this.endWaitIfNothingRuns(main)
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
      wait.timer = setTimeout(() => this.reportProgress(main, seconds), Math.min(seconds * MS_PER_SECOND, MAX_TIMER_MS))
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
    if (main.starts.size > 0) lines.push(`- ${main.starts.size} starting`)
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
   * as a prompt's first line names a nameless one. A start passes the `fallback`
   * its first turn may move to. */
  private run(subagent: Subagent, prompt: string, fallback: SubagentModel | null = null): void {
    const main = subagent.main
    // The first report announces the subagent; it precedes every frame bearing its id.
    // A relaunch of one the client was shown keeps its id, so it is only patched.
    const shown = main.announced.has(subagent.id)
    this.beginTurn(subagent, shown ? {} : { title: subagent.title })
    main.announced.add(subagent.id)
    subagent.announced = true
    this.reportTask(subagent, prompt)
    const message = { message: prompt, images: [], firstText: subagent.title, turnStartedAt: main.connection.turnStartedAt }
    const attempt = (): Promise<PromptOutcome> => subagent.connection.runPrompt(message, new AbortController().signal)
    this.awaitTurn(subagent, fallback === null ? attempt() : this.attemptWithFallback(subagent, attempt, fallback))
  }

  /** Attempts a turn once more on `fallback` when its provider failed it before any output. */
  private async attemptWithFallback(subagent: Subagent, attempt: () => Promise<PromptOutcome>, fallback: SubagentModel): Promise<PromptOutcome> {
    const { connection } = subagent
    try {
      return await attempt()
    } catch (error) {
      const requested = currentValue(connection.configOptions, CONFIG_ID_MODEL)
      const canMove = requested !== undefined && requested !== fallback.model && offersModel(connection, fallback.model)
      if (!(error instanceof PiTurnError) || !canMove || subagent.recorder.hasOutput || subagent.stoppedByUser) throw error
      const reason = `${PROVIDER_FAILED_REASON}: ${error.message}`
      console.error(subagentLogLine(subagent.id, `moving from "${requested}" to the fallback "${fallback.model}": ${reason}`))
      try {
        await applyPreset(connection, fallback)
      } catch (moveError) {
        console.error(subagentLogLine(subagent.id, `moving to the fallback model failed: ${asMessage(moveError)}`))
        throw error
      }
      subagent.modelSwitch = { requested, used: fallback.model, reason }
      // A stop between the two attempts finds no turn to abort.
      if (subagent.stoppedByUser) return { stopReason: 'cancelled', usage: undefined }
      return await attempt()
    }
  }

  /** A turn the subagent's Pi starts on its own, as a background exit message does,
   * is a run with no task. Pi already runs it, so the limit cannot refuse it; it
   * counts while it runs. Called inline at `agent_start`, so it must not throw. */
  private selfStarted(subagent: Subagent, outcome: Promise<PromptOutcome>): void {
    if (!this.live.has(subagent) || subagent.main.ended) return
    this.beginTurn(subagent, {})
    this.awaitTurn(subagent, outcome)
  }

  private beginTurn(subagent: Subagent, announce: SubagentPatch): void {
    const wasRunning = subagent.running
    subagent.turns++
    subagent.running = true
    // A turn that starts while the last one finishes its usage reads leaves that one's record.
    if (!wasRunning) {
      subagent.stoppedByUser = false
      subagent.stopping = false
      subagent.recorder.reset()
    }
    this.updateHold(subagent.main)
    if (!wasRunning) this.report(subagent, { ...announce, state: { state: 'running' }, capabilities: { cancel: {} } })
  }

  private awaitTurn(subagent: Subagent, outcome: Promise<PromptOutcome>): void {
    outcome
      .then(
        (ended) => this.finish(subagent, { stopReason: ended.stopReason, usage: ended.usage }),
        (error: unknown) => this.finish(subagent, { error }),
      )
      .catch((error: unknown) => {
        console.error(subagentLogLine(subagent.id, `reporting the finished subagent failed: ${asMessage(error)}`))
      })
  }

  /** Each turn's result goes to the main agent; the subagent is idle once its last turn ends. */
  private finish(subagent: Subagent, ending: TurnEnding): void {
    subagent.turns--
    subagent.running = subagent.turns > 0
    const main = subagent.main
    // A closed subagent's main session is gone or no longer holds it.
    if (this.live.has(subagent) && !main.ended) {
      if ('error' in ending) console.error(subagentLogLine(subagent.id, `the subagent's turn failed: ${asMessage(ending.error)}`))
      const event = finishEvent(subagent, ending)
      subagent.modelSwitch = undefined
      subagent.lastOutcome = event.outcome
      if (!subagent.running) {
        subagent.lastIdleState = idleState(ending)
        this.report(subagent, { state: subagent.lastIdleState, capabilities: { cancel: null } })
      }
      if (event.text !== '') {
        this.send(main.connection.id, {
          sessionUpdate: 'session_message',
          messageId: uuidv7(),
          senderSessionId: subagent.id,
          recipientSessionId: main.connection.id,
          content: [{ type: 'text', text: event.text }],
        }, subagent)
      }
      main.undelivered.push({ finish: event, triggerTurn: !subagent.stoppedByUser })
      this.deliver(main)
      if (subagent.connection.dead !== null && !subagent.running) this.retire(subagent)
    }
    this.updateHold(main)
  }

  // ── ACP surface ─────────────────────────────────────────────────────────────

  /** A subagent's sink: its updates feed the recorder, and for a client that takes
   * subagent sessions they reach it on the subagent's own id once it is announced.
   * Any other client gets its permission requests on the main session's id. */
  private subagentSink(recorder: SubagentRecorder, main: MainSession, holder: { readonly subagent: Subagent | undefined }): ClientSink {
    return {
      update: (sessionId, update) => {
        recorder.observe(update)
        const subagent = holder.subagent
        if (subagent?.announced === true) this.forward(subagent, sessionId, update)
        return Promise.resolve()
      },
      requestPermission: async (params, cancellationSignal) => {
        const sink = main.connection.clientSink
        if (!main.exposed) return await sink.requestPermission({ ...params, sessionId: main.connection.id }, cancellationSignal)
        const subagent = holder.subagent
        if (subagent === undefined || !this.visible(subagent)) return { outcome: { outcome: 'cancelled' } }
        subagent.pendingPermissions++
        this.report(subagent, { state: { state: 'requires_action' } })
        try {
          return await sink.requestPermission(params, cancellationSignal)
        } finally {
          subagent.pendingPermissions--
          if (subagent.pendingPermissions === 0 && subagent.running && !subagent.stopping) this.report(subagent, { state: { state: 'running' } })
        }
      },
    }
  }

  /** What of a subagent's own updates its client is shown: never anything it
   * could only act on in a session it may not address. */
  private forward(subagent: Subagent, sessionId: string, update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (subagent.main.connection.chunkMessageIds) {
          this.send(sessionId, update, subagent)
          return
        }
        // Minted for the recorder; this client did not ask for them.
        const { messageId, ...chunk } = update
        this.send(sessionId, chunk, subagent)
        return
      }
      case 'tool_call':
      case 'tool_call_update':
      case 'usage_update':
      case 'plan':
        this.send(sessionId, update, subagent)
        return
      case 'session_info_update':
        if (typeof update.title === 'string' && update.title !== subagent.shownTitle) {
          subagent.shownTitle = update.title
          this.report(subagent, { title: update.title })
        }
        return
      // The rest a subagent never sends, or the client could act on only by
      // addressing the subagent; the task arrives as a session message.
      case 'user_message_chunk':
      case 'available_commands_update':
      case 'config_option_update':
      case 'current_mode_update':
      case 'plan_update':
      case 'plan_removed':
      case 'notice':
      case 'compaction_update':
      case 'compaction_summary_chunk':
      case 'prompt_suggestions_update':
      case 'cursor_update':
      case 'session_rewound':
      case 'subagent_update':
      case 'session_message':
      case 'session_message_chunk':
        return
    }
    const unrecognized: never = update
    console.error(subagentLogLine(subagent.id, `dropping an unrecognized update: ${JSON.stringify(unrecognized)}`))
  }

  /** A `subagent_update` patch on the subagent's main session. */
  private report(subagent: Subagent, patch: SubagentPatch): void {
    this.send(subagent.main.connection.id, { sessionUpdate: 'subagent_update', sessionId: subagent.id, ...patch }, subagent)
  }

  /** A message to the subagent, as the outgoing view on the main session and the
   * incoming view on the subagent's, each naming the other. */
  private reportTask(subagent: Subagent, text: string): void {
    const mainId = subagent.main.connection.id
    const participants = { senderSessionId: mainId, recipientSessionId: subagent.id }
    const [outgoing, incoming] = [uuidv7(), uuidv7()]
    const content: ContentBlock[] = [{ type: 'text', text }]
    this.send(mainId, { sessionUpdate: 'session_message', messageId: outgoing, ...participants, recipientMessageId: incoming, content }, subagent)
    this.send(subagent.id, { sessionUpdate: 'session_message', messageId: incoming, ...participants, senderMessageId: outgoing, content }, subagent)
  }

  /** Sends one update for a subagent the client is shown; nothing once its main
   * session has ended or the subagent closed. */
  private send(sessionId: string, update: SessionUpdate, subagent: Subagent): void {
    if (!this.visible(subagent)) return
    // One sink for all of them, so they reach the client in the order sent.
    subagent.main.connection.clientSink.update(sessionId, update).catch((error: unknown) => {
      console.error(subagentLogLine(subagent.id, `failed to send ${update.sessionUpdate}: ${asMessage(error)}`))
    })
  }

  private visible(subagent: Subagent): boolean {
    return subagent.main.exposed && !subagent.main.ended && this.live.has(subagent)
  }

  private liveById(sessionId: string): Subagent | undefined {
    return [...this.live].find((subagent) => subagent.id === sessionId)
  }

  // ── Teardown ────────────────────────────────────────────────────────────────

  private close(subagent: Subagent): void {
    if (!this.live.delete(subagent)) return
    subagent.main.subagents.delete(subagent)
    void this.closeConnection(subagent.connection)
  }

  /** A subagent whose Pi exited becomes a stored one with its last outcome, which
   * the next message relaunches from its file. */
  private retire(subagent: Subagent): void {
    this.close(subagent)
    const path = subagent.connection.sessionFilePath
    subagent.main.retired.set(subagent.id, {
      id: subagent.id,
      name: subagent.title,
      // Pi files a session only once its tree holds a message.
      path: path !== undefined && existsSync(path) ? path : undefined,
      outcome: subagent.lastOutcome ?? null,
    })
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

/** The user's stop. A steered message still in Pi's queue would outlive a plain abort. */
function stopTurn(subagent: Subagent): void {
  subagent.stoppedByUser = true
  subagent.stopping = true
  subagent.connection.cancelClearingQueue().catch((error: unknown) => {
    console.error(subagentLogLine(subagent.id, `failed to clear the subagent's queue on cancel: ${asMessage(error)}`))
  })
}

/** A subagent starting or running, or a finish the extension has not taken. */
function isWorking(main: MainSession): boolean {
  return (
    !main.ended &&
    (main.starts.size > 0 || main.undelivered.length > 0 || main.awaitingReopen || [...main.subagents].some((subagent) => subagent.running))
  )
}

function hasWork(main: MainSession): boolean {
  return isWorking(main) || (!main.ended && main.unreported > 0)
}

function currentState(subagent: Subagent): SubagentPatch {
  if (!subagent.running) return { state: subagent.lastIdleState ?? { state: 'idle' }, capabilities: { cancel: null } }
  return { state: { state: subagent.pendingPermissions > 0 ? 'requires_action' : 'running' }, capabilities: { cancel: {} } }
}

function prompted(subagent: Subagent): MessageAnswer {
  return {
    text: `Sent the message to subagent "${subagent.title}" (id ${subagent.id}). Its reply arrives as a message when it finishes.`,
    details: { subagentId: subagent.id, title: subagent.title, delivery: 'prompted' },
  }
}

/** The entries a subagent's session file holds and the messages on its branch;
 * none when it has no file yet or cannot be read, which the replay then skips. */
async function storedHistory(subagentId: string, path: string | undefined): Promise<{ entries: SessionFileEntry[]; messages: ReplayMessage[] }> {
  if (path === undefined) return { entries: [], messages: [] }
  try {
    const entries = await readSessionEntries(path)
    return { entries, messages: branchMessages(entries) }
  } catch (error) {
    console.error(subagentLogLine(subagentId, `reading the subagent's stored history for a replay failed: ${asMessage(error)}`))
    return { entries: [], messages: [] }
  }
}

function idleState(ending: TurnEnding): SubagentState {
  if ('error' in ending) return { state: 'idle', stopReason: 'error', error: { code: JSONRPC_INTERNAL_ERROR, message: asMessage(ending.error) } }
  return { state: 'idle', stopReason: ending.stopReason }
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

function list(main: MainSession, stored: ReadonlyMap<string, StoredSubagent>): ListAnswer {
  const live = [...main.subagents].map((subagent): SubagentListing => {
    const base = { subagentId: subagent.id, title: subagent.title }
    if (subagent.running || subagent.lastOutcome === undefined) return { ...base, state: 'running' }
    return { ...base, state: 'idle', outcome: subagent.lastOutcome }
  })
  const unrun = [...stored.values()].map((subagent): SubagentListing => ({
    subagentId: subagent.id,
    title: subagent.name ?? subagent.id,
    state: 'idle',
    outcome: subagent.outcome,
  }))
  const subagents = [...live, ...unrun]
  const lines = subagents.map((listing) => `- "${listing.title}" (id ${listing.subagentId}): ${listingState(listing)}`)
  return { text: lines.length === 0 ? NO_SUBAGENTS_TEXT : lines.join(LINE_SEPARATOR), details: { subagents } }
}

function listingState(listing: SubagentListing): string {
  if (listing.state === 'running') return 'running'
  if (listing.outcome === null) return UNKNOWN_OUTCOME_TEXT
  if (listing.outcome === SUBAGENT_OUTCOME_USER_STOPPED) return USER_STOPPED_LISTING_TEXT
  return `idle, its last turn ended with ${listing.outcome}`
}

/** Settles the subagent on the model the call names, else the default, else the
 * main session's. The fallback takes the place of one its session does not offer;
 * without it a named model is refused and a default gives way to the main session's. */
async function configure(
  connection: SessionConnection,
  params: StartParams,
  inherited: { readonly model: string | undefined; readonly level: string | undefined },
  models: SubagentModels,
): Promise<Configured> {
  const { fallback } = models
  const requested = params.model ?? models.default?.model ?? inherited.model
  const switchedTo = (used: string | undefined): Configured => ({
    modelSwitch: requested === undefined || used === undefined || used === requested ? undefined : { requested, used, reason: NOT_OFFERED_REASON },
  })
  const offered = requested !== undefined && offersModel(connection, requested)
  if (requested !== undefined && !offered) {
    if (fallback !== null && offersModel(connection, fallback.model)) {
      await applyPreset(connection, fallback)
      return switchedTo(fallback.model)
    }
    if (params.model !== undefined) {
      return { refused: `no model "${params.model}" in this session; valid models: ${listOf(selectValues(connection.configOptions, CONFIG_ID_MODEL))}` }
    }
  }
  if (offered && params.model === undefined && models.default !== null && params.thinkingLevel === undefined) {
    await applyPreset(connection, models.default)
    return switchedTo(requested)
  }
  const model = offered ? requested : inherited.model
  const levelApplied = await applyModel(connection, model, params.thinkingLevel ?? inherited.level)
  if (!levelApplied && params.thinkingLevel !== undefined) {
    const levels = listOf(selectValues(connection.configOptions, CONFIG_ID_THOUGHT_LEVEL))
    return { refused: `model "${currentValue(connection.configOptions, CONFIG_ID_MODEL) ?? NO_VALUES}" has no thinking level "${params.thinkingLevel}"; valid levels: ${levels}` }
  }
  return switchedTo(model)
}

/** Applies the default or the fallback. A level the model lacks is logged and leaves
 * the one Pi resolved, so an outdated setting does not keep a subagent from starting. */
async function applyPreset(connection: SessionConnection, { model, thinkingLevel }: SubagentModel): Promise<void> {
  if (await applyModel(connection, model, thinkingLevel ?? undefined)) return
  const kept = currentValue(connection.configOptions, CONFIG_ID_THOUGHT_LEVEL) ?? NO_VALUES
  console.error(subagentLogLine(connection.id, `model "${model}" has no thinking level "${thinkingLevel}", which ${ENV_SUBAGENT_MODELS} sets for it; keeping "${kept}"`))
}

/** Model first, since a model set re-resolves the level. False when the model has
 * no such level, which keeps the one Pi resolved for it. */
async function applyModel(connection: SessionConnection, model: string | undefined, level: string | undefined): Promise<boolean> {
  if (model !== undefined && currentValue(connection.configOptions, CONFIG_ID_MODEL) !== model) {
    await connection.applyConfigOption(CONFIG_ID_MODEL, model)
  }
  if (level === undefined) return true
  if (!selectValues(connection.configOptions, CONFIG_ID_THOUGHT_LEVEL).includes(level)) return false
  if (currentValue(connection.configOptions, CONFIG_ID_THOUGHT_LEVEL) !== level) {
    await connection.applyConfigOption(CONFIG_ID_THOUGHT_LEVEL, level)
  }
  return true
}

function offersModel(connection: SessionConnection, model: string): boolean {
  return selectValues(connection.configOptions, CONFIG_ID_MODEL).includes(model)
}

function finishEvent(subagent: Subagent, ending: TurnEnding): SubagentFinish {
  const model = subagent.connection.currentModel
  const base = {
    subagentId: subagent.id,
    title: subagent.title,
    text: subagent.recorder.finalText,
    provider: model?.provider ?? null,
    model: model?.id ?? null,
    ...(subagent.modelSwitch === undefined ? {} : { modelSwitch: subagent.modelSwitch }),
  }
  const cost = subagent.recorder.takeTurnCost()
  if ('error' in ending) return { ...base, outcome: SUBAGENT_OUTCOME_ERROR, error: asMessage(ending.error), usage: null }
  const usage = ending.usage === undefined || model === undefined ? null : piUsage(ending.usage, cost)
  const userStopped = subagent.stoppedByUser && ending.stopReason === 'cancelled'
  return { ...base, outcome: userStopped ? SUBAGENT_OUTCOME_USER_STOPPED : ending.stopReason, usage }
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

/** `list_subagents` declares no parameters and runs with whatever the model sent. */
function takesAnyArgs(): Record<string, never> {
  return {}
}

function cancelled(requestId: string): RpcExtensionUIResponse {
  return { type: 'extension_ui_response', id: requestId, cancelled: true }
}
