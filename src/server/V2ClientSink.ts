import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  ToolCallStatus,
} from '@agentclientprotocol/sdk/unstable'

import { AGENT_NAME } from '../constants.js'
import { uuidv7 } from '../session/uuidv7.js'
import { toV1PermissionResponse, toV2PermissionRequest, toV2Updates } from '../turn/v2Mappers.js'
import type { ClientSink } from './clientSink.js'
import { asMessage } from './errors.js'

/** A foreground state snapshot the prompt lifecycle and permission requests report. */
export type ForegroundState =
  | { readonly state: 'running' }
  | { readonly state: 'requires_action' }
  | (acpV2.IdleStateUpdate & { readonly state: 'idle' })

interface QueuedUpdate {
  /** Set on a subagent's frame waiting behind its main session's gate. */
  readonly sessionId?: string
  readonly update: acpV2.SessionUpdate
  /** Set on a state update, recorded once the update is delivered. */
  readonly state?: ForegroundState['state']
  /** Records a held tool call frame once it leaves the hold, so an earlier run's
   * end never finishes a tool call the client has not seen. */
  readonly track?: () => void
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

/** Where an inserted prompt's frames go once its message id is known. */
interface InsertionSlot {
  frames: QueuedUpdate[] | undefined
}

interface Hold {
  readonly queue: (QueuedUpdate | InsertionSlot)[]
  readonly released: Promise<void>
  readonly release: () => void
}

/** One prompt insertion's place in its session's frames. */
export interface InsertionHold {
  /** Sends the inserted message, and `state` when given, in this place, then what
   * was held behind it up to the next insertion still open. */
  insert(messageId: string, content: acpV2.ContentBlock[], state?: ForegroundState): Promise<void>
  /** Sends `state` alone in this place, then what was held behind it, for a run no prompt started. */
  report(state: ForegroundState): Promise<void>
  /** Lets what was held behind this place out with nothing inserted. */
  release(): void
}

/** Holds every frame of a session while resumes of it replay and synchronize. */
interface Gate {
  /** Resumes in flight; the last to end opens the gate. */
  resumes: number
  readonly queue: QueuedUpdate[]
  readonly opened: Promise<void>
  readonly open: () => void
}

/** One resume's way past its session's gate, which holds its subagents' frames too. */
export interface ResumeGate {
  /** Sends a replayed or current-state frame ahead of everything held, on the
   * session or on one of its subagents. */
  send(update: acpV2.SessionUpdate, sessionId?: string): Promise<void>
  /** Sends a subagent's current `subagent_update`, and its state on its own session. */
  sendSubagent(patch: acpV2.SubagentUpdate): Promise<void>
  /** Sends the foreground state the client last received, never one still held. */
  sendStateSnapshot(): Promise<void>
  /** Ends this resume's part of the gate; idempotent. */
  open(): void
}

interface OpenPermission {
  readonly controller: AbortController
  cancelledBySession: boolean
}

interface SessionChannel {
  hold: Hold | null
  gate: Gate | null
  /** The foreground state last delivered; a permission request blocks only running work. */
  state: ForegroundState['state']
  /** Tool calls announced and not yet given a final status. */
  readonly openToolCalls: Set<string>
  readonly permissions: Set<OpenPermission>
  /** From a cancel until the next run starts: a permission request Pi raises
   * before its abort lands belongs to cancelled work and is denied unsent. */
  cancelling: boolean
  /** A subagent's main session, set at its announce. The subagent runtime owns
   * its state, and its frames wait behind the main session's gate. */
  parent: string | undefined
  /** Terminals delivered as cancellable and not yet as exited: background processes. */
  readonly terminals: Set<string>
  /** Set once a terminal ran in the background; from then on every state lists background work. */
  hadTerminals: boolean
}

/** The client-bound side of one v2 connection: translates the shared layers' v1
 * updates, and sends the lifecycle's v2-only frames past a turn's held output. */
export class V2ClientSink implements ClientSink {
  private readonly client: acpV2.AgentContext
  private readonly channels = new Map<string, SessionChannel>()

