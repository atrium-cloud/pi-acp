import { rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

import * as acp from '@agentclientprotocol/sdk/unstable'
import type {
  CancelNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  DeleteSessionRequest,
  DeleteSessionResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionInfo,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk/unstable'

import {
  AGENT_NAME,
  AGENT_TITLE,
  AGENT_VERSION,
  bashLogDir,
  CATALOG_REFRESH_INTERVAL_MS,
  CATALOG_REFRESH_STARTUP_DELAY_MS,
  DEFAULT_SUBAGENT_LIMIT,
  DEFAULT_TERMINAL_REPLAY,
  ENV_MANUAL_SESSION_TITLES,
  ENV_PLAN_TOOL,
  ENV_PROVIDER_MODELS,
  ENV_PROVIDERS,
  ENV_SUBAGENT_LIMIT,
  ENV_SUBAGENT_MODEL_REQUIRED,
  ENV_SUBAGENT_MODELS,
  ENV_SUBAGENTS,
  ENV_TERMINAL_REPLAY,
  ENV_TERMINAL_REPLAY_BYTES,
  ENV_TERMINAL_REPLAY_LINES,
  FORK_CWD_ENTRY_TYPE,
  FORK_INSTRUCTIONS_ENTRY_TYPE,
  FORK_INSTRUCTIONS_MAX_BYTES,
  FORK_TRIM_NOTICE_ENTRY_TYPE,
  forkCwdNotice,
  forkTrimNotice,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  LAUNCH_ENV_METHOD,
  LAUNCH_ENV_NAME_PATTERN,
  LAUNCH_ENV_VALUE_PATTERN,
  META_KEY_ACP_STACK_NAMESPACE,
  META_KEY_AGENT_TURNS,
  META_KEY_FORK_INSTRUCTIONS,
  META_KEY_FORK_THROUGH_CURSOR,
  META_KEY_FORK_THROUGH_CURSOR_ID,
  META_KEY_FORK_TRIM,
  META_KEY_LAUNCH_ENV,
  META_KEY_PROMPT_CURSOR_ID,
  NO_SUBAGENT_MODELS,
  parseDeclaresProviders,
  parseManualSessionTitles,
  parsePlanTool,
  parseProviderModels,
  parseSubagentLimit,
  parseSubagentModelRequired,
  parseSubagentModels,
  parseSubagents,
  parseTerminalReplayBytes,
  parseTerminalReplayLines,
  parseTerminalReplayMode,
  PROTOCOL_VERSION,
  type ProviderModels,
  SESSION_ENTRY_TYPE_HEADER,
  SESSION_LIST_CURSOR_PATTERN,
  SESSION_LIST_PAGE_SIZE,
  subagentLogLine,
  type SubagentModels,
  type TerminalReplay,
} from '../constants.js'
import type { PiLaunch } from '../pi/errors.js'
import { startupTimingLogLine } from '../pi/startupTimings.js'
import {
  branchEntriesBefore,
  branchEntriesThroughTurn,
  branchUserEntryIds,
  type AppendedEntry,
  findSessionFile,
  hiddenMessage,
  keptHistoryCwd,
  listSessions as listStoredSessions,
  readSessionEntries,
  readSessionInfo,
  type SessionDirs,
  type SessionFileEntry,
  type SessionFileInfo,
  settledEntries,
  writeForkFile,
} from '../session/sessionDirectory.js'
import { CatalogRefresher } from '../session/catalogRefresh.js'
import { trimForkEntries } from '../session/forkTrim.js'
import type {
  CreatePiClient,
  LaunchEnvironment,
  PromptOutcome,
  SelfStartedTurnHook,
  SessionConnection,
  UserMessageHook,
} from '../session/SessionConnection.js'
import {
  defaultCreatePiClient,
  type EstablishedSession,
  establishSession,
  piExtensionArgs,
  type SessionSetupDeps,
  type SessionSetupRequest,
  validateSessionRequest,
  withLaunchEnv,
} from '../session/sessionSetup.js'
import { deriveTitle } from '../session/title.js'
import { WarmSpare } from '../session/warmSpare.js'
import type { ReplayMessage, SubagentReplay } from '../session/replay.js'
import { type SubagentAnnouncement, SubagentRuntime } from '../subagents/SubagentRuntime.js'
import { entryIdOfCursor } from '../turn/cursors.js'
import { addUsage } from '../turn/mappers.js'
import { type FlattenedPrompt, flattenPromptContent } from '../turn/promptContent.js'
import { type ClientSink, v1ClientSink } from './clientSink.js'
import { asMessage, toRequestError } from './errors.js'

export interface PiAcpServerOptions {
  readonly launch: PiLaunch
  readonly rpcTimeoutMs: number
  /** Pi's own on-disk session store, resolved once at startup. */
  readonly sessionDirs: SessionDirs
  /** Absolute path to the permission gate extension (`-e`); omitted in tests. */
  readonly gateExtensionPath?: string | undefined
  /** Absolute path to the prompt key extension (`-e`), set only when the adapter
   * serves v2. */
  readonly promptKeyExtensionPath?: string | undefined
  /** Absolute path to the background bash extension (`-e`); omitted in tests. */
  readonly backgroundBashExtensionPath?: string | undefined
  /** Absolute path to the decide extension (`-e`); omitted in tests. */
  readonly decideExtensionPath?: string | undefined
  /** Absolute path to the MCP extension, loaded only by a session whose request
   * carries `mcpServers`. */
  readonly mcpExtensionPath: string
  /** Command names left out of every session's advertised commands. */
  readonly hiddenCommands: ReadonlySet<string>
  /** Provider ids whose models are left out of every session's model list until
   * a launch env request replaces the list; undefined hides none. */
  readonly hiddenProviders?: ReadonlySet<string> | undefined
  /** The start-time `PI_ACP_PROVIDER_MODELS`, kept until a launch env request sets
   * or unsets it; undefined narrows nothing. */
  readonly providerModels?: ProviderModels | undefined
  /** The start-time `PI_ACP_MANUAL_SESSION_TITLES`, kept until a launch env request
   * sets or unsets it; absent leaves automatic naming on. */
  readonly manualSessionTitles?: boolean | undefined
  readonly logStartupTiming: boolean
  /** The start-time `PI_ACP_TERMINAL_REPLAY` and its caps, kept until a launch env
   * request sets or unsets them; absent replays the default tail. */
  readonly terminalReplay?: TerminalReplay | undefined
  /** Injectable for tests; defaults to spawning a real Pi RPC subprocess. */
  readonly createPiClient?: CreatePiClient | undefined
  /** The warm spare's age cap; undefined leaves the spare off. */
  readonly warmSpareMaxAgeMs?: number | undefined
  /** How long a session idles before its subprocess is stopped; undefined leaves
   * idle teardown off. */
  readonly idleTimeoutMs?: number | undefined
  /** Absolute path to the catalog refresh extension; absent leaves the refresher off. */
  readonly catalogRefreshExtensionPath?: string | undefined
  /** Injectable for tests; CATALOG_REFRESH_STARTUP_DELAY_MS when unset. */
  readonly catalogRefreshStartupDelayMs?: number | undefined
  /** Injectable for tests; CATALOG_REFRESH_INTERVAL_MS when unset. */
  readonly catalogRefreshIntervalMs?: number | undefined
  /** The subagent extension (`-e`) and Pi's agent dir, under which subagent
   * sessions are filed; absent leaves subagents off. */
  readonly subagentRuntime?: { readonly extensionPath: string; readonly agentDir: string } | undefined
  /** The start-time `PI_ACP_SUBAGENTS`, kept until a launch env request sets or
   * unsets it; absent leaves subagents on. */
  readonly subagents?: boolean | undefined
  /** The start-time `PI_ACP_SUBAGENT_LIMIT`, kept likewise; absent takes the default. */
  readonly subagentLimit?: number | undefined
  /** The start-time `PI_ACP_SUBAGENT_MODEL_REQUIRED`, kept likewise; absent leaves it off. */
  readonly subagentModelRequired?: boolean | undefined
  /** The start-time `PI_ACP_SUBAGENT_MODELS`, kept likewise; absent sets neither model. */
  readonly subagentModels?: SubagentModels | undefined
  /** Absolute path to the plan extension (`-e`); absent leaves the plan tool off. */
  readonly planExtensionPath?: string | undefined
  /** The start-time `PI_ACP_PLAN_TOOL`, kept likewise; absent leaves it off. */
  readonly planTool?: boolean | undefined
  /** Absolute path to the providers extension (`-e`); absent registers no provider. */
  readonly providersExtensionPath?: string | undefined
  /** Whether the start-time `PI_ACP_PROVIDERS` declares any provider, kept likewise. */
  readonly declaresProviders?: boolean | undefined
}

/** What the client takes: `notice` updates, `cursor_update`s and replay ids, a
 * `messageId` on every streamed chunk, subagent sessions, and the span of each
 * turn Pi starts with no prompt. */
export interface ClientProfile {
  readonly notices: boolean
  readonly cursors: boolean
  readonly chunkMessageIds: boolean
  readonly subagents: boolean
  readonly agentTurns: boolean
}

/** A v1 prompt held while its session's subagents work; a `session/cancel`
 * meanwhile makes it answer `cancelled`. */
interface PromptHold {
  readonly sessionId: string
  cancelled: boolean
  /** Self-started turns not yet counted, oldest first. */
  readonly turns: Promise<PromptOutcome>[]
  /** Wakes the hold for a turn that started. */
  wake: () => void
}

const ABORTED = Symbol('aborted')
const CANCELLED_PROMPT: PromptOutcome = { stopReason: 'cancelled', usage: undefined }

/** A registered session, its subprocess live or stopped at idle. The setup
 * request rides along so a warm spare refilled after a prompt starts like it. */
interface LiveSession {
  readonly connection: SessionConnection
  setup: SessionSetupRequest
}

export class PiAcpServer {
  private readonly options: PiAcpServerOptions
  private readonly sessions = new Map<string, LiveSession>()
  private readonly warmSpare: WarmSpare | undefined
  private readonly catalogRefresher: CatalogRefresher | undefined
  private readonly subagents: SubagentRuntime | undefined
  private readonly holds = new Set<PromptHold>()
  private stopped = false
  private clientProfile: ClientProfile = { notices: false, cursors: false, chunkMessageIds: false, subagents: false, agentTurns: false }
  private selfStartedTurnHook: SelfStartedTurnHook | undefined
  /** Replaced whole by each launch env request; every later Pi launch reads it. */
  private launchEnvironment: LaunchEnvironment

  constructor(options: PiAcpServerOptions) {
    this.options = options
    this.launchEnvironment = {
      env: {},
      unset: [],
      hiddenProviders: options.hiddenProviders,
      providerModels: options.providerModels,
      manualSessionTitles: options.manualSessionTitles === true,
      subagents: options.subagents !== false,
      subagentLimit: options.subagentLimit ?? DEFAULT_SUBAGENT_LIMIT,
      subagentModelRequired: options.subagentModelRequired === true,
      subagentModels: options.subagentModels ?? NO_SUBAGENT_MODELS,
      planTool: options.planTool === true,
      declaresProviders: options.declaresProviders === true,
      terminalReplay: options.terminalReplay ?? DEFAULT_TERMINAL_REPLAY,
    }
    const subagentRuntime = options.subagentRuntime
    this.subagents =
      subagentRuntime === undefined
        ? undefined
        : new SubagentRuntime({
            setupOf: (sessionId) => this.sessions.get(sessionId)?.setup,
            setupDeps: (sink) => this.setupDeps(sink),
            launchEnvironment: () => this.launchEnvironment,
            agentDir: subagentRuntime.agentDir,
            idleTimeoutMs: options.idleTimeoutMs,
          })
    this.warmSpare = options.warmSpareMaxAgeMs === undefined ? undefined : new WarmSpare(options.warmSpareMaxAgeMs)
    const createPiClient = options.createPiClient ?? defaultCreatePiClient
    this.catalogRefresher =
      options.catalogRefreshExtensionPath === undefined
        ? undefined
        : new CatalogRefresher({
            launch: options.launch,
            rpcTimeoutMs: options.rpcTimeoutMs,
            cwd: process.cwd(),
            // The refresh needs the session extensions that route requests; the prompt key one routes nothing.
            sessionExtensionArgs: piExtensionArgs({ gateExtensionPath: options.gateExtensionPath }),
            extensionPath: options.catalogRefreshExtensionPath,
            startupDelayMs: options.catalogRefreshStartupDelayMs ?? CATALOG_REFRESH_STARTUP_DELAY_MS,
            intervalMs: options.catalogRefreshIntervalMs ?? CATALOG_REFRESH_INTERVAL_MS,
            createPiClient: (refreshOptions) => createPiClient(withLaunchEnv(refreshOptions, this.launchEnvironment)),
          })
    this.catalogRefresher?.start()
  }

  register(app: acp.AgentApp): acp.AgentApp {
    return app
      .onRequest(acp.methods.agent.initialize, (context) => this.initialize(context.params))
      .onRequest(acp.methods.agent.authenticate, () => this.authenticate())
      .onRequest(acp.methods.agent.session.new, (context) =>
        this.guard(() => this.newSession({ params: context.params, sink: v1ClientSink(context.client) })),
      )
      .onRequest(acp.methods.agent.session.list, (context) => this.guard(() => this.listSessions(context)))
      .onRequest(acp.methods.agent.session.resume, (context) =>
        this.guard(() => this.resumeSession({ params: context.params, sink: v1ClientSink(context.client) })),
      )
      .onRequest(acp.methods.agent.session.load, (context) =>
        this.guard(() => this.loadSession({ params: context.params, sink: v1ClientSink(context.client) })),
      )
      .onRequest(acp.methods.agent.session.fork, (context) =>
        this.guard(() => this.forkSession({ params: context.params, sink: v1ClientSink(context.client) })),
      )
      .onRequest(acp.methods.agent.session.close, (context) => this.guard(() => this.closeSession(context)))
      .onRequest(acp.methods.agent.session.delete, (context) => this.guard(() => this.deleteSession(context)))
      .onRequest(acp.methods.agent.session.setConfigOption, (context) =>
        this.guard(() => this.setConfigOption(context)),
      )
      .onRequest(acp.methods.agent.session.prompt, (context) =>
        this.guard(() =>
          this.prompt({ params: context.params, signal: context.signal, sink: v1ClientSink(context.client) }),
        ),
      )
      .onNotification(acp.methods.agent.session.cancel, (context) => {
        this.cancel(context.params)
      })
      .onRequest(
        LAUNCH_ENV_METHOD,
        (params) => this.parseLaunchEnvironment(params),
        (context) => this.setLaunchEnvironment(context.params),
      )
  }

  /** What the connected client receives in the session and turn layers; read at
   * each session setup, so it applies to sessions set up after it. */
  setClientProfile(profile: ClientProfile): void {
    this.clientProfile = profile
  }

  /** Who is told of each turn Pi starts with no prompt, in sessions set up after this. */
  onSelfStartedTurn(hook: SelfStartedTurnHook): void {
    this.selfStartedTurnHook = hook
  }

  /** Parses a launch env request's params against the start-time settings. */
  parseLaunchEnvironment(params: unknown): LaunchEnvironment {
    return parseLaunchEnvRequest(params, this.options)
  }

  /** Stops every session subprocess, every subagent's, the warm spare and the
   * catalog refresher; called once the client connection closes. `stopped` closes
   * the window where a `session/new` still in flight would register a subprocess
   * into the just-cleared map and orphan it. */
  async stopAllSessions(): Promise<void> {
    this.stopped = true
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.all([
      ...sessions.map((session) => session.connection.stop()),
      this.subagents?.stopAll(),
      this.warmSpare?.stop(),
      this.catalogRefresher?.stop(),
    ])
  }

  initialize(params: InitializeRequest): InitializeResponse {
    const cursors = (params.clientCapabilities?.session?.cursors ?? null) !== null
    this.setClientProfile({
      notices: (params.clientCapabilities?.session?.notices ?? null) !== null,
      cursors,
      chunkMessageIds: cursors,
      subagents: (params.clientCapabilities?.subagents ?? null) !== null,
      agentTurns: true,
    })
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: AGENT_NAME, title: AGENT_TITLE, version: AGENT_VERSION },
      // Text and resource_link are ACP baseline (no capability flag). Image and
      // embedded context are inlined by session/prompt; audio is not supported.
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        // HTTP is served by Pi's own built-in MCP support, which rejects SSE; the
        // experimental `acp` transport has no client to proxy to and is refused.
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: {
          list: {},
          resume: {},
          fork: {},
          close: {},
          delete: {},
        },
        _meta: {
          [META_KEY_ACP_STACK_NAMESPACE]: {
            [META_KEY_LAUNCH_ENV]: {},
            [META_KEY_FORK_INSTRUCTIONS]: {},
            [META_KEY_FORK_TRIM]: {},
            [META_KEY_FORK_THROUGH_CURSOR]: {},
            [META_KEY_AGENT_TURNS]: {},
          },
        },
      },
    }
  }

  /** Every later Pi launch takes `environment`. A session's subprocess started on
   * the previous one is stopped once idle, and its next request wakes it on this
   * one; the warm spare is dropped. */
  setLaunchEnvironment(environment: LaunchEnvironment): Record<string, never> {
    // A parent replays its applies, so a request matching the current state restarts nothing.
    if (sameLaunchEnvironment(this.launchEnvironment, environment)) return {}
    this.launchEnvironment = environment
    this.warmSpare?.discard()
    for (const session of this.sessions.values()) session.connection.relaunchIfStale()
    this.subagents?.relaunchIfStale()
    return {}
  }

  async newSession(context: { params: NewSessionRequest; sink: ClientSink }): Promise<NewSessionResponse> {
    const startedAt = performance.now()
    const request = context.params
    const spare = this.warmSpare === undefined ? null : await this.warmSpare.take(request)
    if (spare !== null) {
      const session = await this.registerSession(spare.established, request)
      session.connection.announceCommands()
      if (this.options.logStartupTiming) {
        const totalMs = Math.round(performance.now() - startedAt)
        console.error(startupTimingLogLine(spare.established.sessionId, { mode: 'take', ageMs: spare.ageMs, totalMs }))
      }
      return { sessionId: spare.established.sessionId, configOptions: spare.configOptions }
    }
    const established = await establishSession(request, this.setupDeps(context.sink))
    const session = await this.registerSession(established, request)
    session.connection.announceCommands()
    return { sessionId: established.sessionId, configOptions: established.configOptions }
  }

  /** Pages over the store as it reads right now: the cursor is a plain offset
   * into the freshly sorted list, so a session added between pages can shift the
   * window. Pi has no stable list cursor to anchor to. */
  async listSessions(context: { params: ListSessionsRequest }): Promise<ListSessionsResponse> {
    const params = context.params
    const cwd = params.cwd ?? undefined
    if (cwd !== undefined && !isAbsolute(cwd)) throw invalidParams(`cwd must be an absolute path, got "${cwd}"`)
    const cursor = params.cursor ?? undefined
    if (cursor !== undefined && !SESSION_LIST_CURSOR_PATTERN.test(cursor)) {
      throw invalidParams(`cursor must be a whole-number offset, got "${cursor}"`)
    }

    const offset = cursor === undefined ? 0 : Number(cursor)
    const sessions = await listStoredSessions({ dirs: this.options.sessionDirs, cwd })
    const page = sessions.slice(offset, offset + SESSION_LIST_PAGE_SIZE)
    const nextOffset = offset + page.length
    return {
      sessions: page.map((info) => toSessionInfo(info, this.launchEnvironment.manualSessionTitles)),
      ...(nextOffset < sessions.length ? { nextCursor: String(nextOffset) } : {}),
    }
  }

  async resumeSession(context: { params: ResumeSessionRequest; sink: ClientSink }): Promise<ResumeSessionResponse> {
    const connection = await this.reopenSession(context)
    // A session opened from disk has no live subagents; a stored one is announced when it runs again.
    if (connection.exposesSubagents) this.subagents?.announceCurrent(connection)
    return { configOptions: connection.configOptions }
  }

  /** The resume shared with v2, which reports the session's subagents itself. */
  async reopenSession(context: { params: ResumeSessionRequest; sink: ClientSink }): Promise<SessionConnection> {
    const session = await this.openSession(context.params, context.sink)
    session.connection.announceCommands()
    return session.connection
  }

  /** What a replay of the session adds for its subagents, for a client shown them. */
  subagentReplayOf(connection: SessionConnection): ((messages: readonly ReplayMessage[]) => Promise<SubagentReplay>) | undefined {
    const subagents = connection.exposesSubagents ? this.subagents : undefined
    return subagents === undefined ? undefined : (messages) => subagents.replaySubagents(connection, messages)
  }

  /** The session's live subagents with their current state, for a client shown them. */
  currentSubagents(connection: SessionConnection): SubagentAnnouncement[] {
    return connection.exposesSubagents ? (this.subagents?.currentSubagents(connection) ?? []) : []
  }

  /** v2's resume of a live session: the request's MCP servers replace the
   * session's. A changed list restarts Pi on it once the session's work ends. */
  replaceMcpServers(sessionId: string, request: SessionSetupRequest): void {
    const session = this.registeredSession(sessionId)
    session.connection.replaceMcpServers(validateSessionRequest(request))
    session.setup = { cwd: session.setup.cwd, mcpServers: request.mcpServers }
  }

  async loadSession(context: { params: LoadSessionRequest; sink: ClientSink }): Promise<LoadSessionResponse> {
    const connection = (await this.openSession(context.params, context.sink)).connection
    // ACP puts the replayed history before the response, so this is awaited here
    // rather than deferred the way available_commands_update is.
    await connection.replayHistory(this.subagentReplayOf(connection))
    connection.announceCommands()
    // What the replay announced is history; each live subagent's current state follows the response.
    if (connection.exposesSubagents) this.subagents?.announceCurrent(connection)
    return { configOptions: connection.configOptions }
  }

  /** The adapter materializes the fork's file itself rather than handing Pi the
   * parent: Pi's own fork copies the parent verbatim, in-flight turn included,
   * and its RPC fork replaces the session inside the parent's own subprocess.
   * The result is opened like any stored session, so the fork is live and
   * promptable when this returns. */
  async forkSession(context: { params: ForkSessionRequest; sink: ClientSink }): Promise<ForkSessionResponse> {
    const request = context.params
    this.refuseSubagentSession(request.sessionId)
    validateSessionRequest(request)
    const instructions = forkInstructions(request._meta)
    const trim = forkTrim(request._meta)
    const cursorId = request.cursorId ?? undefined
    const throughCursorId = forkThroughCursorId(request._meta)
    if (cursorId !== undefined && throughCursorId !== undefined) {
      throw invalidParams(`cursorId and _meta.${META_KEY_ACP_STACK_NAMESPACE}.${META_KEY_FORK_THROUGH_CURSOR_ID} are mutually exclusive`)
    }

    // Same lookup as an open; no header-cwd equality, since forking a session
    // into another project directory is the point of the method.
    const parentPath =
      (await findSessionFile({ dirs: this.options.sessionDirs, id: request.sessionId, cwd: request.cwd })) ??
      (await findSessionFile({ dirs: this.options.sessionDirs, id: request.sessionId }))
    // A parent that never flushed a turn has no file, so from the store it does
    // not exist — the same reading `session/resume` takes.
    if (parentPath === null) throw acp.RequestError.resourceNotFound(request.sessionId)

    // Read before the file: Pi appends the user entry before reporting it, so a
    // true flag means the snapshot holds that entry. A false one at worst copies
    // a prompt Pi has just appended, unanswered.
    const parentUnsettledTurn = this.sessions.get(request.sessionId)?.connection.unsettledTurnInStore
    const parentEntries = await readSessionEntries(parentPath)
    // A through cut is taken from the settled entries, so a turn in flight after
    // the named prompt, prompted or self-started, stays out whole.
    const kept =
      cursorId !== undefined
        ? cursorCut(parentEntries, cursorId, request.sessionId)
        : throughCursorId !== undefined
          ? throughCursorCut(settledEntries(parentEntries, parentUnsettledTurn), throughCursorId, request.sessionId)
          : settledEntries(parentEntries, parentUnsettledTurn)
    const trimmed = trim ? trimForkEntries(kept) : { entries: kept, appended: [], removed: false }
    const from = keptHistoryCwd(kept, parentEntries)
    const to = resolve(request.cwd)
    const appended: AppendedEntry[] = [
      ...trimmed.appended,
      ...(from === undefined || from === to ? [] : [hiddenMessage(FORK_CWD_ENTRY_TYPE, forkCwdNotice(from, to), { from, to })]),
      ...(trimmed.removed ? [hiddenMessage(FORK_TRIM_NOTICE_ENTRY_TYPE, forkTrimNotice(resolve(parentPath)))] : []),
      ...(instructions === undefined ? [] : [hiddenMessage(FORK_INSTRUCTIONS_ENTRY_TYPE, instructions)]),
    ]
    const fork = writeForkFile({ dirs: this.options.sessionDirs, parentPath, entries: trimmed.entries, cwd: request.cwd, appended })

    let established: EstablishedSession
    try {
      established = await establishSession(request, this.setupDeps(context.sink), {
        kind: 'open',
        sessionFile: fork.path,
        expectedSessionId: fork.id,
      })
    } catch (error) {
      // The client never receives the id, so a file left behind would be a
      // listable, resumable session nobody asked for.
      await unlink(fork.path)
      throw error
    }
    const session = await this.registerSession(established, request)
    session.connection.announceCommands()
    return { sessionId: established.sessionId, configOptions: established.configOptions }
  }

  async closeSession(context: { params: CloseSessionRequest }): Promise<CloseSessionResponse> {
    const sessionId = context.params.sessionId
    this.refuseSubagentSession(sessionId)
    const session = this.sessions.get(sessionId)
    if (session === undefined) throw invalidParams(`unknown session "${sessionId}"`)
    // Dropped before the teardown so a concurrent request sees it gone rather
    // than reaching a subprocess that is already stopping.
    this.sessions.delete(sessionId)
    await session.connection.close()
    return {}
  }

  async deleteSession(context: { params: DeleteSessionRequest }): Promise<DeleteSessionResponse> {
    const sessionId = context.params.sessionId
    this.refuseSubagentSession(sessionId)
    // Looked up before the close so a lookup error leaves a live session running,
    // and again after it so a file Pi flushes on exit is found.
    let sessionFile = await findSessionFile({ dirs: this.options.sessionDirs, id: sessionId })
    const session = this.sessions.get(sessionId)
    if (session !== undefined) {
      this.sessions.delete(sessionId)
      await session.connection.close()
      sessionFile = await findSessionFile({ dirs: this.options.sessionDirs, id: sessionId })
    }
    if (sessionFile === null) return {}
    await unlink(sessionFile)
    await rm(bashLogDir(sessionFile, sessionId, tmpdir()), { recursive: true, force: true })
    // Left behind, the subagent sessions are unreachable rather than harmful.
    // Their log directories sit beside their files, inside the directory removed here.
    await this.subagents?.deleteStored(sessionId).catch((error: unknown) => {
      console.error(subagentLogLine(sessionId, `removing the subagent sessions of a deleted session failed: ${asMessage(error)}`))
    })
    return {}
  }

  async setConfigOption(context: {
    params: SetSessionConfigOptionRequest
  }): Promise<SetSessionConfigOptionResponse> {
    const params = context.params
    this.refuseSubagentSession(params.sessionId)
    const session = this.sessions.get(params.sessionId)
    if (session === undefined) throw invalidParams(`unknown session "${params.sessionId}"`)
    if ('type' in params && params.type === 'boolean') {
      throw invalidParams('boolean config options are not offered')
    }
    if (typeof params.value !== 'string') {
      throw invalidParams('a config option value must be a string')
    }
    const configOptions = await session.connection.applyConfigOption(params.configId, params.value)
    return { configOptions }
  }

  async prompt(context: { params: PromptRequest; signal: AbortSignal; sink: ClientSink }): Promise<PromptResponse> {
    const sessionId = context.params.sessionId
    this.refuseSubagentSession(sessionId)
    // Before the flatten, so an unknown session is refused ahead of its content.
    const connection = this.registeredSession(sessionId).connection
    const prompt = flattenPromptContent(context.params.prompt)
    // A client that takes no subagent sessions can show a turn only inside a prompt.
    if (this.clientProfile.subagents) return toPromptResponse(await this.promptSession({ sessionId, prompt, signal: context.signal, sink: context.sink }))
    const hold: PromptHold = { sessionId, cancelled: false, turns: [], wake: () => {} }
    // Watched from the start, since a turn can start and end in the prompted turn's usage reads.
    const unwatch = connection.watchSelfStartedTurns((outcome) => {
      hold.turns.push(outcome)
      hold.wake()
    })
    this.holds.add(hold)
    try {
      // A turn that ran while this prompt waited to be sent is an earlier one's.
      const onUserMessage = (): void => {
        hold.turns.length = 0
      }
      const prompted = await this.promptSession({ sessionId, prompt, signal: context.signal, sink: context.sink, onUserMessage })
      return toPromptResponse(await this.holdWhileSubagentsWork(hold, connection, prompted, context.signal))
    } finally {
      unwatch()
      this.holds.delete(hold)
    }
  }

  /** Runs one prompt on a registered session, whatever protocol carried it. */
  async promptSession(request: {
    sessionId: string
    prompt: FlattenedPrompt
    signal: AbortSignal
    sink: ClientSink
    onUserMessage?: UserMessageHook
  }): Promise<PromptOutcome> {
    const session = this.registeredSession(request.sessionId)
    const outcome = await session.connection.runPrompt(request.prompt, request.signal, request.onUserMessage)
    // Only once a prompt resolves, never at create or for a prompt refused
    // mid-turn, so the spawn stays off a running turn's CPU.
    this.warmSpare?.refill(session.setup, this.setupDeps(request.sink))
    return outcome
  }

  connectionOf(sessionId: string): SessionConnection | undefined {
    return this.sessions.get(sessionId)?.connection
  }

  /** The connection whose Pi runs `sessionId`'s processes: a session's own, or a live subagent's. */
  terminalOwnerOf(sessionId: string): SessionConnection | undefined {
    return this.connectionOf(sessionId) ?? this.subagents?.connectionOfSubagent(sessionId)
  }

  /** Cancels the session's turn and every subagent it runs, or the one subagent it names. */
  cancel(params: CancelNotification): void {
    if (this.subagents?.cancelSubagent(params.sessionId) === true) return
    for (const hold of this.holds) {
      if (hold.sessionId === params.sessionId) hold.cancelled = true
    }
    this.sessions.get(params.sessionId)?.connection.cancel()
    this.cancelSubagents(params.sessionId)
  }

  /** Every session method but `session/cancel` refuses a subagent's id: its parent runs it. */
  refuseSubagentSession(sessionId: string): void {
    const subagents = this.subagents
    if (subagents === undefined) return
    // Live, or announced by a session still open: stored, replayed or exited.
    if (subagents.isSubagent(sessionId) || [...this.sessions.values()].some((session) => subagents.isAnnounced(session.connection, sessionId))) {
      throw invalidParams(`session "${sessionId}" is a subagent session run by its parent session; a client may only cancel it`)
    }
  }

  cancelSubagents(sessionId: string): void {
    const connection = this.sessions.get(sessionId)?.connection
    if (connection !== undefined) this.subagents?.cancel(connection)
  }

  /** No auth methods are advertised, so the client must never call this. It is
   * invalid_params, not method_not_found: authenticate IS handled, but any
   * methodId is invalid when the set of offered methods is empty. */
  authenticate(): never {
    throw invalidParams(
      `${AGENT_NAME}: no authentication methods are advertised; Pi resolves credentials from its own environment`,
    )
  }

  /** Keeps a v1 prompt open past its turn while the session's subagents work, so
   * the turns their results start stream inside it. Answers with the last turn's
   * stop reason and the summed usage; its own abort answers `cancelled` at once. */
  private async holdWhileSubagentsWork(
    hold: PromptHold,
    connection: SessionConnection,
    prompted: PromptOutcome,
    signal: AbortSignal,
  ): Promise<PromptOutcome> {
    const subagents = this.subagents
    if (subagents === undefined) return prompted
    const aborted = new Promise<typeof ABORTED>((resolve) => {
      if (signal.aborted) resolve(ABORTED)
      else signal.addEventListener('abort', () => resolve(ABORTED), { once: true })
    })
    let { stopReason, usage } = prompted
    let held = false
    for (;;) {
      if (signal.aborted) return CANCELLED_PROMPT
      const turn = hold.turns.shift()
      if (turn !== undefined) {
        held = true
        const outcome = await Promise.race([turn, aborted])
        if (outcome === ABORTED) return CANCELLED_PROMPT
        stopReason = outcome.stopReason
        usage = addUsage(usage, outcome.usage)
        continue
      }
      if (!subagents.hasWork(connection)) break
      held = true
      const started = new Promise<void>((resolve) => {
        hold.wake = resolve
      })
      await Promise.race([subagents.untilNoWork(connection), started, aborted])
    }
    return { ...prompted, stopReason: held && hold.cancelled ? 'cancelled' : stopReason, usage }
  }

  /** The shared `session/resume` and `session/load` path. A live id is reused
   * rather than opened twice: Pi takes no lock on the file, so a second
   * subprocess on it would interleave appends. */
  private async openSession(
    request: ResumeSessionRequest | LoadSessionRequest,
    sink: ClientSink,
  ): Promise<LiveSession> {
    this.refuseSubagentSession(request.sessionId)
    validateSessionRequest(request)

    const live = this.sessions.get(request.sessionId)
    if (live !== undefined) {
      if (!samePath(live.connection.cwd, request.cwd)) {
        throw invalidParams(
          `session "${request.sessionId}" is open for cwd "${live.connection.cwd}", not "${request.cwd}"`,
        )
      }
      return live
    }

    // The request cwd narrows the scan; a miss there falls back to the whole
    // store so a session that belongs to another cwd is refused as such rather
    // than reported missing.
    const sessionFile =
      (await findSessionFile({ dirs: this.options.sessionDirs, id: request.sessionId, cwd: request.cwd })) ??
      (await findSessionFile({ dirs: this.options.sessionDirs, id: request.sessionId }))
    if (sessionFile === null) throw acp.RequestError.resourceNotFound(request.sessionId)

    // Pi adopts the header cwd on `--session` without checking the process cwd,
    // so the equality is enforced here, before anything is spawned.
    const stored = await readSessionInfo(sessionFile)
    if (stored === null) throw acp.RequestError.resourceNotFound(request.sessionId)
    if (!samePath(stored.cwd, request.cwd)) {
      throw invalidParams(
        `session "${request.sessionId}" belongs to cwd "${stored.cwd}", not "${request.cwd}"`,
      )
    }

    const established = await establishSession(request, this.setupDeps(sink), {
      kind: 'open',
      sessionFile,
      expectedSessionId: request.sessionId,
    })
    return await this.registerSession(established, request)
  }

  private async registerSession(established: EstablishedSession, request: SessionSetupRequest): Promise<LiveSession> {
    if (this.stopped || this.sessions.has(established.sessionId)) {
      await established.connection.stop()
      throw new acp.RequestError(
        JSONRPC_INTERNAL_ERROR,
        this.stopped
          ? 'the client connection closed during session setup'
          : `Pi returned a duplicate session id "${established.sessionId}"`,
      )
    }
    const session: LiveSession = {
      connection: established.connection,
      setup: { cwd: request.cwd, mcpServers: request.mcpServers },
    }
    this.sessions.set(established.sessionId, session)
    if (this.options.idleTimeoutMs !== undefined) session.connection.enableIdleTeardown(this.options.idleTimeoutMs)
    // A launch env that arrived while this one was starting was not sent to it.
    session.connection.relaunchIfStale()
    return session
  }

  private registeredSession(sessionId: string): LiveSession {
    const session = this.sessions.get(sessionId)
    if (session === undefined) throw invalidParams(`unknown session "${sessionId}"`)
    return session
  }

  private setupDeps(sink: ClientSink): SessionSetupDeps {
    return {
      launch: this.options.launch,
      rpcTimeoutMs: this.options.rpcTimeoutMs,
      sink,
      clientSupportsNotices: this.clientProfile.notices,
      clientSupportsCursors: this.clientProfile.cursors,
      chunkMessageIds: this.clientProfile.chunkMessageIds,
      clientSupportsSubagents: this.clientProfile.subagents,
      reportsAgentTurns: this.clientProfile.agentTurns,
      gateExtensionPath: this.options.gateExtensionPath,
      promptKeyExtensionPath: this.options.promptKeyExtensionPath,
      backgroundBashExtensionPath: this.options.backgroundBashExtensionPath,
      decideExtensionPath: this.options.decideExtensionPath,
      mcpExtensionPath: this.options.mcpExtensionPath,
      hiddenCommands: this.options.hiddenCommands,
      launchEnvironment: () => this.launchEnvironment,
      logStartupTiming: this.options.logStartupTiming,
      createPiClient: this.options.createPiClient,
      onSelfStartedTurn: this.selfStartedTurnHook,
      subagentExtensionPath: this.options.subagentRuntime?.extensionPath,
      subagentHost: this.subagents,
      planExtensionPath: this.options.planExtensionPath,
      providersExtensionPath: this.options.providersExtensionPath,
    }
  }

  /** Maps a transport error thrown from a handler onto a message-preserving
   * `RequestError`; a `RequestError` (a deliberate protocol error) passes through. */
  private async guard<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op()
    } catch (error) {
      throw toRequestError(error)
    }
  }
}

