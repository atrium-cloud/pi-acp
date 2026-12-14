import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  ToolCallStatus,
} from '@agentclientprotocol/sdk/unstable'

import { AGENT_NAME } from '../constants.js'
import { uuidv7 } from '../session/uuidv7.js'
import { toV1PermissionResponse, toV2PermissionRequest, toV2Update } from '../turn/v2Mappers.js'
import type { ClientSink } from './clientSink.js'
import { asMessage } from './errors.js'

/** A foreground state snapshot the prompt lifecycle and permission requests report. */
export type ForegroundState =
  | { readonly state: 'running' }
  | { readonly state: 'requires_action' }
  | (acpV2.IdleStateUpdate & { readonly state: 'idle' })

interface QueuedUpdate {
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

/** One resume's way past its session's gate. */
export interface ResumeGate {
  /** Sends a replayed or current-state frame ahead of everything held. */
  send(update: acpV2.SessionUpdate): Promise<void>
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
    let translated: acpV2.SessionUpdate
    try {
      translated = toV2Update(withMessageId(update))
    } catch (error) {
      return Promise.reject(error)
    }
    // A shell progress update carries only Zed terminal `_meta`, which v2 drops.
    if (carriesNothing(translated)) return Promise.resolve()
    const channel = this.channel(sessionId)
    const track = (): void => trackToolCall(channel.openToolCalls, update)
    const hold = channel.hold
    if (hold === null) {
      track()
      return this.send(sessionId, translated)
    }
    return new Promise<void>((resolve, reject) => {
      hold.queue.push({ update: translated, track, resolve, reject })
    })
  }

  async requestPermission(
    params: RequestPermissionRequest,
    cancellationSignal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const sessionId = params.sessionId
    const channel = this.channel(sessionId)
    if (channel.cancelling) throw new Error("v2 sink: the session's work was cancelled")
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
        await untilSendable(channel)
        permission.controller.signal.throwIfAborted()
        if (channel.state !== 'running') break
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
      if (channel.permissions.size === 0 && channel.state === 'requires_action' && !permission.cancelledBySession) {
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
      send: (update) => (current() ? this.deliver(sessionId, update) : Promise.resolve()),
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

  /** Drops the session's state. Updates still queued are dropped too: the client
   * closed the session, so nothing more is sent for it. */
  forget(sessionId: string): void {
    const channel = this.channels.get(sessionId)
    if (channel === undefined) return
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
    if (channel.permissions.size > 0 || channel.openToolCalls.size > 0) return
    this.channels.delete(sessionId)
  }

  private channel(sessionId: string): SessionChannel {
    let channel = this.channels.get(sessionId)
    if (channel === undefined) {
      channel = { hold: null, gate: null, state: 'idle', openToolCalls: new Set(), permissions: new Set(), cancelling: false }
      this.channels.set(sessionId, channel)
    }
    return channel
  }

  /** The lowest send level: a resume's gate holds everything that reaches it. */
  private send(sessionId: string, update: acpV2.SessionUpdate, state?: ForegroundState['state']): Promise<void> {
    const gate = this.channels.get(sessionId)?.gate ?? null
    if (gate === null) return this.deliver(sessionId, update, state)
    return new Promise<void>((resolve, reject) => {
      gate.queue.push({ update, ...(state === undefined ? {} : { state }), resolve, reject })
    })
  }

  /** One synchronous pass: the write queue keeps call order, so nothing sent
   * later overtakes the queued updates. */
  private flush(sessionId: string, queue: readonly QueuedUpdate[]): void {
    for (const queued of queue) void this.deliver(sessionId, queued.update, queued.state).then(queued.resolve, queued.reject)
  }

  private deliver(sessionId: string, update: acpV2.SessionUpdate, state?: ForegroundState['state']): Promise<void> {
    if (state !== undefined) this.channel(sessionId).state = state
    return this.client.notify(acpV2.methods.client.session.update, { sessionId, update })
  }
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

/** Resolves once neither a prompt hold nor a resume gate holds the session. */
async function untilSendable(channel: SessionChannel): Promise<void> {
  for (;;) {
    const waiting = channel.hold?.released ?? channel.gate?.opened
    if (waiting === undefined) return
    await waiting
  }
}

/** Only a whole single-chunk text (a built-in command's reply) arrives without an id. */
function withMessageId(update: SessionUpdate): SessionUpdate {
  if (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_thought_chunk') return update
  if (typeof update.messageId === 'string' && update.messageId !== '') return update
  return { ...update, messageId: uuidv7() }
}

function carriesNothing(update: acpV2.SessionUpdate): boolean {
  return (
    acpV2.SessionUpdate.isToolCallUpdate(update) &&
    Object.keys(update).every((key) => key === 'sessionUpdate' || key === 'toolCallId')
  )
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