  constructor(client: acpV2.AgentContext) {
    this.client = client
  }

  update(sessionId: string, update: SessionUpdate): Promise<void> {
    let translated: acpV2.SessionUpdate[]
    try {
      translated = toV2Updates(withMessageId(update))
    } catch (error) {
      return Promise.reject(error)
    }
    // A shell progress update the translation empties carries nothing for v2.
    const [first] = translated
    if (first === undefined) return Promise.resolve()
    // A subagent's frames on the main session are not the turn's, so no prompt hold keeps them.
    if (acpV2.SessionUpdate.isSessionMessage(first)) return this.send(sessionId, first)
    if (acpV2.SessionUpdate.isSubagentUpdate(first)) {
      const { sessionId: subagentId, state } = first
      const idle = state === null || state === undefined || !acpV2.StateUpdate.isIdle(state) ? undefined : state
      // A failed turn can leave a permission request open at the client, as a main run's can.
      if (idle?.stopReason === 'error') this.cancelPermissions(subagentId)
      // Its open tool calls end ahead of its idle, as a main run's do; all enqueued at once.
      const finished = idle === undefined ? undefined : this.finishToolCalls(subagentId, idle.stopReason === 'error' ? 'failed' : 'cancelled')
      const sent = this.sendSubagent(sessionId, first, (target, frame, frameState) => this.send(target, frame, frameState))
      return Promise.all([finished, sent]).then(() => undefined)
    }
    const channel = this.channel(sessionId)
    const track = (): void => trackToolCall(channel.openToolCalls, update)
    const hold = channel.hold
    if (hold === null) track()
    const sent = translated.map((frame, index) =>
      hold === null
        ? this.send(sessionId, frame)
        : new Promise<void>((resolve, reject) => {
            hold.queue.push({ update: frame, ...(index === 0 ? { track } : {}), resolve, reject })
          }),
    )
    return Promise.all(sent).then(() => undefined)
  }

  /** Whether the client was last told the terminal runs in the session's background, so it may cancel it. */
  isBackgroundTerminal(sessionId: string, terminalId: string): boolean {
    return this.channels.get(sessionId)?.terminals.has(terminalId) === true
  }

  async requestPermission(
    params: RequestPermissionRequest,
    cancellationSignal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const sessionId = params.sessionId
    const channel = this.channel(sessionId)
    if (channel.cancelling) throw new Error("v2 sink: the session's work was cancelled")
    // The subagent runtime reports a subagent's `requires_action` and `running` itself.
    const ownsState = channel.parent === undefined
    const request = toV2PermissionRequest(params)
    // Registered before any await, so a cancel that lands meanwhile reaches it.
    const permission: OpenPermission = { controller: new AbortController(), cancelledBySession: false }
    channel.permissions.add(permission)
    const forwardAbort = (): void => permission.controller.abort(cancellationSignal.reason)
    if (cancellationSignal.aborted) forwardAbort()
    else cancellationSignal.addEventListener('abort', forwardAbort, { once: true })
    try {
      // A turn's requests, like its updates, wait for its user message and for
      // a resume's replay, which can begin while `requires_action` goes out.
      for (;;) {
        await this.untilSendable(sessionId)
        permission.controller.signal.throwIfAborted()
        if (!ownsState || channel.state !== 'running') break
        await this.sendState(sessionId, { state: 'requires_action' })
      }
      const response = await this.client.request(acpV2.methods.client.session.requestPermission, request, {
        cancellationSignal: permission.controller.signal,
        stopWaitingOnCancel: true,
      })
      return toV1PermissionResponse(response)
    } finally {
      cancellationSignal.removeEventListener('abort', forwardAbort)
      channel.permissions.delete(permission)
      // A cancelled session goes from here straight to `idle`; a denial on
      // timeout lets the turn carry on.
      if (ownsState && channel.permissions.size === 0 && channel.state === 'requires_action' && !permission.cancelledBySession) {
        this.sendState(sessionId, { state: 'running' }).catch((error: unknown) => {
          console.error(sinkLogLine(sessionId, `failed to send state_update: ${asMessage(error)}`))
        })
      }
    }
  }

