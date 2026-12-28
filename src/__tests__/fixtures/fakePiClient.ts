import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Usage } from '@agentclientprotocol/sdk/unstable'

import {
  BASH_KILL_COMMAND,
  COMMAND_ARG_SEPARATOR,
  COMMAND_PREFIX,
  PI_SESSION_ARG,
  PROMPT_KEY_COMMAND,
  PROMPT_KEY_ENTRY_TYPE,
} from '../../constants.js'
import { PiRpcError } from '../../pi/errors.js'
import type { RpcNotifyRequest, StartupTiming } from '../../pi/PiRpcClient.js'
import type { PromptDisposition, RpcExtensionUIRequest, RpcExtensionUIResponse } from '../../pi/types.js'
import type { CreatePiClient, PiClientLike } from '../../session/SessionConnection.js'
import type { JsonAgentSessionEvent } from '../../pi/types.js'

// The subset of RpcSessionState the session layer reads; the rest is never
// touched, so the fake omits it and casts on the way out.
export interface FakeState {
  sessionId: string
  thinkingLevel: string
  model?: { provider: string; id: string; name: string } | undefined
  sessionName?: string
  /** Pi's own file for the session; a session without one announces no prompt cursors. */
  sessionFile?: string
}

/** `SessionStats` minus the file and id, which the fake reads from its state as
 * Pi does. */
export interface FakeStats {
  userMessages: number
  assistantMessages: number
  toolCalls: number
  toolResults: number
  totalMessages: number
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
  cost: number
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null }
}

export const DEFAULT_STATS: FakeStats = {
  userMessages: 1,
  assistantMessages: 1,
  toolCalls: 0,
  toolResults: 0,
  totalMessages: 2,
  tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 },
  cost: 0.05,
  contextUsage: { tokens: 1234, contextWindow: 200_000, percent: 1 },
}

/** What the fake adds to its session totals for each `prompt` it acks as
 * `started` and each `compact` that succeeds. */
export const DEFAULT_TURN_TOKENS: FakeStats['tokens'] = { input: 40, output: 15, cacheRead: 200, cacheWrite: 60, total: 315 }

/** The ACP usage one DEFAULT_TURN_TOKENS turn reports. */
export const DEFAULT_TURN_USAGE: Usage = {
  inputTokens: 40,
  outputTokens: 15,
  cachedReadTokens: 200,
  cachedWriteTokens: 60,
  totalTokens: 315,
}

/** The `CompactionResult` subset the adapter reads. */
export interface FakeCompaction {
  summary: string
  firstKeptEntryId: string
  tokensBefore: number
}

export const DEFAULT_COMPACTION: FakeCompaction = { summary: 'summary', firstKeptEntryId: 'entry-1', tokensBefore: 12_345 }

/** A real template with no `argument-hint`, so a `review` fixture advertises no `input`. */
export const REVIEW_TEMPLATE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), 'prompts/review.md')
/** For a skill or extension command, whose file the adapter never opens. */
export const UNREAD_SOURCE_INFO = { path: '/pi-acp-fixture/unread-source' }

export interface FakeCommand {
  name: string
  description?: string
  source: string
  sourceInfo: { path: string }
}

/** A custom entry as Pi stores one an extension appended. */
export interface FakeCustomEntry {
  type: 'custom'
  customType: string
  data: unknown
  id: string
  parentId: string | null
  timestamp: string
}

const PROMPT_KEY_COMMAND_PREFIX = `${COMMAND_PREFIX}${PROMPT_KEY_COMMAND}${COMMAND_ARG_SEPARATOR}`
const CUSTOM_ENTRY_TIMESTAMP = '2026-01-01T00:00:01.000Z'
const PROMPT_KEY_FAKE_COMMAND: FakeCommand = { name: PROMPT_KEY_COMMAND, source: 'extension', sourceInfo: UNREAD_SOURCE_INFO }
const BASH_KILL_COMMAND_PREFIX = `${COMMAND_PREFIX}${BASH_KILL_COMMAND}${COMMAND_ARG_SEPARATOR}`
const BASH_KILL_FAKE_COMMAND: FakeCommand = { name: BASH_KILL_COMMAND, source: 'extension', sourceInfo: UNREAD_SOURCE_INFO }

