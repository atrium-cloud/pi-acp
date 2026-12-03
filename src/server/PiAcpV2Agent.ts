import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'

import {
  AGENT_NAME,
  AGENT_TITLE,
  AGENT_VERSION,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  LAUNCH_ENV_METHOD,
  META_KEY_LAUNCH_ENV,
  META_KEY_LAUNCH_ENV_NAMESPACE,
} from '../constants.js'
import type { PromptInsertion, PromptOutcome, SessionConnection } from '../session/SessionConnection.js'
import { uuidv7 } from '../session/uuidv7.js'
import { flattenPromptContent } from '../turn/promptContent.js'
import { toV1ContentBlocks, toV1McpServers, toV2Commands, toV2ConfigOptions, toV2SessionList } from '../turn/v2Mappers.js'
import { asMessage, toRequestError } from './errors.js'
import type { PiAcpServer } from './PiAcpServer.js'
import { type ForegroundState, V2ClientSink } from './V2ClientSink.js'

const PROMPT_METHOD = acpV2.methods.agent.session.prompt
const NEW_SESSION_METHOD = acpV2.methods.agent.session.new

/** Unlike v1, v2 gates stdio behind a capability too; both are served. */
const MCP_CAPABILITIES: acpV2.McpCapabilities = { stdio: {}, http: {} }

/** The one prompt a session runs at a time. */
interface ActivePrompt {
  /** Set once Pi reports the user message; resolves with its id after the
   * message and `running` are sent and the hold is released. Never rejects. */
  inserted: Promise<string> | undefined
  /** Resolves once the turn's final frames are sent. Never rejects. */
  settled: Promise<void>
}

type TurnEnding = { readonly outcome: PromptOutcome } | { readonly error: unknown }

/** The ACP v2 agent over the shared `PiAcpServer`, one per connection. v2's own
 * prompt lifecycle lives here: `session/prompt` is answered at insertion and the
 * turn's end is reported as an `idle` state update. */
export class PiAcpV2Agent {
  private readonly server: PiAcpServer
  private sink: V2ClientSink | undefined
  private readonly prompts = new Map<string, ActivePrompt>()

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

  /** Resolves once the session's active prompt, if any, has sent its final frames. */
  promptSettled(sessionId: string): Promise<void> {
    return this.prompts.get(sessionId)?.settled ?? Promise.resolve()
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
    if (params.systemPrompt !== undefined && params.systemPrompt !== null) {
      throw invalidParams(`${NEW_SESSION_METHOD}: systemPrompt is not supported`)
    }
    if (params.configOptions !== undefined && params.configOptions.length > 0) {
      throw invalidParams(`${NEW_SESSION_METHOD}: initial configOptions are not supported`)
    }
    acpV2.assertSupportedMcpServers(params.mcpServers, MCP_CAPABILITIES)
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
    // Captured once: a close drops the session from the server before its turn settles.
    const connection = this.server.connectionOf(sessionId)
    if (connection === undefined) throw acpV2.RequestError.sessionNotFound(sessionId)
    const prompt = flattenPromptContent(toV1ContentBlocks(content))
    if (this.prompts.has(sessionId)) {
      throw new acpV2.RequestError(JSONRPC_INVALID_REQUEST, `${PROMPT_METHOD}: a turn is already in progress for session "${sessionId}"`)
    }
    const sink = this.requireSink()
    sink.hold(sessionId)
    // The request signal goes inert once the response is written, so it only
    // cancels a prompt that is not inserted yet.
    const abort = new AbortController()
    const forwardAbort = (): void => abort.abort()
    if (context.signal.aborted) abort.abort()
    else context.signal.addEventListener('abort', forwardAbort, { once: true })

    return await new Promise<acpV2.PromptResponse>((resolve, reject) => {
      const active: ActivePrompt = { inserted: undefined, settled: Promise.resolve() }
      const onUserMessage = (insertion: PromptInsertion): void => {
        if (active.inserted !== undefined) return
        // From insertion on, only `session/cancel` stops the work.
        context.signal.removeEventListener('abort', forwardAbort)
        const inserted = this.insert({ sessionId, insertion, connection, content, sink })
        active.inserted = inserted
        void inserted.then((messageId) => resolve({ messageId }))
      }
      const run = this.server.promptSession({ sessionId, prompt, signal: abort.signal, sink, onUserMessage })
      this.prompts.set(sessionId, active)
      active.settled = this.settle(sessionId, run, active, reject)
    })
  }

