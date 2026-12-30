import * as acp from '@agentclientprotocol/sdk/unstable'
import type { SessionUpdate, StopReason } from '@agentclientprotocol/sdk/unstable'

import { AGENT_NAME, AGENT_START_GRACE_MS, JSONRPC_INTERNAL_ERROR, MODEL_VALUE_SEPARATOR, PLAN_TOOL, ROAM_PROVIDER_ID } from '../constants.js'
import type { JsonAgentSessionEvent, PromptDisposition } from '../pi/types.js'
import type { ClientSink } from '../server/clientSink.js'
import { asMessage, PiTurnError, toRequestError } from '../server/errors.js'
import { ChunkMessageIds } from './cursors.js'
import {
  answeredByUpdate,
  isShellTool,
  planOfToolResult,
  readableThinking,
  shellLog,
  shellProgress,
  toolCallEnded,
  toolCallProgress,
  toolCallStarted,
} from './mappers.js'

export interface AnnouncedToolCall {
  readonly toolName: string
  readonly args: unknown
}

/** A live turn consuming the turn-scoped Pi events the session router forwards.
 * `SessionConnection` registers exactly one at a time as its `activeTurn`. */
export interface TurnEventSink {
  handleEvent(event: JsonAgentSessionEvent): void
  /** The subprocess died mid-turn; fail the turn with its cause. */
  fail(error: Error): void
  /** A cancel was requested; the turn resolves `cancelled` once it settles. */
  cancel(): void
  /** The session is going away at the client's request, so the turn settles now
   * as `cancelled` rather than waiting for a Pi it will never hear from again.
   * Unlike `fail`, nothing went wrong: the client asked for this. */
  abandon(): void
  /** The input cached at `tool_execution_start` for a tool still running, so a
   * permission request can carry it without the gate re-sending it. Pi emits
   * the start event before it runs the `tool_call` hook, so a miss means the id
   * was never announced this turn. */
  announcedToolCall(toolCallId: string): AnnouncedToolCall | undefined
}

/** Streams a shell call's terminal from its output log. */
export interface TurnTerminals {
  attach(toolCallId: string, logPath: string): void
  /** Sends the log so far. A backgrounded call's terminal stays open until its process exits. */
  finish(toolCallId: string, backgrounded: boolean): TerminalFinish
}

export interface TerminalFinish {
  /** False when the log could not be streamed. */
  readonly streamed: boolean
  /** Sent after the end update: the exit of a process that ended before its call did. */
  readonly exit?: SessionUpdate
}

type MessageUpdate = Extract<JsonAgentSessionEvent, { type: 'message_update' }>['assistantMessageEvent']

export interface TurnHandlerOptions {
  readonly sink: ClientSink
  readonly sessionId: string
  /** The session cwd, where Pi runs every shell command; announced on a shell
   * tool's terminal entry. */
  readonly cwd: string
  readonly graceMs?: number
  /** Re-issues Pi's `abort` when a cancel landed before the turn was running:
   * `session.abort` is a no-op while Pi is still in preflight, so an early cancel
   * has to be re-sent once `agent_start` proves the run is active. */
  readonly requestAbort?: () => void
  /** Mints the `messageId` of each streamed message; absent sends chunks without one. */
  readonly mintMessageId?: (() => string) | undefined
  /** Sees each update as it is sent. */
  readonly onUpdate?: (update: SessionUpdate) => void
  /** Called with each user message Pi reports, as Pi stores it; a run with
   * steered messages reports several. */
  readonly onUserMessage?: (message: unknown) => void
  /** Which subagents a subagent tool's completing update may name; absent names none. */
  readonly sessionReferences?: ((sessionId: string) => boolean) | undefined
  /** Absent streams every shell call from Pi's snapshots. */
  readonly terminals?: TurnTerminals | undefined
  /** Whether Pi runs the plan extension, so each `update_plan` call shows as its plan; absent is false. */
  readonly planTool?: boolean | undefined
}

/** Translates one Pi turn into ACP `session/update`s and a final `StopReason`.
 * Text/thinking deltas stream as chunks; the turn settles on `agent_settled`,
 * whose `aborted` flag (since Pi 1.1.0) reports any abort that ran while the
 * run was active. Otherwise the stop reason captured from the last assistant
 * message decides — or a `RequestError`, since ACP has no errored `StopReason`. */
export class TurnHandler implements TurnEventSink {
  readonly settled: Promise<StopReason>
  readonly startedAt = Date.now()
  private resolve!: (reason: StopReason) => void
  private reject!: (error: Error) => void

