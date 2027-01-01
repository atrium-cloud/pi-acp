import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'

import {
  ACP_STACK_LAUNCH_ENV_METHOD,
  AGENT_NAME,
  AGENT_TITLE,
  AGENT_VERSION,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_RESOURCE_NOT_FOUND,
  LAUNCH_ENV_METHOD,
  META_KEY_LAUNCH_ENV,
} from '../constants.js'
import { PiRpcError } from '../pi/errors.js'
import type { SteerDisposition } from '../pi/types.js'
import { parseBuiltinCommand } from '../session/builtinCommands.js'
import type {
  PromptOutcome,
  SelfStartedTurn,
  SessionConnection,
  SteerOwner,
  UserMessageHook,
} from '../session/SessionConnection.js'
import { uuidv7 } from '../session/uuidv7.js'
import { extensionMeta } from '../turn/mappers.js'
import { type FlattenedPrompt, flattenPromptContent } from '../turn/promptContent.js'
import {
  toV1ContentBlocks,
  toV1McpServers,
  toV2Commands,
  toV2ConfigOptions,
  toV2ReplayFrames,
  toV2SessionList,
  toV2SubagentUpdate,
  type V2ReplayFrame,
} from '../turn/v2Mappers.js'
import { asMessage, toRequestError } from './errors.js'
import type { PiAcpServer } from './PiAcpServer.js'
import { type ForegroundState, type InsertionHold, type ResumeGate, V2ClientSink } from './V2ClientSink.js'

const PROMPT_METHOD = acpV2.methods.agent.session.prompt
const NEW_SESSION_METHOD = acpV2.methods.agent.session.new
const RESUME_SESSION_METHOD = acpV2.methods.agent.session.resume
const TERMINAL_CANCEL_METHOD = acpV2.methods.agent.terminal.cancel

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
  /** A keyed prompt's fires on `$/cancel_request` for any of its key's requests. */
  readonly signal: AbortSignal
  /** The client's `idempotencyKey`; it goes nowhere but Pi's key entry. */
  readonly key: string | undefined
  place: PromptPlace
  readonly answer: (messageId: string) => void
  readonly refuse: (error: unknown) => void
}

/** What a session's prompt key names on this connection: a prompt not answered
 * yet, whose requests all get its outcome, or an inserted message. */
type KeyRecord =
  | { readonly kind: 'pending'; readonly response: Promise<acpV2.PromptResponse>; readonly requests: AbortController }
  | { readonly kind: 'inserted'; readonly messageId: string }

/** A session's prompt keys, read from Pi's store on its first keyed prompt here. */
interface SessionKeys {
  records: Map<string, KeyRecord> | undefined
  /** The store read in flight; resolves with its failure, never rejects. */
  loading: Promise<unknown> | undefined
  /** `session/cancel`s so far; one during the read answers the prompts waiting on it -32800. */
  cancels: number
}

/** The prompt key of a request whose key is not recorded yet. */
interface NewKey {
  readonly key: string
  readonly records: Map<string, KeyRecord>
}

/** A prompt sent to Pi with `steer` that Pi has not reported as a user message. */
interface SteeredPrompt {
  readonly pending: PendingPrompt
  /** Pi acked the steer as queued. */
  acked: boolean
  /** A `session/cancel` came after it, so it is answered -32800 if Pi gives it back. */
  covered: boolean
}

/** The foreground run in flight, started by one prompt or by Pi itself. */
interface Run {
  readonly connection: SessionConnection
  /** Set once Pi reports the run's own prompt as inserted; for a run Pi started,
   * once the run reports `running`. */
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
  /** In the order received; each is the owner of its steer. */
  readonly steered: SteeredPrompt[]
  /** Steer acks and queue clears in flight. Never rejects. */
  queueWork: Promise<void>
  /** Steers sent and not acked; a steer can land, and leave `steered`, before its ack. */
  unackedSteers: number
}