export interface FakePiSpec {
  state: FakeState
  models: { provider: string; id: string; name: string }[]
  levels: string[]
  commands: FakeCommand[]
  /** `get_session_stats` fields laid over DEFAULT_STATS and the running token
   * totals; a function is called with the 0-based index among the reads the fake
   * answers, so a test can script the totals before and after a turn. */
  stats?: Partial<FakeStats> | ((read: number) => Partial<FakeStats>)
  /** The `get_messages` history a `session/load` replays; a function is called
   * per request, so a test can answer from a file written after setup. */
  messages?: readonly unknown[] | (() => readonly unknown[])
  /** The `get_entries` session tree; a function is called per request, so a test
   * can grow the tree between turns. */
  entries?: readonly unknown[] | (() => readonly unknown[])
  /** Awaited before `get_entries` answers, so a test can hold the read open. */
  onEntries?: () => Promise<void>
  /** A command type that should reject, to exercise error paths. */
  failOn?: string
  /** A command type that should reject only on its first call, then succeed. */
  failOnce?: string
  /** Makes a `prompt` command reject as a failed preflight. */
  preflightFails?: boolean
  /** How the `prompt` ack says Pi dispatched it; `started` when unset. A function
   * decides per prompt message. */
  promptDisposition?: PromptDisposition | ((message: string) => PromptDisposition)
  /** Emits events synchronously while the `prompt` request is in flight (before
   * the ack resolves), to exercise subscribe-before-send ordering. */
  onPrompt?: (emit: (event: JsonAgentSessionEvent) => void) => void
  /** Loads the prompt key extension: `get_commands` lists its command, which
   * hands the custom entry, parented on the current leaf, to this hook to add to
   * `entries`, reports it with `entry_appended`, then acks `handled`. */
  appendEntry?: (entry: FakeCustomEntry) => void
  /** The key command's handler throws before it appends; Pi reports the error
   * as an extension error and still acks `handled`. */
  keyCommandThrows?: boolean
  /** Loads the background bash kill command: `get_commands` lists it, and its
   * prompt hands the tool call id to this hook, then acks `handled`. */
  bashKill?: (toolCallId: string) => void
  /** Runs while a `steer` is in flight, after it is queued, before the ack. */
  onSteer?: (emit: (event: JsonAgentSessionEvent) => void) => void
  /** The level a `set_model` moves the session to, which the fake stores and then
   * announces before it answers, the way Pi applies the new model's level. */
  setModelLevel?: string
  /** Awaited before `set_model` answers, so a test can hold the change open. */
  onSetModel?: () => Promise<void>
  /** Reports the id in the header of the file a spawn opens with `--session`, the
   * way Pi adopts the id of the session it opened. Off by default, so a spawn
   * keeps reporting `state.sessionId` and an id mismatch stays exercisable. */
  sessionIdFromSessionFile?: boolean
  /** Answers `compact` (DEFAULT_COMPACTION when unset). A test holds the
   * compaction open by returning a promise it settles itself; `abort` never
   * settles it, since Pi's `abort` does not stop a manual compaction. */
  onCompact?: (customInstructions: string | undefined) => Promise<FakeCompaction>
  /** Awaited before `get_session_stats` answers, with the same read index as
   * `stats`, so a test can hold one read open, or fail it, by returning a promise
   * it settles itself. A turn's baseline is read 0 on a fresh session. */
  onSessionStats?: (read: number) => Promise<void>
  /** Runs inside `start()`, before the readiness answer, the way an extension's
   * `session_start` handler notifies while Pi starts. */
  onStart?: (notify: (request: RpcNotifyRequest) => void) => void
  startupTiming?: StartupTiming
  /** What the subprocess wrote to stderr; empty when unset. */
  stderr?: string
}