  private readonly sink: ClientSink
  private readonly sessionId: string
  private readonly cwd: string
  private readonly graceMs: number
  private readonly requestAbort: (() => void) | undefined
  private readonly messageIds: ChunkMessageIds | undefined
  private readonly onUpdate: ((update: SessionUpdate) => void) | undefined
  private readonly onUserMessage: ((message: unknown) => void) | undefined
  private readonly sessionReferences: ((sessionId: string) => boolean) | undefined
  private readonly terminals: TurnTerminals | undefined
  private readonly planTool: boolean

  private done = false
  private startSeen = false
  private userMessageSeen = false
  private customMessageSeen = false
  private startTimer: NodeJS.Timeout | null = null
  private cancelled = false
  private lastStopReason: string | null = null
  private lastErrorMessage: string | undefined
  private answeredBy: string | undefined
  /** Content indices already streamed via deltas, so `*_end` doesn't re-emit;
   * cleared on each `message_start` because `contentIndex` restarts at 0 per
   * message (a tool loop emits several assistant messages in one turn). */
  private readonly streamedIndices = new Set<number>()
  /** Announced tool calls → the input cached at `tool_execution_start`, since the
   * end event carries no args and an edit diff is built from the input. */
  private readonly announcedToolCalls = new Map<string, AnnouncedToolCall>()
  /** Running shell calls → the output snapshot streamed so far, since a shell
   * partial is cumulative and only its new tail goes out as a delta. */
  private readonly shellOutput = new Map<string, string>()
  /** Shell calls streaming from their log, whose snapshots are ignored. */
  private readonly logBackedCalls = new Set<string>()
  /** Running plan tool calls → their input, announced only if the call sets no plan. */
  private readonly planToolArgs = new Map<string, unknown>()

  constructor(options: TurnHandlerOptions) {
    this.sink = options.sink
    this.sessionId = options.sessionId
    this.cwd = options.cwd
    this.graceMs = options.graceMs ?? AGENT_START_GRACE_MS
    this.requestAbort = options.requestAbort
    this.messageIds = options.mintMessageId === undefined ? undefined : new ChunkMessageIds(options.mintMessageId)
    this.onUpdate = options.onUpdate
    this.onUserMessage = options.onUserMessage
    this.sessionReferences = options.sessionReferences
    this.terminals = options.terminals
    this.planTool = options.planTool === true
    this.settled = new Promise<StopReason>((resolve, reject) => {
      this.resolve = resolve
      this.reject = reject
    })
    // The grace timer or fail() can settle before the caller reaches
    // `await settled` (the ack throws first, or the subprocess dies early); this
    // keeps that from surfacing as an unhandled rejection. The real await still
    // receives the outcome.
    void this.settled.catch(() => undefined)
  }

  /** Applies how Pi dispatched the prompt, called once its ack lands. A cancel
   * sent while the ack was in flight still wins over `handled`. */
  acknowledge(disposition: PromptDisposition): void {
    switch (disposition) {
      case 'started':
        this.armStartTimer()
        return
      case 'handled':
        // An extension command consumed the prompt: no run started, so no
        // `agent_settled` will follow.
        this.finish(() => this.resolve(this.cancelled ? 'cancelled' : 'end_turn'))
        return
      case 'queued':
        this.fail(
          new acp.RequestError(
            JSONRPC_INTERNAL_ERROR,
            'Pi queued the prompt behind a running turn, but the adapter never sends a second prompt while one streams',
          ),
        )
        return
    }
    const unhandled: never = disposition
    this.fail(new acp.RequestError(JSONRPC_INTERNAL_ERROR, `Pi answered the prompt with an unknown disposition ${JSON.stringify(unhandled)}`))
  }

  /** A quiet window after a `started` ack is a protocol error, not a silent
   * empty `end_turn`. */
  private armStartTimer(): void {
    if (this.startSeen || this.done || this.startTimer !== null) return
    this.startTimer = setTimeout(() => {
      this.startTimer = null
      if (this.startSeen || this.done) return
      if (this.cancelled) {
        this.finish(() => this.resolve('cancelled'))
        return
      }
      this.finish(() =>
        this.reject(new acp.RequestError(JSONRPC_INTERNAL_ERROR, 'Pi reported the prompt started, but no turn began')),
      )
    }, this.graceMs)
    this.startTimer.unref()
  }

  /** False until `agent_start`: a prompt an extension command handled without a
   * turn has nothing to title from and no new usage to meter. */
  get startedTurn(): boolean {
    return this.startSeen
  }

  /** False until Pi reports this turn's user message, which it appends to the
   * session file as it reports it. */
  get reportedUserMessage(): boolean {
    return this.userMessageSeen
  }

  /** False until Pi reports an extension's message in this turn, which it stores
   * as its own entry. */
  get reportedCustomMessage(): boolean {
    return this.customMessageSeen
  }