  /** Starts a run's frames: lifts the cancel of earlier work and holds what
   * follows until the run's prompt is inserted. */
  beginRun(sessionId: string): InsertionHold {
    this.liftCancel(sessionId)
    return this.holdInsertion(sessionId)
  }

  /** Lets the session's permission requests reach the client again after a cancel. */
  liftCancel(sessionId: string): void {
    const channel = this.channels.get(sessionId)
    if (channel !== undefined) channel.cancelling = false
  }

  /** Holds the session's later frames behind an insertion whose message id is
   * still being read. */
  holdInsertion(sessionId: string): InsertionHold {
    const channel = this.channel(sessionId)
    if (channel.hold === null) {
      let release = (): void => undefined
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      channel.hold = { queue: [], released, release }
    }
    const hold = channel.hold
    const slot: InsertionSlot = { frames: undefined }
    hold.queue.push(slot)
    const fill = (frames: QueuedUpdate[]): void => {
      if (slot.frames !== undefined) return
      slot.frames = frames
      // A forgotten session sends nothing more.
      if (this.channels.get(sessionId) !== channel || channel.hold !== hold) {
        for (const queued of frames) queued.resolve()
        return
      }
      this.drain(sessionId, channel, hold)
    }
    const place = (updates: readonly { update: acpV2.SessionUpdate; state?: ForegroundState['state'] }[]): Promise<void> => {
      const frames: QueuedUpdate[] = []
      const sent = updates.map(
        (entry) => new Promise<void>((resolve, reject) => frames.push({ ...entry, resolve, reject })),
      )
      fill(frames)
      return Promise.all(sent).then(() => undefined)
    }
    const stateFrame = (state: ForegroundState) => ({ update: { sessionUpdate: 'state_update' as const, ...state }, state: state.state })
    return {
      insert: (messageId, content, state) =>
        place([
          { update: { sessionUpdate: 'user_message', messageId, content } },
          ...(state === undefined ? [] : [stateFrame(state)]),
        ]),
      report: (state) => place([stateFrame(state)]),
      release: () => fill([]),
    }
  }

  /** Sends the hold's frames in order up to the first insertion still open, and
   * resumes direct sending once none is. One synchronous pass: the write queue
   * keeps call order, so nothing sent later overtakes them. */
  private drain(sessionId: string, channel: SessionChannel, hold: Hold): void {
    for (let head = hold.queue[0]; head !== undefined; head = hold.queue[0]) {
      const queued = 'update' in head ? [head] : head.frames
      if (queued === undefined) return
      hold.queue.shift()
      for (const frame of queued) {
        frame.track?.()
        void this.send(sessionId, frame.update, frame.state).then(frame.resolve, frame.reject)
      }
    }
    channel.hold = null
    hold.release()
  }

  /** Sends a foreground state past any prompt hold; it counts once delivered. */
  sendState(sessionId: string, state: ForegroundState): Promise<void> {
    return this.send(sessionId, { sessionUpdate: 'state_update', ...state }, state.state)
  }