/** All three keys are required, and each replaces its whole part of the state.
 * The params carry key material, so a refusal names the key and never a value.
 * A setting the adapter reads (`PI_ACP_PROVIDER_MODELS`, `PI_ACP_MANUAL_SESSION_TITLES`,
 * `PI_ACP_SUBAGENTS`, `PI_ACP_SUBAGENT_LIMIT`, `PI_ACP_SUBAGENT_MODEL_REQUIRED`,
 * `PI_ACP_SUBAGENT_MODELS`, `PI_ACP_PLAN_TOOL`, `PI_ACP_PROVIDERS`, `PI_ACP_TERMINAL_REPLAY` and its caps) in neither `env` nor
 * `unset` keeps its start-time value; one in `unset` takes its default. */
function parseLaunchEnvRequest(
  params: unknown,
  inherited: Pick<
    PiAcpServerOptions,
    | 'providerModels'
    | 'manualSessionTitles'
    | 'subagents'
    | 'subagentLimit'
    | 'subagentModelRequired'
    | 'subagentModels'
    | 'planTool'
    | 'declaresProviders'
    | 'terminalReplay'
  >,
): LaunchEnvironment {
  const record: Record<string, unknown> = isRecord(params) ? params : {}
  const env = record['env']
  const unset = record['unset']
  const hideProviders = record['hideProviders']
  if (!isEnvMap(env)) throw invalidParams(`${LAUNCH_ENV_METHOD}: env must map variable names to string values`)
  if (!isStringList(unset) || !unset.every(isEnvName)) {
    throw invalidParams(`${LAUNCH_ENV_METHOD}: unset must be an array of variable names`)
  }
  if (!isStringList(hideProviders)) throw invalidParams(`${LAUNCH_ENV_METHOD}: hideProviders must be an array of strings`)
  const refuse = (message: string): acp.RequestError => invalidParams(`${LAUNCH_ENV_METHOD}: env ${message}`)
  // Each parse reads an absent value as the setting's default.
  const setting = <T>(name: string, parse: (raw: string | undefined, fail: typeof refuse) => T, startTime: T): T =>
    Object.hasOwn(env, name) ? parse(env[name], refuse) : unset.includes(name) ? parse(undefined, refuse) : startTime
  const startTimeReplay = inherited.terminalReplay ?? DEFAULT_TERMINAL_REPLAY
  return {
    env,
    unset,
    hiddenProviders: new Set(hideProviders),
    providerModels: setting(ENV_PROVIDER_MODELS, parseProviderModels, inherited.providerModels),
    manualSessionTitles: setting(ENV_MANUAL_SESSION_TITLES, parseManualSessionTitles, inherited.manualSessionTitles === true),
    subagents: setting(ENV_SUBAGENTS, parseSubagents, inherited.subagents !== false),
    subagentLimit: setting(ENV_SUBAGENT_LIMIT, parseSubagentLimit, inherited.subagentLimit ?? DEFAULT_SUBAGENT_LIMIT),
    subagentModelRequired: setting(ENV_SUBAGENT_MODEL_REQUIRED, parseSubagentModelRequired, inherited.subagentModelRequired === true),
    subagentModels: setting(ENV_SUBAGENT_MODELS, parseSubagentModels, inherited.subagentModels ?? NO_SUBAGENT_MODELS),
    planTool: setting(ENV_PLAN_TOOL, parsePlanTool, inherited.planTool === true),
    declaresProviders: setting(ENV_PROVIDERS, parseDeclaresProviders, inherited.declaresProviders === true),
    terminalReplay: {
      mode: setting(ENV_TERMINAL_REPLAY, parseTerminalReplayMode, startTimeReplay.mode),
      lines: setting(ENV_TERMINAL_REPLAY_LINES, parseTerminalReplayLines, startTimeReplay.lines),
      bytes: setting(ENV_TERMINAL_REPLAY_BYTES, parseTerminalReplayBytes, startTimeReplay.bytes),
    },
  }
}

