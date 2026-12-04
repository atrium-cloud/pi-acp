import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'

import {
  AGENT_NAME,
  AGENT_TITLE,
  AGENT_VERSION,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_RESOURCE_NOT_FOUND,
  LAUNCH_ENV_METHOD,
  META_KEY_LAUNCH_ENV,
  META_KEY_LAUNCH_ENV_NAMESPACE,
} from '../constants.js'
import { PiRpcError } from '../pi/errors.js'
import type { SteerDisposition } from '../pi/types.js'
import { parseBuiltinCommand } from '../session/builtinCommands.js'
import type { PromptInsertion, PromptOutcome, SessionConnection } from '../session/SessionConnection.js'
import { uuidv7 } from '../session/uuidv7.js'
import { type FlattenedPrompt, flattenPromptContent } from '../turn/promptContent.js'
import {
  toV1ContentBlocks,
  toV1McpServers,
  toV2Commands,
  toV2ConfigOptions,
  toV2Replay,
  toV2SessionList,
} from '../turn/v2Mappers.js'
import { asMessage, toRequestError } from './errors.js'
import type { PiAcpServer } from './PiAcpServer.js'
import { type ForegroundState, type InsertionHold, type ResumeGate, V2ClientSink } from './V2ClientSink.js'

const PROMPT_METHOD = acpV2.methods.agent.session.prompt
const NEW_SESSION_METHOD = acpV2.methods.agent.session.new
const RESUME_SESSION_METHOD = acpV2.methods.agent.session.resume

/** Unlike v1, v2 gates stdio behind a capability too; both are served. */
const MCP_CAPABILITIES: acpV2.McpCapabilities = { stdio: {}, http: {} }

/** Where a prompt not answered yet stands, which decides what its `$/cancel_request` does. */
type PromptPlace =
  | { readonly kind: 'held' }
  | { readonly kind: 'steered' }
  | { readonly kind: 'running'; readonly abort: AbortController }
  | { readonly kind: 'inserted' }

/** A `session/prompt` until it is answered. */
interface PendingPrompt {
  readonly content: acpV2.ContentBlock[]
  readonly prompt: FlattenedPrompt
  readonly signal: AbortSignal
  place: PromptPlace
  readonly answer: (messageId: string) => void
  readonly refuse: (error: unknown) => void
}

/** A prompt sent to Pi with `steer` that Pi has not reported as a user message. */
interface SteeredPrompt {
  readonly pending: PendingPrompt
  /** Pi acked the steer as queued. */
  acked: boolean
  /** A `session/cancel` came after it, so it is answered -32800 if Pi gives it back. */
  covered: boolean
}

/** The foreground run in flight, started by one prompt. */
interface Run {
  readonly connection: SessionConnection
  /** Set once Pi reports the run's own prompt as inserted. */
  inserted: boolean
  /** Every insertion reported during the run. Never reject. */
  readonly insertions: Promise<void>[]
  /** Set by `session/cancel`; no prompt steers into cancelled work. */
  cancelled: boolean
  /** Resolves once the run's final frames are sent. Never rejects. */
  settled: Promise<void>
}

/** A session's prompts: at most one run in flight, plus prompts not inserted yet. */
interface SessionPrompts {
  run: Run | undefined
  /** Prompts waiting for the run in flight to end, in the order received. */
  readonly held: PendingPrompt[]
  /** Oldest first: Pi reports steered messages in the order it queued them. */
  readonly steered: SteeredPrompt[]
  /** Steer acks and queue clears in flight. Never rejects. */
  queueWork: Promise<void>
}

type TurnEnding = { readonly outcome: PromptOutcome } | { readonly error: unknown }

/** The ACP v2 agent over the shared `PiAcpServer`, one per connection. v2's own
 * prompt lifecycle lives here: `session/prompt` is answered at insertion and the
 * turn's end is reported as an `idle` state update. */
export class PiAcpV2Agent {
  private readonly server: PiAcpServer
  private sink: V2ClientSink | undefined
  private readonly prompts = new Map<string, SessionPrompts>()

  constructor(server: PiAcpServer) {
    this.server = server
  }