  /** Holds every later frame of the session, prompt lifecycle and permission
   * requests included, until the returned gate opens. Independent of the
   * prompt hold, which drains into it. */
  beginResume(sessionId: string): ResumeGate {
    const channel = this.channel(sessionId)
    if (channel.gate === null) {
      let open = (): void => undefined
      const opened = new Promise<void>((resolve) => {
        open = resolve
      })
      channel.gate = { resumes: 0, queue: [], opened, open }
    }
    const gate = channel.gate
    gate.resumes++
    let ended = false
    // A resume that outlives a `forget` sends nothing more for the session.
    const current = (): boolean => this.channels.get(sessionId) === channel
    return {
      send: (update, target = sessionId) => (current() ? this.deliver(target, update) : Promise.resolve()),
      sendSubagent: (patch) =>
        current() ? this.sendSubagent(sessionId, patch, (target, update, state) => this.deliver(target, update, state)) : Promise.resolve(),
      sendStateSnapshot: () =>
        current() ? this.deliver(sessionId, { sessionUpdate: 'state_update', ...snapshotOf(channel.state) }) : Promise.resolve(),
      open: () => {
        if (ended) return
        ended = true
        gate.resumes--
        if (gate.resumes > 0 || channel.gate !== gate) return
        channel.gate = null
        this.flush(sessionId, gate.queue)
        gate.open()
      },
    }
  }

  /** Gives every tool call still open a final status, ahead of `idle`. */
  async finishToolCalls(sessionId: string, status: 'cancelled' | 'failed'): Promise<void> {
    const open = this.channels.get(sessionId)?.openToolCalls
    if (open === undefined) return
    const toolCallIds = [...open]
    open.clear()
    await Promise.all(
      toolCallIds.map((toolCallId) => this.send(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status })),
    )
  }

  /** Cancels every open permission request of the session with `$/cancel_request`;
   * each rejects at once, which the session layer reads as a denial. */
  cancelPermissions(sessionId: string): void {
    const channel = this.channels.get(sessionId)
    if (channel === undefined) return
    channel.cancelling = true
    for (const permission of channel.permissions) {
      permission.cancelledBySession = true
      permission.controller.abort()
    }
  }

  /** `session/cancel` stops a subagent's work, or each subagent's of a main
   * session; their permission requests go as the session's own do. An idle one
   * has none, and no idle to come would let its next requests through. */
  cancelSubagentPermissions(sessionId: string): void {
    const subagents = this.channels.get(sessionId)?.parent === undefined ? this.subagentsOf(sessionId) : [sessionId]
    for (const subagentId of subagents) {
      if (this.channels.get(subagentId)?.state !== 'idle') this.cancelPermissions(subagentId)
    }
  }

  /** Drops the session's state, its subagents' included. Updates still queued are
   * dropped too: the client closed the session, so nothing more is sent for it. */
  forget(sessionId: string): void {
    const channel = this.channels.get(sessionId)
    if (channel === undefined) return
    for (const subagentId of this.subagentsOf(sessionId)) this.channels.delete(subagentId)
    this.channels.delete(sessionId)
    const { hold, gate } = channel
    channel.hold = null
    channel.gate = null
    const held = (hold?.queue ?? []).flatMap((item) => ('update' in item ? [item] : (item.frames ?? [])))
    for (const queued of [...held, ...(gate?.queue ?? [])]) queued.resolve()
    hold?.release()
    gate?.open()
  }

  /** Drops the channel of a session with nothing held, open or in flight, such
   * as the one a refused resume of an unknown session made. */
  forgetIfUnused(sessionId: string): void {
    const channel = this.channels.get(sessionId)
    if (channel === undefined || channel.hold !== null || channel.gate !== null) return
    if (channel.permissions.size > 0 || channel.openToolCalls.size > 0 || channel.terminals.size > 0) return
    this.channels.delete(sessionId)
  }

  private channel(sessionId: string): SessionChannel {
    let channel = this.channels.get(sessionId)
    if (channel === undefined) {
      channel = {
        hold: null,
        gate: null,
        state: 'idle',
        openToolCalls: new Set(),
        permissions: new Set(),
        cancelling: false,
        parent: undefined,
        terminals: new Set(),
        hadTerminals: false,
      }
      this.channels.set(sessionId, channel)
    }
    return channel
  }

  private subagentsOf(sessionId: string): string[] {
    return [...this.channels].flatMap(([subagentId, channel]) => (channel.parent === sessionId ? [subagentId] : []))
  }