function toPromptResponse({ stopReason, usage, promptCursorId }: PromptOutcome): PromptResponse {
  return {
    stopReason,
    ...(usage === undefined ? {} : { usage }),
    ...(promptCursorId === undefined
      ? {}
      : { _meta: { [META_KEY_ACP_STACK_NAMESPACE]: { [META_KEY_PROMPT_CURSOR_ID]: promptCursorId } } }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function isEnvName(name: string): boolean {
  return LAUNCH_ENV_NAME_PATTERN.test(name)
}

function isEnvMap(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([name, entry]) => isEnvName(name) && typeof entry === 'string' && LAUNCH_ENV_VALUE_PATTERN.test(entry),
    )
  )
}

/** `unset` and the hide list compare as sets; an absent hide list hides none. */
function sameLaunchEnvironment(left: LaunchEnvironment, right: LaunchEnvironment): boolean {
  const names = Object.keys(left.env)
  return (
    names.length === Object.keys(right.env).length &&
    names.every((name) => left.env[name] === right.env[name]) &&
    sameSet(new Set(left.unset), new Set(right.unset)) &&
    sameSet(left.hiddenProviders ?? new Set(), right.hiddenProviders ?? new Set())
  )
}

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((entry) => right.has(entry))
}

/** The parent entries a fork at `cursorId` keeps: the ancestor path of the user
 * entry the cursor lies before, that entry excluded. Unlike the whole-session
 * copy this drops entries off the kept path, so an abandoned Pi-side branch does
 * not travel. Only a user entry on the current branch has a cursor, the branch
 * ending at the file's last entry as Pi reads it; any other id is refused,
 * never forked whole. */