export interface FakePiClient {
  createPiClient: CreatePiClient
  calls: Array<Record<string, unknown>>
  /** One entry per spawn, so a test can assert the `--session` args, the MCP
   * environment, and that a reused session spawned nothing new. */
  spawns: Array<{ cwd: string; args: readonly string[]; env?: NodeJS.ProcessEnv | undefined }>
  wasStopped: () => boolean
  /** Feeds an event through the transport's `onEvent` (the session router). */
  emit: (event: JsonAgentSessionEvent) => void
  /** Fires the transport's `onExit`. */
  exit: (error: Error) => void
  /** Drives an extension UI request through the wired `onExtensionUiRequest`. */
  requestUi: (request: RpcExtensionUIRequest) => Promise<RpcExtensionUIResponse>
  /** Drives an extension notify through the wired `onNotify`. */
  notify: (request: RpcNotifyRequest) => void
  /** Pi's steering queue, oldest first. Like Pi, the fake takes a message off
   * its queues as a user `message_start` with its text is emitted, announcing
   * it with a `queue_update` first; `clear_queue` empties both. */
  steering: string[]
  followUp: string[]
  /** An extension's `pi.sendUserMessage(text, { deliverAs })` while a run streams. */
  sendUserMessage: (text: string, deliverAs: 'steer' | 'followUp') => void
}

function readHeaderSessionId(sessionFile: string | undefined): string {
  if (sessionFile === undefined) throw new Error(`fake pi: ${PI_SESSION_ARG} carries no path`)
  const [firstLine] = readFileSync(sessionFile, 'utf8').split('\n')
  const header = JSON.parse(firstLine ?? '') as { id?: unknown }
  if (typeof header.id !== 'string') throw new Error(`fake pi: no session id in the header of ${sessionFile}`)
  return header.id
}