  /** True once `settled` has its outcome; from `agent_settled` on, Pi has
   * written the turn whole. */
  get isSettled(): boolean {
    return this.done
  }

  get isCancelled(): boolean {
    return this.cancelled
  }

  handleEvent(event: JsonAgentSessionEvent): void {
    switch (event.type) {
      case 'agent_start':
        this.startSeen = true
        this.clearStartTimer()
        // A cancel during preflight couldn't reach a running turn; now that one is
        // active, re-issue the abort so it actually stops.
        if (this.cancelled) this.requestAbort?.()
        return
      case 'message_start':
        // The real per-message boundary on the wire: the stream's `start`
        // sub-event is hoisted to this top-level event, never a `message_update`.
        this.streamedIndices.clear()
        this.messageIds?.startMessage()
        return
      case 'message_update':
        this.handleMessageUpdate(event.assistantMessageEvent)
        return
      // A plan tool call shows only as the plan it sets, so it is announced only once it fails to set one.
      case 'tool_execution_start':
        if (this.isPlanToolCall(event.toolName)) this.planToolArgs.set(event.toolCallId, event.args)
        else this.startToolCall(event.toolCallId, event.toolName, event.args)
        return
      case 'tool_execution_update': {
        if (this.isPlanToolCall(event.toolName)) return
        const update = isShellTool(event.toolName)
          ? this.shellProgressUpdate(event.toolCallId, event.partialResult)
          : toolCallProgress(event.toolCallId, event.partialResult)
        if (update !== undefined) this.emitUpdate(update)
        return
      }
      // A gate-blocked tool also ends here: Pi finalizes a blocked call as an
      // immediate error result, so the denial reason arrives as a failed end.
      case 'tool_execution_end': {
        if (this.isPlanToolCall(event.toolName)) {
          const args = this.planToolArgs.get(event.toolCallId)
          this.planToolArgs.delete(event.toolCallId)
          const plan = planOfToolResult(event.result, event.isError)
          if (plan !== undefined) {
            this.emitUpdate(plan)
            return
          }
          this.startToolCall(event.toolCallId, event.toolName, args)
        }
        const cached = this.announcedToolCalls.get(event.toolCallId)
        // Keyed on the attach, not the end's details: a thrown tool error ends with none.
        // A backgrounded call is finished even unattached, so its exit is still awaited.
        const backgrounded = shellLog(event.result)?.background === true
        const finished =
          this.logBackedCalls.has(event.toolCallId) || backgrounded ? this.terminals?.finish(event.toolCallId, backgrounded) : undefined
        this.emitUpdate(
          toolCallEnded({
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            result: event.result,
            isError: event.isError,
            args: cached?.args,
            cwd: this.cwd,
            sessionReferences: this.sessionReferences,
            logStreamed: finished?.streamed === true,
          }),
        )
        if (finished?.exit !== undefined) this.emitUpdate(finished.exit)
        this.announcedToolCalls.delete(event.toolCallId)
        this.shellOutput.delete(event.toolCallId)
        this.logBackedCalls.delete(event.toolCallId)
        return
      }
      case 'message_end':
        // Pi appends the user entry before this frame reaches stdout, so the store
        // leads the flag, never trails it.
        if ('role' in event.message && event.message.role === 'user') {
          this.userMessageSeen = true
          this.onUserMessage?.(event.message)
        }
        if ('role' in event.message && event.message.role === 'custom') this.customMessageSeen = true
        if ('role' in event.message && event.message.role === 'assistant') {
          this.captureStop(event.message.stopReason, event.message.errorMessage)
          if (event.message.provider === ROAM_PROVIDER_ID) this.reportAnsweredBy(event.message.responseModel)
        }
        return
      case 'auto_retry_end':
        if (!event.success && event.finalError !== undefined) this.lastErrorMessage = event.finalError
        return
      case 'compaction_end':
        if (event.errorMessage !== undefined) this.lastErrorMessage = event.errorMessage
        return
      case 'agent_settled':
        this.settle(event.aborted)
        return
      default:
        return
    }
  }

  private reportAnsweredBy(responseModel: string | undefined): void {
    if (responseModel === undefined || responseModel === this.answeredBy) return
    this.answeredBy = responseModel
    this.emitUpdate(answeredByUpdate(`${ROAM_PROVIDER_ID}${MODEL_VALUE_SEPARATOR}${responseModel}`))
  }

  fail(error: Error): void {
    this.finish(() => this.reject(toRequestError(error)))
  }

  cancel(): void {
    this.cancelled = true
  }

  abandon(): void {
    this.finish(() => this.resolve('cancelled'))
  }

  announcedToolCall(toolCallId: string): AnnouncedToolCall | undefined {
    return this.announcedToolCalls.get(toolCallId)
  }