function cursorCut(
  entries: readonly SessionFileEntry[],
  cursorId: string,
  sessionId: string,
): readonly SessionFileEntry[] {
  return branchEntriesBefore(entries, announcedCursor(entries, cursorId, sessionId).entryId)
}

/** The parent entries a fork through `cursorId` keeps: the current branch through
 * the whole turn of the prompt the cursor lies before. */
function throughCursorCut(
  entries: readonly SessionFileEntry[],
  cursorId: string,
  sessionId: string,
): readonly SessionFileEntry[] {
  const { entryId, leafId } = announcedCursor(entries, cursorId, sessionId)
  return branchEntriesThroughTurn(entries, leafId, entryId)
}

/** The user entry a cursor lies before, which must be on the branch that ends at
 * the file's last entry, with that entry's id as the leaf. */
function announcedCursor(
  entries: readonly SessionFileEntry[],
  cursorId: string,
  sessionId: string,
): { entryId: string; leafId: string } {
  const entryId = entryIdOfCursor(cursorId)
  const leafId = entries.filter((entry) => entry.type !== SESSION_ENTRY_TYPE_HEADER).at(-1)?.id
  if (entryId === undefined || typeof leafId !== 'string' || !branchUserEntryIds(entries, leafId).includes(entryId)) {
    throw invalidParams(`cursor "${cursorId}" is not one session "${sessionId}" announced`)
  }
  return { entryId, leafId }
}