  /** A subagent patch on its main session, then its state, the same snapshot, as
   * the subagent's own `state_update`; the first patch announces the subagent. */
  private sendSubagent(
    mainId: string,
    patch: acpV2.SubagentUpdate,
    through: (sessionId: string, update: acpV2.SessionUpdate, state?: ForegroundState['state']) => Promise<void>,
  ): Promise<void> {
    const subagentId = patch.sessionId
    this.channel(subagentId).parent = mainId
    const sent = [through(mainId, { sessionUpdate: 'subagent_update', ...patch })]
    const state = patch.state
    if (state !== null && state !== undefined) sent.push(through(subagentId, { sessionUpdate: 'state_update', ...state }, foregroundOf(state)))
    return Promise.all(sent).then(() => undefined)
  }

  /** Resolves once neither a prompt hold nor a resume gate holds the session. */
  private async untilSendable(sessionId: string): Promise<void> {
    for (;;) {
      const waiting = this.channels.get(sessionId)?.hold?.released ?? this.gateOf(sessionId)?.opened
      if (waiting === undefined) return
      await waiting
    }
  }

  /** A subagent's frames wait behind its main session's gate, so a resume's
   * replay of it comes first and its announce never trails them. */
  private gateOf(sessionId: string): Gate | null {
    const channel = this.channels.get(sessionId)
    if (channel === undefined) return null
    return channel.gate ?? (channel.parent === undefined ? null : (this.channels.get(channel.parent)?.gate ?? null))
  }

  /** The lowest send level: a resume's gate holds everything that reaches it. */
  private send(sessionId: string, update: acpV2.SessionUpdate, state?: ForegroundState['state']): Promise<void> {
    const gate = this.gateOf(sessionId)
    if (gate === null) return this.deliverLive(sessionId, update, state)
    return new Promise<void>((resolve, reject) => {
      gate.queue.push({ sessionId, update, ...(state === undefined ? {} : { state }), resolve, reject })
    })
  }

  /** One synchronous pass: the write queue keeps call order, so nothing sent
   * later overtakes the queued updates. */
  private flush(sessionId: string, queue: readonly QueuedUpdate[]): void {
    for (const queued of queue) {
      void this.deliverLive(queued.sessionId ?? sessionId, queued.update, queued.state).then(queued.resolve, queued.reject)
    }
  }

  /** A subagent's state that starts or ends its work changes its main session's
   * background, so the main session's own state goes out again with the new list,
   * as a session's own does once a background terminal joins or leaves it. */
  private deliverLive(sessionId: string, update: acpV2.SessionUpdate, state?: ForegroundState['state']): Promise<void> {
    const channel = this.channels.get(sessionId)
    const parent = state === undefined ? undefined : channel?.parent
    const wasWorking = channel?.state !== 'idle'
    const { sent, terminalsChanged } = this.deliverRecording(sessionId, update, state)
    if (terminalsChanged) this.resendState(sessionId)
    const parentState = parent === undefined ? undefined : this.channels.get(parent)?.state
    if (parent === undefined || parentState === undefined || (state !== 'idle') === wasWorking) return sent
    this.resendState(parent)
    return sent
  }

  /** The state the session last delivered, again, with its current background. */
  private resendState(sessionId: string): void {
    this.deliver(sessionId, { sessionUpdate: 'state_update', ...snapshotOf(this.channel(sessionId).state) }).catch((error: unknown) => {
      console.error(sinkLogLine(sessionId, `failed to send state_update: ${asMessage(error)}`))
    })
  }

  /** A replayed frame records what the client holds like a live one, with no
   * snapshot of its own: the resume sends one after the replay. */
  private deliver(sessionId: string, update: acpV2.SessionUpdate, state?: ForegroundState['state']): Promise<void> {
    return this.deliverRecording(sessionId, update, state).sent
  }