  /** The tool calls announced and not ended yet. */
  runningToolCallIds(): ReadonlySet<string> {
    return new Set(this.announcedToolCalls.keys())
  }

  /** Only `text_*`/`thinking_*`/`toolcall_*` sub-events ride a `message_update`;
   * the union's `start`/`done`/`error` are hoisted to `message_start`/`message_end`
   * by the agent loop and never reach here (hence no arms for them). */
  private handleMessageUpdate(sub: MessageUpdate): void {
    switch (sub.type) {
      case 'text_delta':
        this.streamedIndices.add(sub.contentIndex)
        this.emitChunk('agent_message_chunk', sub.delta)
        return
      case 'thinking_delta':
        this.streamedIndices.add(sub.contentIndex)
        this.emitThought(sub.delta)
        return
      case 'text_end':
        if (!this.streamedIndices.has(sub.contentIndex)) this.emitChunk('agent_message_chunk', sub.content)
        return
      case 'thinking_end':
        if (!this.streamedIndices.has(sub.contentIndex)) this.emitThought(sub.content)
        return
      default:
        return
    }
  }

  /** With the plan extension loaded, Pi refuses any other `update_plan` at startup, so the name is the adapter's. */
  private isPlanToolCall(toolName: string): boolean {
    return this.planTool && toolName === PLAN_TOOL
  }

  private startToolCall(toolCallId: string, toolName: string, args: unknown): void {
    this.announcedToolCalls.set(toolCallId, { toolName, args })
    if (isShellTool(toolName)) this.shellOutput.set(toolCallId, '')
    this.emitUpdate(toolCallStarted({ toolCallId, toolName, args }, this.cwd))
  }

  private emitThought(thinking: string): void {
    const readable = readableThinking(thinking)
    if (readable !== '') this.emitChunk('agent_thought_chunk', readable)
  }

  /** The first partial naming a log moves the call to it for good. */
  private shellProgressUpdate(toolCallId: string, partialResult: unknown): SessionUpdate | undefined {
    if (this.logBackedCalls.has(toolCallId)) return undefined
    const log = this.terminals === undefined ? undefined : shellLog(partialResult)
    if (log !== undefined) {
      this.logBackedCalls.add(toolCallId)
      this.terminals?.attach(toolCallId, log.logPath)
      return undefined
    }
    const progress = shellProgress(toolCallId, partialResult, this.shellOutput.get(toolCallId) ?? '')
    this.shellOutput.set(toolCallId, progress.text)
    return progress.update
  }

  private emitChunk(sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk', text: string): void {
    const messageId = this.messageIds?.idFor(sessionUpdate)
    this.emitUpdate({ sessionUpdate, content: { type: 'text', text }, ...(messageId === undefined ? {} : { messageId }) })
  }

  private emitUpdate(update: SessionUpdate): void {
    if (this.done) return
    this.onUpdate?.(update)
    void this.sink
      .update(this.sessionId, update)
      .catch((error: unknown) => {
        console.error(`[${AGENT_NAME}] [${this.sessionId}] failed to send ${update.sessionUpdate}: ${asMessage(error)}`)
      })
  }

  private captureStop(stopReason: string, errorMessage: string | undefined): void {
    this.lastStopReason = stopReason
    if (errorMessage !== undefined) this.lastErrorMessage = errorMessage
  }

  private settle(aborted: boolean): void {
    if (this.done) return
    // Pi's own `aborted` outranks every inferred signal: it is set whenever an
    // abort ran while the run was active, including one this adapter did not
    // send.
    if (this.cancelled || aborted) {
      this.finish(() => this.resolve('cancelled'))
      return
    }
    if (this.lastStopReason === null) {
      // Every real turn emits an assistant `message_end` before `agent_settled`;
      // a null reason means a Pi-internal failure slipped past without an error
      // frame, and reporting it as `end_turn` would surface a failed turn as a
      // clean one (a failed turn never ends `end_turn`).
      this.finish(() =>
        this.reject(new acp.RequestError(JSONRPC_INTERNAL_ERROR, 'the turn settled without a stop reason')),
      )
      return
    }
    switch (this.lastStopReason) {
      case 'error':
        this.finish(() => this.reject(new PiTurnError(this.lastErrorMessage ?? 'the turn failed')))
        return
      case 'aborted':
        this.finish(() => this.resolve('cancelled'))
        return
      case 'length':
        this.finish(() => this.resolve('max_tokens'))
        return
      default:
        this.finish(() => this.resolve('end_turn'))
    }
  }

  private finish(settle: () => void): void {
    if (this.done) return
    this.done = true
    this.clearStartTimer()
    settle()
  }

  private clearStartTimer(): void {
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer)
      this.startTimer = null
    }
  }
}
