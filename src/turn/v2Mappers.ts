import type {
  AvailableCommand,
  AvailableCommandInput,
  ContentBlock,
  ListSessionsResponse,
  McpServer,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
  SessionConfigSelectOptions,
  SessionUpdate,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable'
import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'

import {
  GIT_QUOTE_NAMED_ESCAPES,
  GIT_QUOTE_OCTAL_WIDTH,
  GIT_QUOTE_PRINTABLE_FIRST,
  GIT_QUOTE_PRINTABLE_LAST,
  JSONRPC_INVALID_PARAMS,
  META_KEY_ACP_STACK_NAMESPACE,
  META_KEY_BACKGROUNDED,
  PERMISSION_TITLE_FALLBACK,
  PI_PATCH_FIRST_HUNK,
  V2_FIRST_LINE,
  V2_PLAN_ID,
  ZED_TERMINAL_META_KEYS,
} from '../constants.js'

// Every v2 object is built field by field, so no v1-only key (`tool_call`, `id`,
// `group`) reaches the wire. v1 reads a null field as unset, while v2 reads it as
// a clear, so a null is omitted unless v1 also defines it as a clear.

type ToolCallKind = 'tool_call' | 'tool_call_update'

/** The v2 form of a v1 update the session and turn layers emit, in send order;
 * a shell tool call update can carry several, or none. A kind without a v2
 * translation yet throws rather than passing through. */
export function toV2Updates(update: SessionUpdate): acpV2.SessionUpdate[] {
  if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') return toV2ToolCallUpdates(update)
  return [toV2Update(update)]
}

function toV2Update(update: Exclude<SessionUpdate, { sessionUpdate: ToolCallKind }>): acpV2.SessionUpdate {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      return { sessionUpdate: 'agent_message_chunk', ...toV2Chunk(update) }
    case 'agent_thought_chunk':
      return { sessionUpdate: 'agent_thought_chunk', ...toV2Chunk(update) }
    case 'available_commands_update':
      return {
        sessionUpdate: 'available_commands_update',
        availableCommands: toV2Commands(update.availableCommands),
        ...present('_meta', update._meta),
      }
    case 'config_option_update':
      return {
        sessionUpdate: 'config_option_update',
        configOptions: toV2ConfigOptions(update.configOptions),
        ...present('_meta', update._meta),
      }
    case 'session_info_update':
      // v1 also defines a null title or timestamp as a clear.
      return {
        sessionUpdate: 'session_info_update',
        ...(update.title === undefined ? {} : { title: update.title }),
        ...(update.updatedAt === undefined ? {} : { updatedAt: update.updatedAt }),
        ...present('_meta', update._meta),
      }
    case 'usage_update':
      return {
        sessionUpdate: 'usage_update',
        used: update.used,
        size: update.size,
        ...present('cost', update.cost),
        ...present('_meta', update._meta),
      }
    case 'notice':
      return {
        sessionUpdate: 'notice',
        severity: update.severity,
        title: update.title,
        ...present('description', update.description),
        ...present('_meta', update._meta),
      }
    case 'subagent_update':
      return { sessionUpdate: 'subagent_update', ...toV2SubagentUpdate(update) }
    case 'session_message':
      // v1 also defines each null as a clear.
      return {
        sessionUpdate: 'session_message',
        messageId: update.messageId,
        ...(update.senderSessionId === undefined ? {} : { senderSessionId: update.senderSessionId }),
        ...(update.recipientSessionId === undefined ? {} : { recipientSessionId: update.recipientSessionId }),
        ...(update.senderMessageId === undefined ? {} : { senderMessageId: update.senderMessageId }),
        ...(update.recipientMessageId === undefined ? {} : { recipientMessageId: update.recipientMessageId }),
        ...(update.content === undefined ? {} : { content: update.content }),
        ...present('_meta', update._meta),
      }
    case 'plan':
      // v2 names each plan; a session keeps one, which each plan replaces whole.
      return {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: V2_PLAN_ID,
          entries: update.entries.map((entry) => ({ content: entry.content, priority: entry.priority, status: entry.status, ...present('_meta', entry._meta) })),
          ...present('_meta', update._meta),
        },
      }
    case 'user_message_chunk':
    case 'cursor_update':
    case 'plan_update':
    case 'plan_removed':
    case 'current_mode_update':
    case 'compaction_update':
    case 'compaction_summary_chunk':
    case 'prompt_suggestions_update':
    case 'session_rewound':
    case 'session_message_chunk':
      throw mappingError(`no translation for session update "${update.sessionUpdate}"`)
  }
  const unhandled: never = update
  return unhandled
}