type TurnEnding = { readonly outcome: PromptOutcome } | { readonly error: unknown }

/** The ACP v2 agent over the shared `PiAcpServer`, one per connection. v2's own
 * prompt lifecycle lives here: `session/prompt` is answered at insertion and the
 * turn's end is reported as an `idle` state update. */
export class PiAcpV2Agent {
  private readonly server: PiAcpServer
  private sink: V2ClientSink | undefined
  private readonly prompts = new Map<string, SessionPrompts>()
  /** Kept from a session's first keyed prompt until it is closed or deleted here. */
  private readonly keys = new Map<string, SessionKeys>()

  constructor(server: PiAcpServer) {
    this.server = server
  }

  register(app: acpV2.AgentApp): acpV2.AgentApp {
    return (
      app
        // Each handler gets a fresh client context; the connection's own lives as long as it does.
        .onConnect((connection) => {
          this.sink = new V2ClientSink(connection.client)
          // Here, not at construction: only the protocol the client picked connects.
          this.server.onSelfStartedTurn((turn, reportUserMessages) => this.serveSelfStartedTurn(turn, reportUserMessages))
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
        .onRequest(TERMINAL_CANCEL_METHOD, (context) => guard(() => this.cancelTerminal(context.params)))
        .onRequest(
          LAUNCH_ENV_METHOD,
          { parse: (params) => this.server.parseLaunchEnvironment(params) },
          (context) => this.server.setLaunchEnvironment(context.params),
        )
        .onRequest(
          ACP_STACK_LAUNCH_ENV_METHOD,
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
    // Subagents are baseline in v2, and a turn Pi starts is reported on its own, so no prompt is held for one.
    this.server.setClientProfile({ notices: true, cursors: false, chunkMessageIds: true, subagents: true, agentTurns: false })
    return {
      protocolVersion: acpV2.PROTOCOL_VERSION,
      info: { name: AGENT_NAME, title: AGENT_TITLE, version: AGENT_VERSION },
      capabilities: {
        // Text and resource links are baseline; audio is not supported.
        session: { prompt: { image: {}, embeddedContext: {} }, mcp: MCP_CAPABILITIES, delete: {} },
        _meta: extensionMeta({ [META_KEY_LAUNCH_ENV]: {} }),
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
    this.server.refuseSubagentSession(params.sessionId)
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
    const setup = {
      sessionId,
      cwd: params.cwd,
      mcpServers: toV1McpServers(params.mcpServers),
      ...(additionalDirectories === undefined ? {} : { additionalDirectories }),
    }
    try {
      await this.server.reopenSession({ params: setup, sink: this.requireSink() })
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
    // A live session takes the request's servers; before the replay, whose read would wake Pi on the old ones.
    this.server.replaceMcpServers(sessionId, setup)
    if (replay) {
      try {
        const frames = toV2ReplayFrames(await connection.historyFrames(this.server.subagentReplayOf(connection)), uuidv7)
        for (const frame of frames) await gate.send(frame.update, frame.sessionId)
        // Each subagent the replay announced ends its own replay.
        for (const subagentId of announcedSubagents(frames)) await gate.send({ sessionUpdate: 'replay_complete' }, subagentId)
      } catch (error) {
        throw new acpV2.RequestError(JSONRPC_INTERNAL_ERROR, `${RESUME_SESSION_METHOD}: replaying the history failed: ${asMessage(error)}`)
      }
      await gate.send({ sessionUpdate: 'replay_complete' })
    }
    const title = connection.title
    if (title !== undefined) await gate.send({ sessionUpdate: 'session_info_update', title })
    // A replayed subagent's state is history; each live one's is current, ahead of the snapshot that lists it.
    for (const subagent of this.server.currentSubagents(connection)) await gate.sendSubagent(toV2SubagentUpdate(subagent))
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

  /** Only a terminal the client was told is cancellable: a background process of
   * the session or of a live subagent, not exited. Answered once Pi has the stop;
   * its exit update confirms it. */
  private async cancelTerminal(params: acpV2.CancelTerminalRequest): Promise<acpV2.CancelTerminalResponse> {
    const { sessionId, terminalId } = params
    const connection = this.server.terminalOwnerOf(sessionId)
    if (connection === undefined) throw acpV2.RequestError.sessionNotFound(sessionId)
    // The client can hold a terminal as running while its exit frame still waits
    // in a hold; by then the process is gone and its Pi may be stopped.
    if (!this.requireSink().isBackgroundTerminal(sessionId, terminalId) || !connection.runsBackgroundTerminal(terminalId)) {
      throw invalidParams(`${TERMINAL_CANCEL_METHOD}: terminal "${terminalId}" is not a running background terminal of the session`)
    }
    await connection.killBackgroundTerminal(terminalId)
    return {}
  }

  private async setConfigOption(
    params: acpV2.SetSessionConfigOptionRequest,
  ): Promise<acpV2.SetSessionConfigOptionResponse> {
    const sessionId = params.sessionId
    this.server.refuseSubagentSession(sessionId)
    if (this.server.connectionOf(sessionId) === undefined) throw acpV2.RequestError.sessionNotFound(sessionId)
    if (!acpV2.SetSessionConfigOptionRequest.isId(params)) {
      throw invalidParams(`${acpV2.methods.agent.session.setConfigOption}: ${params.type} config option values are not offered`)
    }
    const applied = await this.server.setConfigOption({
      params: { sessionId, configId: params.configId, value: params.value },
    })
    return { configOptions: toV2ConfigOptions(applied.configOptions) }
  }

  /** A keyed prompt is looked up in the session's keys first: a recorded
   * insertion is answered with its message id, and a prompt not answered yet
   * answers this request too. Only a new key reaches the prompt paths. */
  private async prompt(context: acpV2.AgentRequestContext<acpV2.PromptRequest>): Promise<acpV2.PromptResponse> {
    const { sessionId, prompt: content } = context.params
    const key = context.params.idempotencyKey ?? undefined
    this.server.refuseSubagentSession(sessionId)
    // Captured once: a close drops the session from the server before its run settles.
    const connection = this.server.connectionOf(sessionId)
    if (connection === undefined) throw acpV2.RequestError.sessionNotFound(sessionId)
    const prompt = flattenPromptContent(toV1ContentBlocks(content))
    let keys = this.keys.get(sessionId)
    if (keys === undefined) {
      keys = { records: undefined, loading: undefined, cancels: 0 }
      this.keys.set(sessionId, keys)
    }
    if (key !== undefined && keys.records === undefined) keys.loading ??= loadKeys(connection, keys)
    let loadFailure: unknown
    // Every prompt waits out a read in flight, so none overtakes the keyed one that
    // started it; a cancel or close meanwhile answers it as a held prompt.
    if (keys.loading !== undefined) {
      const cancels = keys.cancels
      loadFailure = await keys.loading
      if (this.server.connectionOf(sessionId) !== connection || keys.cancels !== cancels) throw cancelledBeforeInsertion()
    }
    if (key === undefined) return await this.submit(sessionId, connection, { content, prompt, signal: context.signal })
    const records = keys.records
    if (records === undefined) {
      throw new acpV2.RequestError(JSONRPC_INTERNAL_ERROR, `${PROMPT_METHOD}: reading the session's prompt keys failed: ${asMessage(loadFailure)}`)
    }
    const recorded = records.get(key)
    if (recorded === undefined) {
      return await this.submit(sessionId, connection, { content, prompt, signal: context.signal, newKey: { key, records } })
    }
    switch (recorded.kind) {
      case 'inserted':
        return { messageId: recorded.messageId }
      case 'pending':
        forwardCancel(context.signal, recorded.requests)
        return await recorded.response
    }
  }

  /** Accepts a prompt; a new key is recorded as pending before anything else
   * can look it up, and as inserted or unused once the prompt is answered. */
  private submit(
    sessionId: string,
    connection: SessionConnection,
    request: {
      readonly content: acpV2.ContentBlock[]
      readonly prompt: FlattenedPrompt
      readonly signal: AbortSignal
      readonly newKey?: NewKey
    },
  ): Promise<acpV2.PromptResponse> {
    const prompts = this.sessionPrompts(sessionId)
    const { newKey } = request
    // Each request for the prompt cancels through this; a request signal goes inert once its response is written.
    const requests = new AbortController()
    forwardCancel(request.signal, requests)
    const signal = requests.signal
    let resolve!: (response: acpV2.PromptResponse) => void
    let reject!: (error: unknown) => void
    const response = new Promise<acpV2.PromptResponse>((resolveResponse, rejectResponse) => {
      resolve = resolveResponse
      reject = rejectResponse
    })
    const onCancelRequest = (): void => this.cancelRequest(prompts, pending)
    const done = (): void => {
      pending.place = { kind: 'inserted' }
      signal.removeEventListener('abort', onCancelRequest)
    }
    const pending: PendingPrompt = {
      content: request.content,
      prompt: request.prompt,
      signal,
      key: newKey?.key,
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
    if (newKey !== undefined) recordPendingKey(newKey, response, requests)
    this.accept(sessionId, prompts, connection, pending)
    return response
  }

  private sessionPrompts(sessionId: string): SessionPrompts {
    let session = this.prompts.get(sessionId)
    if (session === undefined) {
      session = { run: undefined, held: [], steered: [], queueWork: Promise.resolve(), unackedSteers: 0 }
      this.prompts.set(sessionId, session)
    }
    return session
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
    const onUserMessage: UserMessageHook = (insertion, steer) => {
      if (!run.inserted) {
        run.inserted = true
        // From insertion on, only `session/cancel` stops the work.
        pending.place = { kind: 'inserted' }
        this.insert(sessionId, run, { pending, hold, stored: insertion === 'stored', state: { state: 'running' } })
        return
      }
      if (steer !== undefined) this.insertSteered(sessionId, session, run, steer)
    }
    const outcome = this.server.promptSession({ sessionId, prompt: pending.prompt, signal: abort.signal, sink, onUserMessage })
    run.settled = this.settle({ sessionId, session, run, outcome, ownPrompt: { pending, hold } })
  }

  /** Takes a run Pi started with no prompt as the session's run in flight, at
   * once, so no prompt starts another meanwhile. Its frames wait for the
   * session's previous run, which can still be sending its last ones. */
  private serveSelfStartedTurn(turn: SelfStartedTurn, reportUserMessages: (hook: UserMessageHook) => void): void {
    const { sessionId } = turn
    const connection = this.server.connectionOf(sessionId)
    // A warm spare or a session still being set up has no run of the client's to join.
    if (connection === undefined || this.sink === undefined) return
    const session = this.sessionPrompts(sessionId)
    const previous = session.run
    const hold = this.sink.holdInsertion(sessionId)
    const run: Run = { connection, inserted: false, insertions: [], cancelled: false, settled: Promise.resolve() }
    session.run = run
    reportUserMessages((_insertion, steer) => {
      if (steer !== undefined) this.insertSteered(sessionId, session, run, steer)
    })
    run.insertions.push(this.reportRunning(sessionId, run, hold, previous))
    run.settled = this.settle({ sessionId, session, run, outcome: turn.outcome, ownPrompt: undefined })
  }

  /** Never rejects. Lifts an earlier cancel only once the run before is over,
   * since a failed run cancels the session's permission requests at its end;
   * with none before, at once, ahead of any permission request this run raises. */
  private async reportRunning(sessionId: string, run: Run, hold: InsertionHold, previous: Run | undefined): Promise<void> {
    if (previous !== undefined) await previous.settled
    if (!run.cancelled) this.requireSink().liftCancel(sessionId)
    run.inserted = true
    try {
      await hold.report({ state: 'running' })
    } catch (error) {
      console.error(lifecycleLogLine(sessionId, `failed to report the self-started run: ${asMessage(error)}`))
    }
  }

  /** Reports an inserted prompt in its hold's place, stores its key, then answers
   * it. A failed id read falls back to a minted id, which no replay reports, so
   * it is never stored with a key. The id read starts here, while Pi's report is the latest. */
  private insert(
    sessionId: string,
    run: Run,
    insertion: { pending: PendingPrompt; hold: InsertionHold; stored: boolean; state?: ForegroundState },
  ): void {
    const { pending, hold, state } = insertion
    const entryId = insertion.stored ? storedMessageId(sessionId, run.connection) : Promise.resolve(undefined)
    run.insertions.push(
      entryId.then(async (stored) => {
        const id = stored ?? uuidv7()
        const key = pending.key
        const keyStored = key === undefined || stored === undefined ? undefined : storeKey(sessionId, run.connection, key, stored)
        try {
          await hold.insert(id, pending.content, state)
        } catch (error) {
          console.error(lifecycleLogLine(sessionId, `failed to report the inserted prompt: ${asMessage(error)}`))
        }
        await keyStored
        pending.answer(id)
      }),
    )
  }

  /** Pi reported the user message `owner`'s steer queued; acked or not, it landed. */
  private insertSteered(sessionId: string, session: SessionPrompts, run: Run, owner: SteerOwner): void {
    const steered = session.steered.find((candidate) => candidate === owner)
    if (steered === undefined) return
    withdraw(session.steered, steered)
    steered.pending.place = { kind: 'inserted' }
    // No state goes with it: the run already reports one, `requires_action` included.
    this.insert(sessionId, run, { pending: steered.pending, hold: this.requireSink().holdInsertion(sessionId), stored: true })
  }

  private steer(sessionId: string, session: SessionPrompts, run: Run, pending: PendingPrompt): void {
    const steered: SteeredPrompt = { pending, acked: false, covered: false }
    pending.place = { kind: 'steered' }
    session.steered.push(steered)
    session.unackedSteers++
    const acked = run.connection.steer(pending.prompt, steered).then(
      (disposition) => {
        session.unackedSteers--
        this.steerAcked(sessionId, session, run, steered, disposition)
      },
      (error: unknown) => {
        session.unackedSteers--
        this.steerFailed(sessionId, session, steered, error)
      },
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
        // A run Pi started meanwhile holds its frames until this run settles, so that run reports it.
        if (!withdraw(session.steered, steered)) return
        steered.pending.place = { kind: 'inserted' }
        this.insert(sessionId, session.run ?? run, {
          pending: steered.pending,
          hold: this.requireSink().holdInsertion(sessionId),
          stored: false,
        })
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
   * then hands the session to its next held prompt, unless a run Pi started has
   * taken the session over. */
  private async settle(turn: {
    readonly sessionId: string
    readonly session: SessionPrompts
    readonly run: Run
    readonly outcome: Promise<PromptOutcome>
    /** Undefined for a run Pi started. */
    readonly ownPrompt: { readonly pending: PendingPrompt; readonly hold: InsertionHold } | undefined
  }): Promise<void> {
    const { sessionId, session, run, ownPrompt } = turn
    const sink = this.requireSink()
    let ending: TurnEnding
    try {
      ending = { outcome: await turn.outcome }
    } catch (error) {
      ending = { error }
    }
    try {
      await queueSettled(session)
      // Steers still queued in Pi belong to the run that took over, which can land them.
      if (session.steered.length > 0 && session.run === run && this.isLive(sessionId, run)) {
        await this.reclaimLeftSteers(sessionId, session, run)
      }
      if (ownPrompt !== undefined && !run.inserted) {
        ownPrompt.hold.release()
        ownPrompt.pending.refuse(notInsertedError(ending))
        return
      }
      await Promise.all(run.insertions)
      // A prompt response is written a few promise hops after its insertion
      // answers it; one macrotask puts it on the wire ahead of these frames.
      await new Promise<void>((resolve) => setImmediate(resolve))
      // Once a run Pi started holds the session, the open tool calls and permission
      // requests are that run's, and its own end finishes them.
      const ownsOpenWork = session.run === run
      if ('error' in ending) {
        // A failed turn can leave a permission request open at the client.
        if (ownsOpenWork) {
          sink.cancelPermissions(sessionId)
          await sink.finishToolCalls(sessionId, 'failed')
        }
        await sink.sendState(sessionId, idleOnError(ending.error))
      } else {
        if (ownsOpenWork) await sink.finishToolCalls(sessionId, 'cancelled')
        await sink.sendState(sessionId, idleOn(ending.outcome))
      }
    } catch (error) {
      console.error(lifecycleLogLine(sessionId, `failed to report the end of the turn: ${asMessage(error)}`))
    } finally {
      // A run that took over answers what is left at its own end.
      if (session.run === run) {
        session.run = undefined
        this.startNext(sessionId, session, run)
      }
    }
  }

  /** Takes back the steered prompts Pi still queues after the run, or all of them
   * once a teardown stopped the subprocess with its queue. Pi reports a steered
   * message before it answers a later command, so one neither reported nor removed is lost. */
  private async reclaimLeftSteers(sessionId: string, session: SessionPrompts, run: Run): Promise<void> {
    try {
      reclaim(session, run.connection.isDormant ? session.steered.filter((steered) => steered.acked) : await run.connection.clearQueue())
    } catch (error) {
      console.error(lifecycleLogLine(sessionId, `failed to clear Pi's queue after the run: ${asMessage(error)}`))
    }
    for (const steered of session.steered.splice(0)) {
      steered.pending.refuse(
        steered.covered
          ? cancelledBeforeInsertion()
          : new acpV2.RequestError(JSONRPC_INTERNAL_ERROR, `${PROMPT_METHOD}: the steered prompt was neither inserted nor taken back from Pi's queue`),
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

  /** Answers every prompt not inserted yet -32800 and stops the run and the
   * session's subagents, whether or not a run is in flight. Pi's queue
   * is cleared just ahead of the abort, so each steered prompt either lands
   * first or comes back. */
  private cancel(sessionId: string): void {
    // A subagent's id cancels that subagent alone, through the core.
    this.sink?.cancelSubagentPermissions(sessionId)
    const keys = this.keys.get(sessionId)
    if (keys !== undefined) keys.cancels++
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
    this.server.cancelSubagents(sessionId)
    const cleared = run.connection.cancelClearingQueue().then(
      (removed) => reclaim(session, removed),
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
    this.server.refuseSubagentSession(sessionId)
    if (this.server.connectionOf(sessionId) === undefined) {
      // An earlier close may still be sending the run's final frames.
      await this.promptSettled(sessionId)
      return {}
    }
    const sink = this.requireSink()
    // So a run Pi started never lifts the cancel once the run before it settles.
    const run = this.prompts.get(sessionId)?.run
    if (run !== undefined) run.cancelled = true
    sink.cancelPermissions(sessionId)
    sink.cancelSubagentPermissions(sessionId)
    await this.server.closeSession({ params: { sessionId } })
    await this.promptSettled(sessionId)
    sink.forget(sessionId)
    this.keys.delete(sessionId)
    return {}
  }

  /** The core delete closes a live session first, which settles its run like a close. */
  private async deleteSession(sessionId: string): Promise<acpV2.DeleteSessionResponse> {
    this.server.refuseSubagentSession(sessionId)
    const sink = this.requireSink()
    sink.cancelPermissions(sessionId)
    sink.cancelSubagentPermissions(sessionId)
    await this.server.deleteSession({ params: { sessionId } })
    // The core delete looks its file up before it closes the session, so a
    // permission request or a prompt can have started meanwhile.
    sink.cancelPermissions(sessionId)
    sink.cancelSubagentPermissions(sessionId)
    await this.promptSettled(sessionId)
    sink.forget(sessionId)
    this.keys.delete(sessionId)
    return {}
  }

  private requireSink(): V2ClientSink {
    if (this.sink === undefined) throw new Error('v2 agent: a handler ran before the connection opened')
    return this.sink
  }
}

/** Only into a Pi turn that reported its own prompt and still runs, and behind
 * no held prompt or unacked steer, so prompts are inserted in the order received.
 * A run Pi started takes steers once it reports `running`. */
function canSteer(session: SessionPrompts, run: Run, pending: PendingPrompt): boolean {
  return (
    !run.cancelled &&
    run.inserted &&
    run.connection.hasUnsettledTurnInStore &&
    session.held.length === 0 &&
    session.unackedSteers === 0 &&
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

/** Takes back the steered prompts Pi dropped from its queue: one a cancel
 * covered is answered -32800, the rest are held ahead of everything held, in
 * the order received, since they were received first. */
function reclaim(session: SessionPrompts, removed: readonly SteerOwner[]): void {
  const reclaimed = session.steered.filter((steered) => removed.includes(steered))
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

/** Pi's entry id for the user message it reported last; undefined when the read fails. */
async function storedMessageId(sessionId: string, connection: SessionConnection): Promise<string | undefined> {
  try {
    return await connection.reportedUserEntryId()
  } catch (error) {
    console.error(lifecycleLogLine(sessionId, `failed to read the user message's Pi entry id, minting one: ${asMessage(error)}`))
    return undefined
  }
}

/** Never rejects: a key Pi did not store is still recognized for this connection. */
async function storeKey(sessionId: string, connection: SessionConnection, key: string, messageId: string): Promise<void> {
  try {
    await connection.recordPromptKey(key, messageId)
  } catch (error) {
    console.error(lifecycleLogLine(sessionId, `failed to store a prompt key in Pi's session, keeping it for this connection: ${asMessage(error)}`))
  }
}

/** Reads the session's stored keys into `keys`; resolves with the failure, if any. */
function loadKeys(connection: SessionConnection, keys: SessionKeys): Promise<unknown> {
  return connection.storedPromptKeys().then(
    (stored) => {
      keys.records = new Map([...stored].map(([key, messageId]): [string, KeyRecord] => [key, { kind: 'inserted', messageId }]))
      keys.loading = undefined
      return undefined
    },
    (error: unknown) => {
      keys.loading = undefined
      return error
    },
  )
}

/** Records a new key as pending; once its prompt is answered, as inserted with
 * the answer's message id, or as unused after an error. */
function recordPendingKey(newKey: NewKey, response: Promise<acpV2.PromptResponse>, requests: AbortController): void {
  const { key, records } = newKey
  const record: KeyRecord = { kind: 'pending', response, requests }
  records.set(key, record)
  void response.then(
    ({ messageId }) => {
      if (records.get(key) === record) records.set(key, { kind: 'inserted', messageId })
    },
    () => {
      if (records.get(key) === record) records.delete(key)
    },
  )
}

/** `$/cancel_request` for `request` cancels through `requests`. */
function forwardCancel(request: AbortSignal, requests: AbortController): void {
  if (request.aborted) requests.abort()
  else request.addEventListener('abort', () => requests.abort(), { once: true })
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

/** The subagents a replay announced, in announce order. */
function announcedSubagents(frames: readonly V2ReplayFrame[]): Set<string> {
  return new Set(frames.flatMap(({ update }) => (acpV2.SessionUpdate.isSubagentUpdate(update) ? [update.sessionId] : [])))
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