  register(app: acpV2.AgentApp): acpV2.AgentApp {
    return (
      app
        // Each handler gets a fresh client context; the connection's own lives as long as it does.
        .onConnect((connection) => {
          this.sink = new V2ClientSink(connection.client)
        })
        .onRequest(acpV2.methods.agent.initialize, () => this.initialize())
        .onRequest(acpV2.methods.agent.session.new, (context) => guard(() => this.newSession(context.params)))
        .onRequest(acpV2.methods.agent.session.resume, (context) => guard(() => this.resumeSession(context.params)))
        .onRequest(acpV2.methods.agent.session.list, (context) => guard(() => this.listSessions(context.params)))
        .onRequest(acpV2.methods.agent.session.setConfigOption, (context) =>
          guard(() => this.setConfigOption(context.params)),
        )
        .onRequest(acpV2.methods.agent.session.prompt, (context) => guard(() => this.prompt(context)))
        .onNotification(acpV2.methods.agent.session.cancel, (context) => {
          this.cancel(context.params.sessionId)
        })
        .onRequest(acpV2.methods.agent.session.close, (context) => guard(() => this.closeSession(context.params.sessionId)))
        .onRequest(acpV2.methods.agent.session.delete, (context) =>
          guard(() => this.deleteSession(context.params.sessionId)),
        )
        .onRequest(
          LAUNCH_ENV_METHOD,
          { parse: (params) => this.server.parseLaunchEnvironment(params) },
          (context) => this.server.setLaunchEnvironment(context.params),
        )
    )
  }