  /** The background terminals change only as their frames go out, never while they
   * wait in a hold, so a state lists a terminal once it is announced and drops it
   * once its exit is out. */
  private deliverRecording(
    sessionId: string,
    update: acpV2.SessionUpdate,
    state?: ForegroundState['state'],
  ): { readonly sent: Promise<void>; readonly terminalsChanged: boolean } {
    if (state !== undefined) {
      const channel = this.channel(sessionId)
      channel.state = state
      // A cancel of a subagent's work holds its permission requests until that work has ended.
      if (state === 'idle' && channel.parent !== undefined) channel.cancelling = false
    }
    const terminalsChanged = acpV2.SessionUpdate.isTerminalUpdate(update) && recordTerminal(this.channel(sessionId), update)
    const sent = this.client.notify(acpV2.methods.client.session.update, { sessionId, update: this.withBackground(sessionId, update) })
    return { sent, terminalsChanged }
  }

  /** A session that has had subagents or background terminals reports its
   * background work on every state it sends: the subagents that work, from the
   * state each last delivered, and the terminals still running. */
  private withBackground(sessionId: string, update: acpV2.SessionUpdate): acpV2.SessionUpdate {
    if (!acpV2.SessionUpdate.isStateUpdate(update)) return update
    const subagents = this.subagentsOf(sessionId)
    const channel = this.channels.get(sessionId)
    if (subagents.length === 0 && channel?.hadTerminals !== true) return update
    const background = [
      ...subagents
        .filter((subagentId) => this.channels.get(subagentId)?.state !== 'idle')
        .map((subagentId): acpV2.BackgroundWork => ({ type: 'subagent', sessionId: subagentId })),
      ...[...(channel?.terminals ?? [])].map((terminalId): acpV2.BackgroundWork => ({ type: 'terminal', terminalId })),
    ]
    return { ...update, background }
  }
}

/** A terminal joins the background when it becomes cancellable and leaves at its
 * exit. True when the set changed. */
function recordTerminal(channel: SessionChannel, update: acpV2.TerminalUpdate): boolean {
  const { terminalId } = update
  if (update.exitStatus !== undefined && update.exitStatus !== null) return channel.terminals.delete(terminalId)
  if (update.capabilities?.cancel === undefined || update.capabilities.cancel === null || channel.terminals.has(terminalId)) return false
  channel.terminals.add(terminalId)
  channel.hadTerminals = true
  return true
}

/** The runtime reports only these three states, which the mapper alone translates. */
function foregroundOf(state: acpV2.StateUpdate): ForegroundState['state'] | undefined {
  if (acpV2.StateUpdate.isRunning(state)) return 'running'
  if (acpV2.StateUpdate.isRequiresAction(state)) return 'requires_action'
  if (acpV2.StateUpdate.isIdle(state)) return 'idle'
  return undefined
}

/** A snapshot reports a state, never a completion, so an idle one has no stop reason. */
function snapshotOf(state: ForegroundState['state']): ForegroundState {
  switch (state) {
    case 'running':
      return { state: 'running' }
    case 'requires_action':
      return { state: 'requires_action' }
    case 'idle':
      return { state: 'idle' }
  }
}

/** Only a whole single-chunk text (a built-in command's reply) arrives without an id. */
function withMessageId(update: SessionUpdate): SessionUpdate {
  if (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_thought_chunk') return update
  if (typeof update.messageId === 'string' && update.messageId !== '') return update
  return { ...update, messageId: uuidv7() }
}

function trackToolCall(open: Set<string>, update: SessionUpdate): void {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
  if (isFinal(update.status)) open.delete(update.toolCallId)
  else if (update.sessionUpdate === 'tool_call') open.add(update.toolCallId)
}

function isFinal(status: ToolCallStatus | null | undefined): boolean {
  if (status === null || status === undefined) return false
  switch (status) {
    case 'pending':
    case 'in_progress':
      return false
    case 'completed':
    case 'failed':
      return true
  }
}

function sinkLogLine(sessionId: string, message: string): string {
  return `[${AGENT_NAME}] [${sessionId}] v2 sink: ${message}`
}