type V1SubagentUpdate =Extract<SessionUpdate, { sessionUpdate: 'subagent_update' }>

/** A subagent patch; v1 also defines each null as a clear. Only a state the
 * runtime reports has a translation. */
export function toV2SubagentUpdate(update: V1SubagentUpdate): acpV2.SubagentUpdate {
  const { capabilities, state } = update
  return {
    sessionId: update.sessionId,
    ...(update.title === undefined ? {} : { title: update.title }),
    ...(update.description === undefined ? {} : { description: update.description }),
    ...(capabilities === undefined
      ? {}
      : {
          capabilities:
            capabilities === null
              ? null
              : {
                  ...(capabilities.cancel === undefined
                    ? {}
                    : { cancel: capabilities.cancel === null ? null : { ...present('_meta', capabilities.cancel._meta) } }),
                  ...present('_meta', capabilities._meta),
                },
        }),
    ...(state === undefined ? {} : { state: state === null ? null : toV2State(state) }),
    ...(update.cwd === undefined ? {} : { cwd: update.cwd }),
    ...(update.additionalDirectories === undefined ? {} : { additionalDirectories: update.additionalDirectories }),
    ...(update._meta === undefined ? {} : { _meta: update._meta }),
  }
}

/** v1's state union ends in an open `string` variant, so it is narrowed by guard. */
function toV2State(state: NonNullable<V1SubagentUpdate['state']>): acpV2.StateUpdate {
  if (state.state === 'running') return { state: 'running' }
  if (state.state === 'requires_action') return { state: 'requires_action' }
  if (!isV1Idle(state)) throw mappingError(`no translation for subagent state "${state.state}"`)
  const common = { state: 'idle' as const, ...present('usage', state.usage) }
  const stopReason = state.stopReason
  // A string, not a union: v1 leaves the stop reason open.
  switch (stopReason) {
    case null:
    case undefined:
      return common
    case 'end_turn':
      return { ...common, stopReason }
    case 'max_tokens':
      return { ...common, stopReason }
    case 'max_turn_requests':
      return { ...common, stopReason }
    case 'refusal':
      return { ...common, stopReason }
    case 'cancelled':
      return { ...common, stopReason }
    case 'error':
      return { ...common, stopReason, ...present('error', (state as { error?: acpV2.Error | null }).error) }
    default:
      throw mappingError(`no translation for subagent stop reason "${stopReason}"`)
  }
}

function isV1Idle(state: NonNullable<V1SubagentUpdate['state']>): state is V1IdleState {
  return state.state === 'idle'
}

type V1IdleState = Extract<NonNullable<V1SubagentUpdate['state']>, { stopReason?: unknown }> & { state: 'idle' }

/** One replayed v1 update and the session it goes out on. */
export interface V1ReplayFrame {
  readonly sessionId: string
  readonly update: SessionUpdate
}

export interface V2ReplayFrame {
  readonly sessionId: string
  readonly update: acpV2.SessionUpdate
}

/** A replay's v1 updates as v2 upserts: an upsert replaces content, so one id's
 * chunks all go into one, sent where the message starts. An id-less user message
 * gets a minted id, its chunks grouped by adjacency. Cursors are left out. */
export function toV2Replay(updates: readonly SessionUpdate[], mintMessageId: () => string): acpV2.SessionUpdate[] {
  return toV2ReplayFrames(updates.map((update) => ({ sessionId: '', update })), mintMessageId).map((frame) => frame.update)
}