  /** Resolves once the session has no run in flight and the answers to its
   * prompts are on the wire. Runs follow one another from held prompts, so each
   * is awaited until none starts. */
  async promptSettled(sessionId: string): Promise<void> {
    for (let run = this.prompts.get(sessionId)?.run; run !== undefined; run = this.prompts.get(sessionId)?.run) {
      await run.settled
    }
    // An answer is written a few promise hops after the prompt is answered.
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  private initialize(): acpV2.InitializeResponse {
    this.server.setClientProfile({ notices: true, cursors: false, chunkMessageIds: true })
    return {
      protocolVersion: acpV2.PROTOCOL_VERSION,
      info: { name: AGENT_NAME, title: AGENT_TITLE, version: AGENT_VERSION },
      capabilities: {
        // Text and resource links are baseline; audio is not supported.
        session: { prompt: { image: {}, embeddedContext: {} }, mcp: MCP_CAPABILITIES, delete: {} },
        _meta: { [META_KEY_LAUNCH_ENV_NAMESPACE]: { [META_KEY_LAUNCH_ENV]: {} } },
      },
    }
  }

  private async newSession(params: acpV2.NewSessionRequest): Promise<acpV2.NewSessionResponse> {
    assertSupportedSetup(NEW_SESSION_METHOD, params)
    const additionalDirectories = params.additionalDirectories
    const created = await this.server.newSession({
      params: {
        cwd: params.cwd,
        mcpServers: toV1McpServers(params.mcpServers),
        ...(additionalDirectories === undefined ? {} : { additionalDirectories }),
      },
      sink: this.requireSink(),
    })
    const connection = this.server.connectionOf(created.sessionId)
    if (connection === undefined) {
      throw new acpV2.RequestError(JSONRPC_INTERNAL_ERROR, `${NEW_SESSION_METHOD}: the new session is not registered`)
    }
    return {
      sessionId: created.sessionId,
      configOptions: toV2ConfigOptions(created.configOptions ?? []),
      availableCommands: toV2Commands(connection.availableCommands),
    }
  }

  /** Opens the session or reattaches a live one, replays its history when asked,
   * and synchronizes its current state, all ahead of the response. From the
   * request until the state snapshot, every other frame of the session waits. */
  private async resumeSession(params: acpV2.ResumeSessionRequest): Promise<acpV2.ResumeSessionResponse> {
    const replay = replayRequested(params.replayFrom)
    assertSupportedSetup(RESUME_SESSION_METHOD, params)
    const sessionId = params.sessionId
    const sink = this.requireSink()
    // No await before the gate: nothing of the session goes out between the request and it.
    const gate = sink.beginResume(sessionId)
    try {
      return await this.resumeBehind(gate, params, replay)
    } finally {
      gate.open()
      if (this.server.connectionOf(sessionId) === undefined) sink.forgetIfUnused(sessionId)
    }
  }

  private async resumeBehind(
    gate: ResumeGate,
    params: acpV2.ResumeSessionRequest,
    replay: boolean,
  ): Promise<acpV2.ResumeSessionResponse> {
    const sessionId = params.sessionId
    const additionalDirectories = params.additionalDirectories
    try {
      await this.server.resumeSession({
        params: {
          sessionId,
          cwd: params.cwd,
          mcpServers: toV1McpServers(params.mcpServers),
          ...(additionalDirectories === undefined ? {} : { additionalDirectories }),
        },
        sink: this.requireSink(),
      })
    } catch (error) {
      // The core names a missing stored session in `data.uri`; v2 asks for `data.sessionId`.
      if (error instanceof acpV2.RequestError && error.code === JSONRPC_RESOURCE_NOT_FOUND) {
        throw acpV2.RequestError.sessionNotFound(sessionId)
      }
      throw error
    }
    const connection = this.server.connectionOf(sessionId)
    if (connection === undefined) {
      throw new acpV2.RequestError(JSONRPC_INTERNAL_ERROR, `${RESUME_SESSION_METHOD}: the resumed session is not registered`)
    }
    if (replay) {
      try {
        for (const update of toV2Replay(await connection.historyUpdates(), uuidv7)) await gate.send(update)
      } catch (error) {
        throw new acpV2.RequestError(JSONRPC_INTERNAL_ERROR, `${RESUME_SESSION_METHOD}: replaying the history failed: ${asMessage(error)}`)
      }
      await gate.send({ sessionUpdate: 'replay_complete' })
    }
    const title = connection.title
    if (title !== undefined) await gate.send({ sessionUpdate: 'session_info_update', title })
    await gate.sendStateSnapshot()
    return {
      configOptions: toV2ConfigOptions(connection.configOptions),
      availableCommands: toV2Commands(connection.availableCommands),
    }
  }

  private async listSessions(params: acpV2.ListSessionsRequest): Promise<acpV2.ListSessionsResponse> {
    const listed = await this.server.listSessions({ params: { cwd: params.cwd ?? null, cursor: params.cursor ?? null } })
    return toV2SessionList(listed)
  }

  private async setConfigOption(
    params: acpV2.SetSessionConfigOptionRequest,
  ): Promise<acpV2.SetSessionConfigOptionResponse> {
    const sessionId = params.sessionId
    if (this.server.connectionOf(sessionId) === undefined) throw acpV2.RequestError.sessionNotFound(sessionId)
    if (!acpV2.SetSessionConfigOptionRequest.isId(params)) {
      throw invalidParams(`${acpV2.methods.agent.session.setConfigOption}: ${params.type} config option values are not offered`)
    }
    const applied = await this.server.setConfigOption({
      params: { sessionId, configId: params.configId, value: params.value },
    })
    return { configOptions: toV2ConfigOptions(applied.configOptions) }
  }

  private async prompt(context: acpV2.AgentRequestContext<acpV2.PromptRequest>): Promise<acpV2.PromptResponse> {
    const { sessionId, prompt: content } = context.params
    // Captured once: a close drops the session from the server before its run settles.
    const connection = this.server.connectionOf(sessionId)
    if (connection === undefined) throw acpV2.RequestError.sessionNotFound(sessionId)
    const prompt = flattenPromptContent(toV1ContentBlocks(content))
    let session = this.prompts.get(sessionId)
    if (session === undefined) {
      session = { run: undefined, held: [], steered: [], queueWork: Promise.resolve() }
      this.prompts.set(sessionId, session)
    }
    const prompts = session
    const signal = context.signal
    return await new Promise<acpV2.PromptResponse>((resolve, reject) => {
      // The request signal goes inert once the response is written.
      const onCancelRequest = (): void => this.cancelRequest(prompts, pending)
      const done = (): void => {
        pending.place = { kind: 'inserted' }
        signal.removeEventListener('abort', onCancelRequest)
      }
      const pending: PendingPrompt = {
        content,
        prompt,
        signal,
        place: { kind: 'held' },
        answer: (messageId) => {
          done()
          resolve({ messageId })
        },
        refuse: (error) => {
          done()
          reject(error)
        },
      }
      signal.addEventListener('abort', onCancelRequest, { once: true })
      this.accept(sessionId, prompts, connection, pending)
    })
  }

  /** Starts a run with the prompt, steers it into the run in flight, or holds it. */
  private accept(sessionId: string, session: SessionPrompts, connection: SessionConnection, pending: PendingPrompt): void {
    if (pending.signal.aborted) {
      pending.refuse(cancelledBeforeInsertion())
      return
    }
    const run = session.run
    if (run === undefined) this.startRun(sessionId, session, connection, pending)
    else if (canSteer(session, run, pending)) this.steer(sessionId, session, run, pending)
    else holdPrompts(session, [pending], 'back')
  }

  private startRun(sessionId: string, session: SessionPrompts, connection: SessionConnection, pending: PendingPrompt): void {
    const sink = this.requireSink()
    const hold = sink.beginRun(sessionId)
    const abort = new AbortController()
    if (pending.signal.aborted) abort.abort()
    pending.place = { kind: 'running', abort }
    const run: Run = { connection, inserted: false, insertions: [], cancelled: false, settled: Promise.resolve() }
    session.run = run
    const onUserMessage = (insertion: PromptInsertion): void => {
      if (!run.inserted) {
        run.inserted = true
        // From insertion on, only `session/cancel` stops the work.
        pending.place = { kind: 'inserted' }
        this.insert(sessionId, run, { pending, hold, stored: insertion === 'stored', state: { state: 'running' } })
        return
      }
      if (insertion === 'stored') this.insertSteered(sessionId, session, run)
    }
    const outcome = this.server.promptSession({ sessionId, prompt: pending.prompt, signal: abort.signal, sink, onUserMessage })
    run.settled = this.settle({ sessionId, session, run, outcome, pending, hold })
  }

  /** Reports an inserted prompt in its hold's place, then answers it. An inserted
   * prompt is never answered with an error, so a failed id read falls back to a
   * minted id. The id read starts here, while Pi's report is the latest. */
  private insert(
    sessionId: string,
    run: Run,
    insertion: { pending: PendingPrompt; hold: InsertionHold; stored: boolean; state?: ForegroundState },
  ): void {
    const { pending, hold, state } = insertion
    const messageId = insertion.stored ? storedMessageId(sessionId, run.connection) : Promise.resolve(uuidv7())
    run.insertions.push(
      messageId.then(async (id) => {
        try {
          await hold.insert(id, pending.content, state)
        } catch (error) {
          console.error(lifecycleLogLine(sessionId, `failed to report the inserted prompt: ${asMessage(error)}`))
        }
        pending.answer(id)
      }),
    )
  }

  /** Pi reported a user message after the run's own: the oldest steered prompt landed. */
  private insertSteered(sessionId: string, session: SessionPrompts, run: Run): void {
    const steered = session.steered.shift()
    if (steered === undefined) {
      console.error(lifecycleLogLine(sessionId, 'ignoring a user message Pi reported that no steered prompt accounts for'))
      return
    }
    steered.pending.place = { kind: 'inserted' }
    // No state goes with it: the run already reports one, `requires_action` included.
    this.insert(sessionId, run, { pending: steered.pending, hold: this.requireSink().holdInsertion(sessionId), stored: true })
  }

  private steer(sessionId: string, session: SessionPrompts, run: Run, pending: PendingPrompt): void {
    const steered: SteeredPrompt = { pending, acked: false, covered: false }
    pending.place = { kind: 'steered' }
    session.steered.push(steered)
    const acked = run.connection.steer(pending.prompt).then(
      (disposition) => this.steerAcked(sessionId, session, run, steered, disposition),
      (error: unknown) => this.steerFailed(sessionId, session, steered, error),
    )
    trackQueueWork(session, acked)
  }

  private steerAcked(
    sessionId: string,
    session: SessionPrompts,
    run: Run,
    steered: SteeredPrompt,
    disposition: SteerDisposition,
  ): void {
    switch (disposition) {
      case 'queued':
        steered.acked = true
        return
      case 'handled':
        // An extension's input handler consumed it, so it is inserted unstored, like a handled prompt.
        if (!withdraw(session.steered, steered)) return
        steered.pending.place = { kind: 'inserted' }
        this.insert(sessionId, run, { pending: steered.pending, hold: this.requireSink().holdInsertion(sessionId), stored: false })
        return
    }
  }

  /** Only Pi's own refusal says the prompt never queued; after any other failure it may have. */
  private steerFailed(sessionId: string, session: SessionPrompts, steered: SteeredPrompt, error: unknown): void {
    if (!withdraw(session.steered, steered)) return
    if (!(error instanceof PiRpcError)) {
      // A close stops the transport under a steer in flight; that prompt was dropped, not failed.
      const closed = this.server.connectionOf(sessionId) === undefined
      steered.pending.refuse(closed ? cancelledBeforeInsertion() : toRequestError(error))
      return
    }
    if (steered.covered) {
      steered.pending.refuse(cancelledBeforeInsertion())
      return
    }
    console.error(lifecycleLogLine(sessionId, 'Pi refused to steer a prompt into the running turn; holding it'))
    holdPrompts(session, [steered.pending], 'front')
  }

  /** `$/cancel_request` withdraws a held prompt and cancels a run its prompt
   * started until insertion. A steered prompt is in Pi's queue and stays there. */
  private cancelRequest(session: SessionPrompts, pending: PendingPrompt): void {
    switch (pending.place.kind) {
      case 'held':
        withdraw(session.held, pending)
        pending.refuse(cancelledBeforeInsertion())
        return
      case 'running':
        pending.place.abort.abort()
        return
      case 'steered':
      case 'inserted':
        return
    }
  }

  /** Answers a run's prompt that never got inserted, or reports the run's end,
   * then hands the session to its next held prompt. */
  private async settle(turn: {
    readonly sessionId: string
    readonly session: SessionPrompts
    readonly run: Run
    readonly outcome: Promise<PromptOutcome>
    readonly pending: PendingPrompt
    readonly hold: InsertionHold
  }): Promise<void> {
    const { sessionId, session, run } = turn
    const sink = this.requireSink()
    let ending: TurnEnding
    try {
      ending = { outcome: await turn.outcome }
    } catch (error) {
      ending = { error }
    }
    try {
      await queueSettled(session)
      if (session.steered.length > 0 && this.isLive(sessionId, run)) await this.reclaimLeftSteers(sessionId, session, run)
      if (!run.inserted) {
        turn.hold.release()
        turn.pending.refuse(notInsertedError(ending))
        return
      }
      await Promise.all(run.insertions)
      // A prompt response is written a few promise hops after its insertion
      // answers it; one macrotask puts it on the wire ahead of these frames.
      await new Promise<void>((resolve) => setImmediate(resolve))
      if ('error' in ending) {
        // A failed turn can leave a permission request open at the client.
        sink.cancelPermissions(sessionId)
        await sink.finishToolCalls(sessionId, 'failed')
        await sink.sendState(sessionId, idleOnError(ending.error))
      } else {
        await sink.finishToolCalls(sessionId, 'cancelled')
        await sink.sendState(sessionId, idleOn(ending.outcome))
      }
    } catch (error) {
      console.error(lifecycleLogLine(sessionId, `failed to report the end of the turn: ${asMessage(error)}`))
    } finally {
      if (session.run === run) session.run = undefined
      this.startNext(sessionId, session, run)
    }
  }

  /** Takes back the steered prompts Pi still queues after the run, which would
   * land in the next one. Pi reports a steered message before it answers a later
   * command, so one neither reported nor removed is lost. */
  private async reclaimLeftSteers(sessionId: string, session: SessionPrompts, run: Run): Promise<void> {
    try {
      reclaim(session, (await run.connection.clearQueue()).length)
    } catch (error) {
      console.error(lifecycleLogLine(sessionId, `failed to clear Pi's queue after the run: ${asMessage(error)}`))
    }
    for (const steered of session.steered.splice(0)) {
      steered.pending.refuse(
        new acpV2.RequestError(JSONRPC_INTERNAL_ERROR, `${PROMPT_METHOD}: the steered prompt was neither inserted nor taken back from Pi's queue`),
      )
    }
  }

  /** Starts the next held prompt; once the session is closed or its subprocess
   * died, answers every prompt left instead. */
  private startNext(sessionId: string, session: SessionPrompts, run: Run): void {
    const connection = this.server.connectionOf(sessionId)
    const dead = run.connection.dead
    if (connection !== run.connection || dead !== null) {
      const error = dead === null ? cancelledBeforeInsertion() : toRequestError(dead)
      const left = [...session.held.splice(0), ...session.steered.splice(0).map((steered) => steered.pending)]
      for (const pending of left) pending.refuse(error)
    }
    const next = session.held.shift()
    if (next !== undefined && connection !== undefined) this.startRun(sessionId, session, connection, next)
    else if (session.run === undefined && this.prompts.get(sessionId) === session) this.prompts.delete(sessionId)
  }

  private isLive(sessionId: string, run: Run): boolean {
    return this.server.connectionOf(sessionId) === run.connection && run.connection.dead === null
  }

  /** Answers every prompt not inserted yet -32800 and stops the run. Pi's queue
   * is cleared just ahead of the abort, so each steered prompt either lands
   * first or comes back. */
  private cancel(sessionId: string): void {
    const session = this.prompts.get(sessionId)
    const run = session?.run
    if (session === undefined || run === undefined) {
      this.server.cancel({ sessionId })
      return
    }
    this.sink?.cancelPermissions(sessionId)
    run.cancelled = true
    for (const pending of session.held.splice(0)) pending.refuse(cancelledBeforeInsertion())
    if (session.steered.length === 0) {
      this.server.cancel({ sessionId })
      return
    }
    for (const steered of session.steered) steered.covered = true
    const cleared = run.connection.cancelClearingQueue().then(
      (removed) => reclaim(session, removed.length),
      (error: unknown) => {
        console.error(lifecycleLogLine(sessionId, `failed to clear Pi's queue on cancel: ${asMessage(error)}`))
      },
    )
    trackQueueWork(session, cleared)
  }

  /** The core close abandons the run; its `idle` goes out and every prompt not
   * inserted is answered -32800 before the response, and nothing of the
   * session after it. */
  private async closeSession(sessionId: string): Promise<acpV2.CloseSessionResponse> {
    if (this.server.connectionOf(sessionId) === undefined) {
      // An earlier close may still be sending the run's final frames.
      await this.promptSettled(sessionId)
      return {}
    }
    const sink = this.requireSink()
    sink.cancelPermissions(sessionId)
    await this.server.closeSession({ params: { sessionId } })
    await this.promptSettled(sessionId)
    sink.forget(sessionId)
    return {}
  }

  /** The core delete closes a live session first, which settles its run like a close. */
  private async deleteSession(sessionId: string): Promise<acpV2.DeleteSessionResponse> {
    const sink = this.requireSink()
    sink.cancelPermissions(sessionId)
    await this.server.deleteSession({ params: { sessionId } })
    // The core delete looks its file up before it closes the session, so a
    // permission request or a prompt can have started meanwhile.
    sink.cancelPermissions(sessionId)
    await this.promptSettled(sessionId)
    sink.forget(sessionId)
    return {}
  }

  private requireSink(): V2ClientSink {
    if (this.sink === undefined) throw new Error('v2 agent: a handler ran before the connection opened')
    return this.sink
  }
}

/** Only into a Pi turn that reported its own prompt and still runs, and behind
 * no held prompt or unacked steer, so prompts are inserted in the order received. */
function canSteer(session: SessionPrompts, run: Run, pending: PendingPrompt): boolean {
  return (
    !run.cancelled &&
    run.connection.hasUnsettledTurnInStore &&
    session.held.length === 0 &&
    session.steered.every((steered) => steered.acked) &&
    parseBuiltinCommand(pending.prompt.message) === undefined
  )
}

/** Holds prompts until the run in flight ends; one whose request was cancelled meanwhile is answered -32800. */
function holdPrompts(session: SessionPrompts, prompts: readonly PendingPrompt[], end: 'front' | 'back'): void {
  const kept = prompts.filter((pending) => {
    if (!pending.signal.aborted) return true
    pending.refuse(cancelledBeforeInsertion())
    return false
  })
  for (const pending of kept) pending.place = { kind: 'held' }
  if (end === 'front') session.held.unshift(...kept)
  else session.held.push(...kept)
}

/** Takes back the `removed` newest acked steered prompts Pi dropped from its
 * queue: one a cancel covered is answered -32800, the rest are held ahead of
 * everything held, since they were received first. */
function reclaim(session: SessionPrompts, removed: number): void {
  const acked = session.steered.filter((steered) => steered.acked)
  const reclaimed = acked.slice(Math.max(0, acked.length - removed))
  for (const steered of reclaimed) {
    withdraw(session.steered, steered)
    if (steered.covered) steered.pending.refuse(cancelledBeforeInsertion())
  }
  const requeued = reclaimed.filter((steered) => !steered.covered).map((steered) => steered.pending)
  holdPrompts(session, requeued, 'front')
}

function trackQueueWork(session: SessionPrompts, work: Promise<void>): void {
  session.queueWork = Promise.all([session.queueWork, work]).then(() => undefined)
}

/** Waits out Pi queue work, including any a cancel adds meanwhile. */
async function queueSettled(session: SessionPrompts): Promise<void> {
  for (let work = session.queueWork; ; work = session.queueWork) {
    await work
    if (work === session.queueWork) return
  }
}

/** Removes `item` from `list`; false when it was no longer there. */
function withdraw<T>(list: T[], item: T): boolean {
  const index = list.indexOf(item)
  if (index === -1) return false
  list.splice(index, 1)
  return true
}

function cancelledBeforeInsertion(): acpV2.RequestError {
  return acpV2.RequestError.requestCancelled(undefined, `${PROMPT_METHOD} was cancelled before its user message was inserted`)
}

async function storedMessageId(sessionId: string, connection: SessionConnection): Promise<string> {
  try {
    return await connection.reportedUserEntryId()
  } catch (error) {
    console.error(lifecycleLogLine(sessionId, `failed to read the user message's Pi entry id, minting one: ${asMessage(error)}`))
    return uuidv7()
  }
}

function notInsertedError(ending: TurnEnding): acpV2.RequestError {
  if ('error' in ending) return toRequestError(ending.error)
  const stopReason = ending.outcome.stopReason
  if (stopReason === 'cancelled') return cancelledBeforeInsertion()
  return new acpV2.RequestError(
    JSONRPC_INTERNAL_ERROR,
    `${PROMPT_METHOD}: the turn ended "${stopReason}" without reporting its user message`,
  )
}

function idleOn(outcome: PromptOutcome): ForegroundState {
  const usage = outcome.usage === undefined ? {} : { usage: outcome.usage }
  switch (outcome.stopReason) {
    case 'end_turn':
      return { state: 'idle', stopReason: 'end_turn', ...usage }
    case 'max_tokens':
      return { state: 'idle', stopReason: 'max_tokens', ...usage }
    case 'max_turn_requests':
      return { state: 'idle', stopReason: 'max_turn_requests', ...usage }
    case 'refusal':
      return { state: 'idle', stopReason: 'refusal', ...usage }
    case 'cancelled':
      return { state: 'idle', stopReason: 'cancelled', ...usage }
  }
}

function idleOnError(error: unknown): ForegroundState {
  const requestError = toRequestError(error)
  return {
    state: 'idle',
    stopReason: 'error',
    error: {
      code: requestError.code,
      message: requestError.message,
      ...(requestError.data === undefined ? {} : { data: requestError.data }),
    },
  }
}

/** Refuses what `session/new` and `session/resume` may carry that this agent
 * does not offer; `additionalDirectories` is the core's to refuse. */
function assertSupportedSetup(
  method: string,
  params: Pick<acpV2.ResumeSessionRequest, 'systemPrompt' | 'configOptions' | 'mcpServers'>,
): void {
  if (params.systemPrompt !== undefined && params.systemPrompt !== null) {
    throw invalidParams(`${method}: systemPrompt is not supported`)
  }
  if (params.configOptions !== undefined && params.configOptions.length > 0) {
    throw invalidParams(`${method}: initial configOptions are not supported`)
  }
  acpV2.assertSupportedMcpServers(params.mcpServers, MCP_CAPABILITIES)
}

/** Whether a resume replays; only a replay from the start is served. */
function replayRequested(replayFrom: acpV2.ReplayFrom | null | undefined): boolean {
  if (replayFrom === undefined || replayFrom === null) return false
  if (acpV2.ReplayFrom.isStart(replayFrom)) return true
  throw invalidParams(`${RESUME_SESSION_METHOD}: replaying from a "${replayFrom.type}" cursor is not supported`)
}

/** The transport error mapping v1 handlers get from `PiAcpServer`. */
async function guard<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    throw toRequestError(error)
  }
}

function invalidParams(message: string): acpV2.RequestError {
  return new acpV2.RequestError(JSONRPC_INVALID_PARAMS, message)
}

function lifecycleLogLine(sessionId: string, message: string): string {
  return `[${AGENT_NAME}] [${sessionId}] v2 prompt lifecycle: ${message}`
}