export function makeFakePiClient(spec: FakePiSpec): FakePiClient {
  const calls: Array<Record<string, unknown>> = []
  const steering: string[] = []
  const followUp: string[] = []
  const failedOnce = new Set<string>()
  let state = spec.state
  let tokens = DEFAULT_STATS.tokens
  let statsReads = 0
  const addTurnTokens = (): void => {
    tokens = {
      input: tokens.input + DEFAULT_TURN_TOKENS.input,
      output: tokens.output + DEFAULT_TURN_TOKENS.output,
      cacheRead: tokens.cacheRead + DEFAULT_TURN_TOKENS.cacheRead,
      cacheWrite: tokens.cacheWrite + DEFAULT_TURN_TOKENS.cacheWrite,
      total: tokens.total + DEFAULT_TURN_TOKENS.total,
    }
  }
  let stopped = false
  let onEvent: ((event: JsonAgentSessionEvent) => void) | undefined
  let onExit: ((error: Error) => void) | undefined
  let onExtensionUiRequest: ((request: RpcExtensionUIRequest) => Promise<RpcExtensionUIResponse>) | undefined
  let onNotify: ((request: RpcNotifyRequest) => void) | undefined
  const emitQueueUpdate = (): void => onEvent?.({ type: 'queue_update', steering: [...steering], followUp: [...followUp] })
  /** Pi's `message_start` rule: the first queued entry with the user message's
   * text leaves its queue, steering first. */
  const emit = (event: JsonAgentSessionEvent): void => {
    if (event.type === 'message_start' && 'role' in event.message && event.message.role === 'user') {
      const text = messageText(event.message.content)
      const queue = steering.includes(text) ? steering : followUp.includes(text) ? followUp : undefined
      if (queue !== undefined) {
        queue.splice(queue.indexOf(text), 1)
        emitQueueUpdate()
      }
    }
    onEvent?.(event)
  }
  const notify = (request: RpcNotifyRequest): void => {
    if (onNotify === undefined) throw new Error('fake pi: no onNotify handler wired')
    onNotify(request)
  }

  /** The session tree as `get_entries` answers it: the leaf is the last entry. */
  const readTree = (): { entries: readonly unknown[]; leafId: string | null } => {
    const entries = typeof spec.entries === 'function' ? spec.entries() : (spec.entries ?? [])
    const last = entries.at(-1) as { id?: unknown } | undefined
    return { entries, leafId: typeof last?.id === 'string' ? last.id : null }
  }

  const respond = async (command: Record<string, unknown> & { type: string }): Promise<unknown> => {
    calls.push(command)
    if (spec.failOn === command.type) throw new Error(`fake pi: ${command.type} failed`)
    if (spec.failOnce === command.type && !failedOnce.has(command.type)) {
      failedOnce.add(command.type)
      throw new Error(`fake pi: ${command.type} failed once`)
    }
    switch (command.type) {
      case 'get_state':
        return { type: 'response', command: 'get_state', success: true, data: state }
      case 'get_available_models':
        return { type: 'response', command: 'get_available_models', success: true, data: { models: spec.models } }
      case 'get_available_thinking_levels':
        return { type: 'response', command: 'get_available_thinking_levels', success: true, data: { levels: spec.levels } }
      case 'get_commands': {
        const commands = [
          ...spec.commands,
          ...(spec.appendEntry === undefined ? [] : [PROMPT_KEY_FAKE_COMMAND]),
          ...(spec.bashKill === undefined ? [] : [BASH_KILL_FAKE_COMMAND]),
        ]
        return { type: 'response', command: 'get_commands', success: true, data: { commands } }
      }
      case 'get_messages':
        return { type: 'response', command: 'get_messages', success: true, data: { messages: typeof spec.messages === 'function' ? spec.messages() : (spec.messages ?? []) } }
      case 'get_entries': {
        await spec.onEntries?.()
        return { type: 'response', command: 'get_entries', success: true, data: readTree() }
      }
      case 'set_model': {
        await spec.onSetModel?.()
        const model = spec.models.find((m) => m.provider === command['provider'] && m.id === command['modelId'])
        state = { ...state, model: model ?? state.model }
        if (spec.setModelLevel !== undefined) {
          state = { ...state, thinkingLevel: spec.setModelLevel }
          emit({ type: 'thinking_level_changed', level: spec.setModelLevel } as never)
        }
        return { type: 'response', command: 'set_model', success: true, data: model }
      }
      case 'set_thinking_level':
        state = { ...state, thinkingLevel: command['level'] as string }
        return { type: 'response', command: 'set_thinking_level', success: true }
      case 'set_session_name': {
        // Pi's own rules: the RPC handler trims and refuses an empty name, and
        // the session store turns line breaks into spaces.
        const name = (command['name'] as string).trim()
        if (name === '') throw new Error('fake pi: Session name cannot be empty')
        state = { ...state, sessionName: name.replace(/[\r\n]+/g, ' ').trim() }
        return { type: 'response', command: 'set_session_name', success: true }
      }
      case 'get_session_stats': {
        // Taken on arrival: Pi answers in order, so a read sent just ahead of a
        // `prompt` must not see the tokens that prompt adds.
        const read = statsReads++
        const overrides = typeof spec.stats === 'function' ? spec.stats(read) : spec.stats
        const data = { sessionFile: state.sessionFile, sessionId: state.sessionId, ...DEFAULT_STATS, tokens, ...overrides }
        await spec.onSessionStats?.(read)
        return { type: 'response', command: 'get_session_stats', success: true, data }
      }
      case 'compact': {
        const customInstructions = command['customInstructions'] as string | undefined
        const data = await (spec.onCompact?.(customInstructions) ?? DEFAULT_COMPACTION)
        addTurnTokens()
        return { type: 'response', command: 'compact', success: true, data }
      }
      case 'prompt': {
        const message = command['message'] as string
        // Pi runs an extension command before any preflight, mid-turn too.
        if (spec.appendEntry !== undefined && message.startsWith(PROMPT_KEY_COMMAND_PREFIX)) {
          if (spec.keyCommandThrows !== true) {
            const data: unknown = JSON.parse(message.slice(PROMPT_KEY_COMMAND_PREFIX.length))
            const { entries, leafId } = readTree()
            const entry: FakeCustomEntry = {
              type: 'custom',
              customType: PROMPT_KEY_ENTRY_TYPE,
              data,
              id: `entry-k${entries.length + 1}`,
              parentId: leafId,
              timestamp: CUSTOM_ENTRY_TIMESTAMP,
            }
            spec.appendEntry(entry)
            emit({ type: 'entry_appended', entry } as never)
          }
          return { type: 'response', command: 'prompt', success: true, data: { disposition: 'handled' } }
        }
        if (spec.bashKill !== undefined && message.startsWith(BASH_KILL_COMMAND_PREFIX)) {
          const data = JSON.parse(message.slice(BASH_KILL_COMMAND_PREFIX.length)) as { toolCallId: string }
          spec.bashKill(data.toolCallId)
          return { type: 'response', command: 'prompt', success: true, data: { disposition: 'handled' } }
        }
        if (spec.preflightFails) throw new Error('fake pi: prompt preflight failed')
        const scripted = spec.promptDisposition ?? 'started'
        const disposition = typeof scripted === 'function' ? scripted(message) : scripted
        if (disposition === 'started') addTurnTokens()
        spec.onPrompt?.(emit)
        return { type: 'response', command: 'prompt', success: true, data: { disposition } }
      }
      case 'steer': {
        // Pi's own rule: an extension command cannot be queued.
        const message = command['message'] as string
        const extensionCommand = spec.commands.find(
          (candidate) => candidate.source === 'extension' && (message === `/${candidate.name}` || message.startsWith(`/${candidate.name} `)),
        )
        if (extensionCommand !== undefined) {
          throw new PiRpcError('steer', `Extension command "/${extensionCommand.name}" cannot be queued.`)
        }
        steering.push(message)
        emitQueueUpdate()
        spec.onSteer?.(emit)
        return { type: 'response', command: 'steer', success: true, data: { disposition: 'queued' } }
      }
      case 'clear_queue': {
        const removed = { steering: steering.splice(0), followUp: followUp.splice(0) }
        emitQueueUpdate()
        return { type: 'response', command: 'clear_queue', success: true, data: removed }
      }
      case 'abort':
        return { type: 'response', command: 'abort', success: true }
      default:
        throw new Error(`fake pi: unexpected command ${command.type}`)
    }
  }

  const client: PiClientLike = {
    start: (async () => {
      spec.onStart?.(notify)
      return state
    }) as unknown as PiClientLike['start'],
    request: respond as unknown as PiClientLike['request'],
    stop: async () => {
      stopped = true
    },
    startupTiming: spec.startupTiming,
    stderrTail: () => spec.stderr ?? '',
  }

  const spawns: Array<{ cwd: string; args: readonly string[]; env?: NodeJS.ProcessEnv | undefined }> = []
  const createPiClient: CreatePiClient = (options) => {
    const args = options.args ?? []
    spawns.push({ cwd: options.cwd, args, env: options.env })
    const sessionArgIndex = args.indexOf(PI_SESSION_ARG)
    if (spec.sessionIdFromSessionFile && sessionArgIndex !== -1) {
      const sessionFile = args[sessionArgIndex + 1]
      const sessionId = readHeaderSessionId(sessionFile)
      // Pi reports the file it opened, as `get_state` does after `--session`.
      state = { ...state, sessionId, ...(sessionFile === undefined ? {} : { sessionFile }) }
    }
    onEvent = options.onEvent
    onExit = options.onExit
    onExtensionUiRequest = options.onExtensionUiRequest
    onNotify = options.onNotify
    return client
  }

  return {
    createPiClient,
    calls,
    spawns,
    wasStopped: () => stopped,
    emit,
    exit: (error) => onExit?.(error),
    requestUi: (request) => {
      if (onExtensionUiRequest === undefined) throw new Error('fake pi: no onExtensionUiRequest handler wired')
      return onExtensionUiRequest(request)
    },
    notify,
    steering,
    followUp,
    sendUserMessage: (text, deliverAs) => {
      ;(deliverAs === 'steer' ? steering : followUp).push(text)
      emitQueueUpdate()
    },
  }
}

/** Pi's `contentText`: a string, or the text blocks joined. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block: { type?: unknown; text?: unknown }) => (block.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('')
}