  /** Reports the inserted message and `running`, then lets the held turn output
   * follow. An inserted prompt is never answered with an error, so a failed id
   * read falls back to a minted id. */
  private async insert(turn: {
    readonly sessionId: string
    readonly insertion: PromptInsertion
    readonly connection: SessionConnection
    readonly content: acpV2.ContentBlock[]
    readonly sink: V2ClientSink
  }): Promise<string> {
    const { sessionId, sink } = turn
    const messageId = turn.insertion === 'stored' ? await storedMessageId(sessionId, turn.connection) : uuidv7()
    const sent = [
      sink.sendUserMessage(sessionId, messageId, turn.content),
      sink.sendState(sessionId, { state: 'running' }),
    ]
    sink.release(sessionId)
    for (const result of await Promise.allSettled(sent)) {
      if (result.status === 'rejected') console.error(lifecycleLogLine(sessionId, `failed to report the inserted prompt: ${asMessage(result.reason)}`))
    }
    return messageId
  }

  /** Answers a prompt that never got inserted, or reports the inserted turn's end. */
  private async settle(
    sessionId: string,
    run: Promise<PromptOutcome>,
    active: ActivePrompt,
    reject: (error: unknown) => void,
  ): Promise<void> {
    const sink = this.requireSink()
    let ending: TurnEnding
    try {
      ending = { outcome: await run }
    } catch (error) {
      ending = { error }
    }
    try {
      if (active.inserted === undefined) {
        sink.release(sessionId)
        reject(notInsertedError(ending))
        return
      }
      await active.inserted
      // The prompt response is written a few promise hops after insertion
      // resolves it; one macrotask puts it on the wire ahead of these frames.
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
      if (this.prompts.get(sessionId) === active) this.prompts.delete(sessionId)
    }
  }

  private cancel(sessionId: string): void {
    if (this.prompts.has(sessionId)) this.sink?.cancelPermissions(sessionId)
    this.server.cancel({ sessionId })
  }

  /** The core close abandons the turn; its `idle` goes out before the response,
   * and nothing for the session after it. */
  private async closeSession(sessionId: string): Promise<acpV2.CloseSessionResponse> {
    const settled = this.promptSettled(sessionId)
    if (this.server.connectionOf(sessionId) === undefined) {
      // An earlier close may still be sending the turn's final frames.
      await settled
      return {}
    }
    const sink = this.requireSink()
    sink.cancelPermissions(sessionId)
    await this.server.closeSession({ params: { sessionId } })
    await settled
    sink.forget(sessionId)
    return {}
  }

  /** The core delete closes a live session first, which settles its turn like a close. */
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

async function storedMessageId(sessionId: string, connection: SessionConnection): Promise<string> {
  try {
    return await connection.lastUserEntryId()
  } catch (error) {
    console.error(lifecycleLogLine(sessionId, `failed to read the user message's Pi entry id, minting one: ${asMessage(error)}`))
    return uuidv7()
  }
}

function notInsertedError(ending: TurnEnding): acpV2.RequestError {
  if ('error' in ending) return toRequestError(ending.error)
  const stopReason = ending.outcome.stopReason
  if (stopReason === 'cancelled') {
    return acpV2.RequestError.requestCancelled(undefined, `${PROMPT_METHOD} was cancelled before its user message was inserted`)
  }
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