/** `_meta.acpStack.forkInstructions`, `null` and an empty string being none. The
 * text is prompt-like, so a refusal never echoes it. */
function forkInstructions(meta: unknown): string | undefined {
  const namespace = isRecord(meta) ? meta[META_KEY_ACP_STACK_NAMESPACE] : undefined
  const value = isRecord(namespace) ? namespace[META_KEY_FORK_INSTRUCTIONS] : undefined
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || Buffer.byteLength(value) > FORK_INSTRUCTIONS_MAX_BYTES) {
    throw invalidParams(
      `_meta.${META_KEY_ACP_STACK_NAMESPACE}.${META_KEY_FORK_INSTRUCTIONS} must be a string of at most ${FORK_INSTRUCTIONS_MAX_BYTES} UTF-8 bytes`,
    )
  }
  return value === '' ? undefined : value
}

/** `_meta.acpStack.forkTrim`, absent being false. */
function forkTrim(meta: unknown): boolean {
  const namespace = isRecord(meta) ? meta[META_KEY_ACP_STACK_NAMESPACE] : undefined
  const value = isRecord(namespace) ? namespace[META_KEY_FORK_TRIM] : undefined
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw invalidParams(`_meta.${META_KEY_ACP_STACK_NAMESPACE}.${META_KEY_FORK_TRIM} must be a boolean`)
  return value
}