/** `toV2Replay` over frames that may name several sessions, each with its own upserts. */
export function toV2ReplayFrames(frames: readonly V1ReplayFrame[], mintMessageId: () => string): V2ReplayFrame[] {
  const replayed: V2ReplayFrame[] = []
  const contentByMessage = new Map<string, acpV2.ContentBlock[]>()
  const unstoredUserContent = new Map<string, acpV2.ContentBlock[]>()
  const upsert = (sessionId: string, kind: MessageKind, messageId: string): acpV2.ContentBlock[] => {
    const key = JSON.stringify([sessionId, kind, messageId])
    let content = contentByMessage.get(key)
    if (content === undefined) {
      content = []
      contentByMessage.set(key, content)
      replayed.push({ sessionId, update: messageUpsert(kind, messageId, content) })
    }
    return content
  }
  const translate = (sessionId: string, update: SessionUpdate): void => {
    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        const messageId = update.messageId
        if (hasMessageId(messageId)) {
          upsert(sessionId, 'user_message', messageId).push(update.content)
          return
        }
        let content = unstoredUserContent.get(sessionId)
        if (content === undefined) {
          content = upsert(sessionId, 'user_message', mintMessageId())
          unstoredUserContent.set(sessionId, content)
        }
        content.push(update.content)
        return
      }
      case 'agent_message_chunk':
        upsert(sessionId, 'agent_message', toV2Chunk(update).messageId).push(update.content)
        return
      case 'agent_thought_chunk':
        upsert(sessionId, 'agent_thought', toV2Chunk(update).messageId).push(update.content)
        return
      case 'tool_call':
      case 'tool_call_update':
        for (const translated of toV2ToolCallUpdates(update)) replayed.push({ sessionId, update: translated })
        return
      case 'subagent_update':
      case 'session_message':
      case 'plan':
        replayed.push({ sessionId, update: toV2Update(update) })
        return
      case 'cursor_update':
        return
      case 'plan_update':
      case 'plan_removed':
      case 'available_commands_update':
      case 'current_mode_update':
      case 'config_option_update':
      case 'session_info_update':
      case 'usage_update':
      case 'notice':
      case 'compaction_update':
      case 'compaction_summary_chunk':
      case 'prompt_suggestions_update':
      case 'session_rewound':
      case 'session_message_chunk':
        throw mappingError(`no replay translation for session update "${update.sessionUpdate}"`)
    }
    const unhandled: never = update
    void unhandled
  }
  for (const { sessionId, update } of frames) {
    if (update.sessionUpdate !== 'user_message_chunk' || hasMessageId(update.messageId)) unstoredUserContent.delete(sessionId)
    translate(sessionId, update)
  }
  return replayed
}

export function toV2ConfigOptions(options: readonly SessionConfigOption[]): acpV2.SessionConfigOption[] {
  return options.map(toV2ConfigOption)
}

export function toV2Commands(commands: readonly AvailableCommand[]): acpV2.AvailableCommand[] {
  return commands.map(
    (command): acpV2.AvailableCommand => ({
      type: 'command',
      name: command.name,
      description: command.description,
      ...present('input', command.input === null || command.input === undefined ? undefined : toV2CommandInput(command.input)),
      ...present('_meta', command._meta),
    }),
  )
}

/** v2 moves the tool call under a `subject` and asks for prompt copy of its own. */
export function toV2PermissionRequest(params: RequestPermissionRequest): acpV2.RequestPermissionRequest {
  const title = params.toolCall.title
  return {
    sessionId: params.sessionId,
    title: title === null || title === undefined || title === '' ? PERMISSION_TITLE_FALLBACK : title,
    subject: { type: 'tool_call', toolCall: toV2ToolCall(params.toolCall) },
    options: params.options.map(toV2PermissionOption),
    ...present('_meta', params._meta),
  }
}

/** Fails closed: anything but a well-formed selection is a denial. */
export function toV1PermissionResponse(response: acpV2.RequestPermissionResponse): RequestPermissionResponse {
  const outcome = response.outcome
  return acpV2.RequestPermissionOutcome.isSelected(outcome)
    ? { outcome: { outcome: 'selected', optionId: outcome.optionId } }
    : { outcome: { outcome: 'cancelled' } }
}

export function toV2SessionList(response: ListSessionsResponse): acpV2.ListSessionsResponse {
  return {
    sessions: response.sessions.map(
      (session): acpV2.SessionInfo => ({
        sessionId: session.sessionId,
        cwd: session.cwd,
        ...present('title', session.title),
        ...present('updatedAt', session.updatedAt),
      }),
    ),
    ...present('nextCursor', response.nextCursor),
  }
}

// ── v2 requests into the shared layers ────────────────────────────────────────

/** A v2 prompt in the v1 block shape the prompt flattener validates. A `skill` or
 * custom block has no v1 form, so it is refused before anything is inserted. */
