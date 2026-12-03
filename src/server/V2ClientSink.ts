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
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

interface Hold {
  readonly queue: QueuedUpdate[]
  readonly released: Promise<void>
  readonly release: () => void
}

interface OpenPermission {
  readonly controller: AbortController
  cancelledBySession: boolean
}

interface SessionChannel {
  hold: Hold | null
  /** The foreground state last sent; a permission request blocks only running work. */
  state: ForegroundState['state']
  /** Tool calls announced and not yet given a final status. */
  readonly openToolCalls: Set<string>
  readonly permissions: Set<OpenPermission>
  /** From a cancel until the next prompt: a permission request Pi raises before
   * its abort lands belongs to cancelled work and is denied unsent. */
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
    trackToolCall(channel.openToolCalls, update)
    const hold = channel.hold
    if (hold === null) return this.send(sessionId, translated)
    return new Promise<void>((resolve, reject) => {
      hold.queue.push({ update: translated, resolve, reject })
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
      // A turn's requests, like its updates, wait for its user message.
      await channel.hold?.released
      permission.controller.signal.throwIfAborted()
      if (channel.state === 'running') await this.sendState(sessionId, { state: 'requires_action' })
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

  /** Queues the session's later updates until `release`. */
  hold(sessionId: string): void {
    const channel = this.channel(sessionId)
    channel.cancelling = false
    if (channel.hold !== null) return
    let release = (): void => undefined
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    channel.hold = { queue: [], released, release }
  }

  /** Sends the queued updates in order and resumes direct sending. One synchronous
   * pass: the write queue keeps call order, so nothing sent later overtakes them. */
  release(sessionId: string): void {
    const channel = this.channels.get(sessionId)
    const hold = channel?.hold ?? null
    if (channel === undefined || hold === null) return
    channel.hold = null
    for (const queued of hold.queue) void this.send(sessionId, queued.update).then(queued.resolve, queued.reject)
    hold.release()
  }

  /** Reports an inserted prompt, past any hold. */
  sendUserMessage(sessionId: string, messageId: string, content: acpV2.ContentBlock[]): Promise<void> {
    return this.send(sessionId, { sessionUpdate: 'user_message', messageId, content })
  }

  /** Sends a foreground state snapshot past any hold, and remembers it. */
  sendState(sessionId: string, state: ForegroundState): Promise<void> {
    this.channel(sessionId).state = state.state
    return this.send(sessionId, { sessionUpdate: 'state_update', ...state })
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
    for (const queued of channel.hold?.queue ?? []) queued.resolve()
    channel.hold?.release()
  }

  private channel(sessionId: string): SessionChannel {
    let channel = this.channels.get(sessionId)
    if (channel === undefined) {
      channel = { hold: null, state: 'idle', openToolCalls: new Set(), permissions: new Set(), cancelling: false }
      this.channels.set(sessionId, channel)
    }
    return channel
  }

  private send(sessionId: string, update: acpV2.SessionUpdate): Promise<void> {
    return this.client.notify(acpV2.methods.client.session.update, { sessionId, update })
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