/** `_meta.acpStack.forkThroughCursorId`, `null` being none, as for `cursorId`. */
function forkThroughCursorId(meta: unknown): string | undefined {
  const namespace = isRecord(meta) ? meta[META_KEY_ACP_STACK_NAMESPACE] : undefined
  const value = isRecord(namespace) ? namespace[META_KEY_FORK_THROUGH_CURSOR_ID] : undefined
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw invalidParams(`_meta.${META_KEY_ACP_STACK_NAMESPACE}.${META_KEY_FORK_THROUGH_CURSOR_ID} must be a string`)
  }
  return value
}

function toSessionInfo(info: SessionFileInfo, manualSessionTitles: boolean): SessionInfo {
  return {
    sessionId: info.id,
    cwd: info.cwd,
    title: sessionTitle(info, manualSessionTitles),
    updatedAt: info.modified.toISOString(),
  }
}

/** Pi's own session picker shows the name when there is one and the opening user
 * message otherwise; `null` for a session with neither, or with no name under
 * manual session titles. */
function sessionTitle(info: SessionFileInfo, manualSessionTitles: boolean): string | null {
  if (info.name !== undefined) return info.name
  if (manualSessionTitles || info.firstMessage === undefined) return null
  return deriveTitle(info.firstMessage) || null
}

/** An empty header cwd never matches: `resolve("")` is the adapter's own cwd. */
function samePath(left: string, right: string): boolean {
  return left !== '' && right !== '' && resolve(left) === resolve(right)
}

function invalidParams(message: string): acp.RequestError {
  return new acp.RequestError(JSONRPC_INVALID_PARAMS, message)
}