export function toV1ContentBlocks(blocks: readonly acpV2.ContentBlock[]): ContentBlock[] {
  return blocks.map((block): ContentBlock => {
    if (acpV2.ContentBlock.isText(block)) return { type: 'text', text: block.text }
    if (acpV2.ContentBlock.isImage(block)) return { type: 'image', data: block.data, mimeType: block.mimeType }
    if (acpV2.ContentBlock.isAudio(block)) return { type: 'audio', data: block.data, mimeType: block.mimeType }
    if (acpV2.ContentBlock.isResourceLink(block)) return { type: 'resource_link', name: block.name, uri: block.uri }
    if (acpV2.ContentBlock.isResource(block)) {
      const resource = block.resource
      return {
        type: 'resource',
        resource: 'text' in resource ? { uri: resource.uri, text: resource.text } : { uri: resource.uri, blob: resource.blob },
      }
    }
    throw invalidParams(`unsupported content block type "${block.type}"`)
  })
}

/** v2 tags stdio and leaves its lists optional, while v1 reads stdio untagged with
 * every list present. Only the transports the agent advertises reach here. */
export function toV1McpServers(servers: readonly acpV2.McpServer[] | undefined): McpServer[] {
  return (servers ?? []).map((server): McpServer => {
    if (acpV2.McpServer.isStdio(server)) {
      return {
        name: server.name,
        command: server.command,
        args: server.args ?? [],
        env: (server.env ?? []).map((variable) => ({ name: variable.name, value: variable.value })),
      }
    }
    if (acpV2.McpServer.isHttp(server)) {
      return {
        type: 'http',
        name: server.name,
        url: server.url,
        headers: (server.headers ?? []).map((header) => ({ name: header.name, value: header.value })),
      }
    }
    throw invalidParams(`MCP server transport "${server.type}" is not supported`)
  })
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function mappingError(detail: string): Error {
  return new Error(`v2 mapping: ${detail}`)
}

function invalidParams(detail: string): acpV2.RequestError {
  return new acpV2.RequestError(JSONRPC_INVALID_PARAMS, `v2 mapping: ${detail}`)
}

/** The sink assigns message ids, so a chunk without one is a bug upstream. */
function toV2Chunk(chunk: Extract<SessionUpdate, { sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk' }>): acpV2.ContentChunk {
  const messageId = chunk.messageId
  if (!hasMessageId(messageId)) throw mappingError(`${chunk.sessionUpdate} has no messageId`)
  return { messageId, content: chunk.content, ...present('_meta', chunk._meta) }
}

type MessageKind = 'user_message' | 'agent_message' | 'agent_thought'

function messageUpsert(kind: MessageKind, messageId: string, content: acpV2.ContentBlock[]): acpV2.SessionUpdate {
  switch (kind) {
    case 'user_message':
      return { sessionUpdate: 'user_message', messageId, content }
    case 'agent_message':
      return { sessionUpdate: 'agent_message', messageId, content }
    case 'agent_thought':
      return { sessionUpdate: 'agent_thought', messageId, content }
  }
}

function hasMessageId(messageId: string | null | undefined): messageId is string {
  return typeof messageId === 'string' && messageId !== ''
}

/** `{ [key]: value }`, or nothing for a value v1 left unset. */
function present<K extends string, V>(key: K, value: V | null | undefined): { [P in K]?: V } {
  return value === null || value === undefined ? {} : ({ [key]: value } as { [P in K]: V })
}

/** v1 carries a shell call's terminal in Zed `_meta`; v2 gives it updates of its
 * own: announced ahead of the tool call that shows it, its output and exit after,
 * so a state snapshot the exit triggers follows the whole v1 update. */
function toV2ToolCallUpdates(toolCall: ToolCall | ToolCallUpdate): acpV2.SessionUpdate[] {
  const meta = toolCall._meta ?? {}
  // The turn layer gives a shell call's terminal the tool call's id.
  const terminalId = toolCall.toolCallId
  const updates: acpV2.SessionUpdate[] = []
  const info = zedTerminalMeta(meta, 'terminal_info')
  if (info !== undefined) {
    const command = recordOf(toolCall.rawInput)?.['command']
    updates.push({
      sessionUpdate: 'terminal_update',
      terminalId,
      ...(typeof command === 'string' ? { command } : {}),
      cwd: zedString(info, 'cwd'),
    })
  }
  const delta = zedTerminalMeta(meta, 'terminal_output_delta')
  if (delta !== undefined) updates.push({ sessionUpdate: 'terminal_output_chunk', terminalId, data: toBase64(zedString(delta, 'data')) })
  const translated = toV2ToolCall(toolCall)
  if (Object.keys(translated).some((key) => key !== 'toolCallId')) updates.push({ sessionUpdate: 'tool_call_update', ...translated })
  const patch = terminalPatch(meta)
  if (patch !== undefined) updates.push({ sessionUpdate: 'terminal_update', terminalId, ...patch })
  return updates
}

/** A backgrounded process's terminal is cancellable until its exit, which clears that. */
function terminalPatch(meta: Record<string, unknown>): Omit<acpV2.TerminalUpdate, 'terminalId'> | undefined {
  const output = zedTerminalMeta(meta, 'terminal_output')
  const exit = zedTerminalMeta(meta, 'terminal_exit')
  const backgrounded = recordOf(meta[META_KEY_ACP_STACK_NAMESPACE])?.[META_KEY_BACKGROUNDED] === true
  if (output === undefined && exit === undefined && !backgrounded) return undefined
  return {
    ...(output === undefined ? {} : { output: { data: toBase64(zedString(output, 'data')) } }),
    ...(backgrounded ? { capabilities: { cancel: {} } } : {}),
    ...(exit === undefined ? {} : { exitStatus: toV2ExitStatus(exit), capabilities: null }),
  }
}

function toV2ExitStatus(exit: Record<string, unknown>): acpV2.TerminalExitStatus {
  const exitCode = exit['exit_code']
  const signal = exit['signal']
  if (!(exitCode === null || typeof exitCode === 'number') || !(signal === null || typeof signal === 'string')) {
    throw mappingError(`malformed terminal_exit ${JSON.stringify(exit)}`)
  }
  return { ...present('exitCode', exitCode), ...present('signal', signal) }
}

/** The Zed terminal `_meta` entry under `key`; the turn layer builds these, so a malformed one is a bug. */
function zedTerminalMeta(meta: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = meta[key]
  if (value === undefined) return undefined
  const entry = recordOf(value)
  if (entry === undefined) throw mappingError(`malformed ${key} ${JSON.stringify(value)}`)
  return entry
}

function zedString(entry: Record<string, unknown>, field: string): string {
  const value = entry[field]
  if (typeof value !== 'string') throw mappingError(`Zed terminal _meta has no string ${field}`)
  return value
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** v2 terminal output is bytes; the log tailer cuts text on UTF-8 boundaries, so each chunk encodes on its own. */
function toBase64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

function toV2ToolCall(toolCall: ToolCall | ToolCallUpdate): acpV2.ToolCallUpdate {
  return {
    toolCallId: toolCall.toolCallId,
    ...present('title', toolCall.title),
    ...present('name', toolCall.name),
    ...present('kind', toolCall.kind),
    ...present('status', toolCall.status),
    ...present('locations', toolCall.locations?.map(toV2Location)),
    ...present('rawInput', toolCall.rawInput),
    ...present('rawOutput', toolCall.rawOutput),
    ...present('content', toolCall.content === null || toolCall.content === undefined ? undefined : toV2ToolContent(toolCall.content, toolCall.rawOutput)),
    ...present('_meta', toolCall._meta === null || toolCall._meta === undefined ? undefined : withoutZedTerminalMeta(toolCall._meta)),
  }
}

/** An edit's v1 diff items, one per edit entry of its one file, become one v2 diff
 * in place of the first. A v1 `[]` still replaces with nothing, while a list the
 * filter empties is omitted, since a v2 `[]` would clear what the client holds. */
function toV2ToolContent(items: readonly ToolCallContent[], rawOutput: unknown): acpV2.ToolCallContent[] | undefined {
  const firstDiff = items.find((item) => item.type === 'diff')
  const kept = items.flatMap((item): acpV2.ToolCallContent[] => {
    switch (item.type) {
      case 'content':
        return [{ type: 'content', content: item.content, ...present('_meta', item._meta) }]
      case 'session':
        return [{ type: 'session', sessionId: item.sessionId, ...present('_meta', item._meta) }]
      case 'terminal':
        return [{ type: 'terminal', terminalId: item.terminalId, ...present('_meta', item._meta) }]
      case 'diff':
        return item === firstDiff ? toV2Diff(item.path, rawOutput) : []
    }
  })
  return items.length > 0 && kept.length === 0 ? undefined : kept
}

/** The file an edit modified, with Pi's hunks under a Git header naming its absolute
 * path. A result without Pi's patch, such as another extension's `edit`, sends none. */
function toV2Diff(path: string, rawOutput: unknown): acpV2.ToolCallContent[] {
  const piPatch = recordOf(recordOf(rawOutput)?.['details'])?.['patch']
  if (typeof piPatch !== 'string') return []
  const hunks = PI_PATCH_FIRST_HUNK.exec(piPatch)
  if (hunks === null) return []
  const quoted = gitQuotedPath(path)
  return [
    {
      type: 'diff',
      changes: [{ operation: 'modify', path, fileType: 'text' }],
      patch: { format: 'git_patch', text: `diff --git ${quoted} ${quoted}\n--- ${quoted}\n+++ ${quoted}\n${piPatch.slice(hunks.index)}` },
    },
  ]
}

/** A path as Git writes it in a patch, each quoted byte of its UTF-8 escaped. */
function gitQuotedPath(path: string): string {
  const bytes = Buffer.from(path, 'utf8')
  if (!bytes.some(gitQuotes)) return path
  const escaped = Array.from(bytes, (byte) => {
    const named = GIT_QUOTE_NAMED_ESCAPES.get(byte)
    if (named !== undefined) return `\\${named}`
    return gitQuotes(byte) ? `\\${byte.toString(8).padStart(GIT_QUOTE_OCTAL_WIDTH, '0')}` : String.fromCharCode(byte)
  })
  return `"${escaped.join('')}"`
}

function gitQuotes(byte: number): boolean {
  return byte < GIT_QUOTE_PRINTABLE_FIRST || byte > GIT_QUOTE_PRINTABLE_LAST || GIT_QUOTE_NAMED_ESCAPES.has(byte)
}

function withoutZedTerminalMeta(meta: Record<string, unknown>): Record<string, unknown> | undefined {
  const kept = Object.fromEntries(Object.entries(meta).filter(([key]) => !ZED_TERMINAL_META_KEYS.includes(key)))
  return Object.keys(kept).length === 0 ? undefined : kept
}

function toV2Location(location: ToolCallLocation): acpV2.ToolCallLocation {
  const line = location.line
  return {
    path: location.path,
    ...(line === null || line === undefined || line < V2_FIRST_LINE ? {} : { line }),
    ...present('_meta', location._meta),
  }
}

function toV2CommandInput(input: AvailableCommandInput): acpV2.AvailableCommandInput {
  return { type: 'text', hint: input.hint, ...present('_meta', input._meta) }
}

function toV2ConfigOption(option: SessionConfigOption): acpV2.SessionConfigOption {
  const common = {
    configId: option.id,
    name: option.name,
    ...present('description', option.description),
    ...present('category', option.category),
    ...present('_meta', option._meta),
  }
  switch (option.type) {
    case 'select':
      return { ...common, type: 'select', currentValue: option.currentValue, options: toV2SelectOptions(option.options) }
    case 'boolean':
      return { ...common, type: 'boolean', currentValue: option.currentValue }
  }
}

function toV2SelectOptions(options: SessionConfigSelectOptions): acpV2.SessionConfigSelectOptions {
  if (!isGroupList(options)) return options.map(toV2SelectOption)
  return options.map((group) => ({
    groupId: group.group,
    name: group.name,
    options: group.options.map(toV2SelectOption),
    ...present('_meta', group._meta),
  }))
}

function isGroupList(options: SessionConfigSelectOptions): options is SessionConfigSelectGroup[] {
  return options.some((entry) => 'group' in entry)
}

function toV2SelectOption(option: SessionConfigSelectOption): acpV2.SessionConfigSelectOption {
  return {
    value: option.value,
    name: option.name,
    ...present('description', option.description),
    ...present('_meta', option._meta),
  }
}

function toV2PermissionOption(option: PermissionOption): acpV2.PermissionOption {
  return { optionId: option.optionId, name: option.name, kind: option.kind, ...present('_meta', option._meta) }
}
