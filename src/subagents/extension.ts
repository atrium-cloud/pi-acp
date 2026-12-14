import {
  SUBAGENT_EXTENSION_FILENAME,
  SUBAGENT_OPERATION_EVENTS,
  SUBAGENT_OPERATION_LIST,
  SUBAGENT_OPERATION_MESSAGE,
  SUBAGENT_OPERATION_START,
  SUBAGENT_OPERATION_WAIT,
  SUBAGENT_RESULT_MESSAGE_TYPE,
  SUBAGENT_SENTINEL_PREFIX,
  SUBAGENT_TOOL_LIST,
  SUBAGENT_TOOL_MESSAGE,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
  SUBAGENT_USAGE_KIND,
  SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS,
} from '../constants.js'
import { materializeExtension } from '../pi/extensionFile.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const START_TOOL_LABEL = 'Start subagent'
const START_TOOL_DESCRIPTION =
  "Start a subagent on a task. It runs in the background with its own context and the same tools, and returns its id at once; the subagent's result arrives later as a message."
const START_TOOL_SNIPPET = 'Delegate independent work to a subagent that runs in the background'
const START_TOOL_GUIDELINES: readonly string[] = [
  `Delegate independent work to a subagent with ${SUBAGENT_TOOL_START} and keep working; its result arrives as a message when it finishes.`,
  'Give the subagent the whole task and the context it needs: it starts with its own empty context.',
  'Leave model and thinking_level unset unless the user named them.',
  `Delegate through ${SUBAGENT_TOOL_START}, never by running pi from the shell.`,
]
const START_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    task: { type: 'string', minLength: 1, description: 'The task, with the context the subagent needs' },
    title: { type: 'string', minLength: 1, description: 'A few words naming the subagent' },
    model: { type: 'string', description: "The subagent's model as provider/id; unset takes this session's model" },
    thinking_level: { type: 'string', description: "The subagent's thinking level; unset takes this session's level" },
  },
  required: ['task', 'title'],
}
const MESSAGE_TOOL_LABEL = 'Message subagent'
const MESSAGE_TOOL_DESCRIPTION =
  'Send a message to a subagent by id. The subagent keeps its context: an idle one takes the message as its next prompt and its reply arrives as a message, and a running one receives it during its current turn.'
const MESSAGE_TOOL_SNIPPET = 'Continue a subagent with a follow-up message'
const MESSAGE_TOOL_GUIDELINES: readonly string[] = [
  `Continue a subagent with ${SUBAGENT_TOOL_MESSAGE}: it keeps the context of its earlier work.`,
]
const MESSAGE_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    subagent_id: { type: 'string', minLength: 1, description: `The id ${SUBAGENT_TOOL_START} returned` },
    message: { type: 'string', minLength: 1, description: 'The message for the subagent' },
  },
  required: ['subagent_id', 'message'],
}
const LIST_TOOL_LABEL = 'List subagents'
const LIST_TOOL_DESCRIPTION = "List this session's subagents with their ids, titles and states."
const LIST_TOOL_SNIPPET = "List this session's subagents"
const LIST_TOOL_GUIDELINES: readonly string[] = [`${SUBAGENT_TOOL_LIST} shows each subagent's id and whether it is running or idle.`]
// No schema forbids extra fields: a model carries a stray one over from another
// tool (seen live: `interval: null` on this one), and Pi would fail the call.
const LIST_TOOL_PARAMETERS = { type: 'object', properties: {} }
const WAIT_TOOL_LABEL = 'Wait for subagent'
const WAIT_TOOL_DESCRIPTION = `Wait until the next subagent of this session finishes and return its result. With interval, return a progress snapshot of the running subagents when none finishes within that many seconds (at least ${SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS}).`
const WAIT_TOOL_SNIPPET = 'Wait for a subagent result this turn needs'
const WAIT_TOOL_GUIDELINES: readonly string[] = [
  `Call ${SUBAGENT_TOOL_WAIT} only when this turn needs a subagent's result to continue; otherwise end the turn, since each result arrives as a message anyway.`,
]
const WAIT_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    interval: {
      type: 'number',
      description: `Seconds before a progress snapshot, at least ${SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS}; unset waits until a subagent finishes`,
    },
  },
}
const NO_DIALOG_TEXT = "The subagent tools need the dialogs Pi's RPC mode offers, which this session lacks."
const UNANSWERED_TEXT = 'The adapter did not answer this call.'

// ── Sentinel ──────────────────────────────────────────────────────────────────

/** What `start_subagent` passes through, as Pi validated it against the schema. */
export interface StartParams {
  readonly task: string
  readonly title: string
  readonly model: string | undefined
  readonly thinkingLevel: string | undefined
}

export interface MessageParams {
  readonly subagentId: string
  readonly message: string
}

export interface WaitParams {
  /** Seconds before a progress snapshot; undefined waits until a finish. */
  readonly interval: number | undefined
}

export type SubagentSentinel =
  | { readonly operation: typeof SUBAGENT_OPERATION_EVENTS }
  | { readonly operation: typeof SUBAGENT_OPERATION_START; readonly toolCallId: string; readonly params: StartParams }
  | { readonly operation: typeof SUBAGENT_OPERATION_MESSAGE; readonly toolCallId: string; readonly params: MessageParams }
  | { readonly operation: typeof SUBAGENT_OPERATION_LIST; readonly toolCallId: string }
  | { readonly operation: typeof SUBAGENT_OPERATION_WAIT; readonly toolCallId: string; readonly params: WaitParams }

/** The adapter's answer to a start: the subagent it started, or why it refused. */
export type StartAnswer = { readonly subagentId: string; readonly title: string } | { readonly error: string }

export function encodeSubagentTitle(sentinel: SubagentSentinel): string {
  return `${SUBAGENT_SENTINEL_PREFIX}${JSON.stringify(wirePayload(sentinel))}`
}

/** The payload as the extension sends it: each tool's params as Pi gave them. */
function wirePayload(sentinel: SubagentSentinel): Record<string, unknown> {
  switch (sentinel.operation) {
    case SUBAGENT_OPERATION_EVENTS:
    case SUBAGENT_OPERATION_LIST:
      return { ...sentinel }
    case SUBAGENT_OPERATION_START: {
      const { model, thinkingLevel, ...required } = sentinel.params
      const params = { ...required, ...(model === undefined ? {} : { model }), ...(thinkingLevel === undefined ? {} : { thinking_level: thinkingLevel }) }
      return { operation: sentinel.operation, toolCallId: sentinel.toolCallId, params }
    }
    case SUBAGENT_OPERATION_MESSAGE:
      return { operation: sentinel.operation, toolCallId: sentinel.toolCallId, params: { subagent_id: sentinel.params.subagentId, message: sentinel.params.message } }
    case SUBAGENT_OPERATION_WAIT: {
      const { interval } = sentinel.params
      return { operation: sentinel.operation, toolCallId: sentinel.toolCallId, params: interval === undefined ? {} : { interval } }
    }
  }
}

/** Null for anything but a well-formed sentinel; any extension in the same Pi can
 * open one, so the caller still checks that the tool call is live. A null optional
 * parameter counts as unset, as Pi's own argument coercion reads it. */
export function decodeSubagentTitle(title: string): SubagentSentinel | null {
  if (!title.startsWith(SUBAGENT_SENTINEL_PREFIX)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(title.slice(SUBAGENT_SENTINEL_PREFIX.length))
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const operation = parsed['operation']
  if (operation === SUBAGENT_OPERATION_EVENTS) return { operation }
  const toolCallId = parsed['toolCallId']
  if (typeof toolCallId !== 'string') return null
  if (operation === SUBAGENT_OPERATION_LIST) return { operation, toolCallId }
  const params = parsed['params']
  if (!isRecord(params)) return null
  if (operation === SUBAGENT_OPERATION_START) {
    const { task, title: subagentTitle, model, thinking_level: thinkingLevel } = params
    if (typeof task !== 'string' || typeof subagentTitle !== 'string') return null
    if (!isOptionalString(model) || !isOptionalString(thinkingLevel)) return null
    return {
      operation,
      toolCallId,
      params: { task, title: subagentTitle, model: model ?? undefined, thinkingLevel: thinkingLevel ?? undefined },
    }
  }
  if (operation === SUBAGENT_OPERATION_MESSAGE) {
    const { subagent_id: subagentId, message } = params
    if (typeof subagentId !== 'string' || typeof message !== 'string') return null
    return { operation, toolCallId, params: { subagentId, message } }
  }
  if (operation === SUBAGENT_OPERATION_WAIT) {
    const interval = params['interval']
    if (interval !== undefined && interval !== null && !(typeof interval === 'number' && Number.isFinite(interval))) return null
    return { operation, toolCallId, params: { interval: interval ?? undefined } }
  }
  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string'
}

// ── Extension source ──────────────────────────────────────────────────────────

const START_TOOL = {
  name: SUBAGENT_TOOL_START,
  label: START_TOOL_LABEL,
  description: START_TOOL_DESCRIPTION,
  promptSnippet: START_TOOL_SNIPPET,
  promptGuidelines: START_TOOL_GUIDELINES,
  parameters: START_TOOL_PARAMETERS,
}
const MESSAGE_TOOL = {
  name: SUBAGENT_TOOL_MESSAGE,
  label: MESSAGE_TOOL_LABEL,
  description: MESSAGE_TOOL_DESCRIPTION,
  promptSnippet: MESSAGE_TOOL_SNIPPET,
  promptGuidelines: MESSAGE_TOOL_GUIDELINES,
  parameters: MESSAGE_TOOL_PARAMETERS,
}
const LIST_TOOL = {
  name: SUBAGENT_TOOL_LIST,
  label: LIST_TOOL_LABEL,
  description: LIST_TOOL_DESCRIPTION,
  promptSnippet: LIST_TOOL_SNIPPET,
  promptGuidelines: LIST_TOOL_GUIDELINES,
  parameters: LIST_TOOL_PARAMETERS,
}
const WAIT_TOOL = {
  name: SUBAGENT_TOOL_WAIT,
  label: WAIT_TOOL_LABEL,
  description: WAIT_TOOL_DESCRIPTION,
  promptSnippet: WAIT_TOOL_SNIPPET,
  promptGuidelines: WAIT_TOOL_GUIDELINES,
  parameters: WAIT_TOOL_PARAMETERS,
}

// Plain untyped JS like the gate. A finish comes as a `wait_subagent` result or
// an `events` answer, and `takeFinish` serves both. A failed channel delivery is
// notified and the loop goes on: a throw there would be an unhandled rejection in Pi.
export const SUBAGENT_EXTENSION_SOURCE = [
  `const PREFIX = ${JSON.stringify(SUBAGENT_SENTINEL_PREFIX)}`,
  `const START = ${JSON.stringify(SUBAGENT_OPERATION_START)}`,
  `const MESSAGE = ${JSON.stringify(SUBAGENT_OPERATION_MESSAGE)}`,
  `const LIST = ${JSON.stringify(SUBAGENT_OPERATION_LIST)}`,
  `const WAIT = ${JSON.stringify(SUBAGENT_OPERATION_WAIT)}`,
  `const EVENTS = ${JSON.stringify(SUBAGENT_OPERATION_EVENTS)}`,
  `const RESULT_MESSAGE_TYPE = ${JSON.stringify(SUBAGENT_RESULT_MESSAGE_TYPE)}`,
  `const USAGE_KIND = ${JSON.stringify(SUBAGENT_USAGE_KIND)}`,
  `const START_TOOL = ${JSON.stringify(START_TOOL)}`,
  `const MESSAGE_TOOL = ${JSON.stringify(MESSAGE_TOOL)}`,
  `const LIST_TOOL = ${JSON.stringify(LIST_TOOL)}`,
  `const WAIT_TOOL = ${JSON.stringify(WAIT_TOOL)}`,
  `const NO_DIALOG = ${JSON.stringify(NO_DIALOG_TEXT)}`,
  `const UNANSWERED = ${JSON.stringify(UNANSWERED_TEXT)}`,
  'const sentinel = (fields) => PREFIX + JSON.stringify(fields)',
  'const replied = (text, details) => ({ content: [{ type: "text", text }], details })',
  'const failure = (text) => ({ content: [{ type: "text", text }], details: {}, isError: true })',
  'const describe = (error) => (error instanceof Error ? error.message : String(error))',
  'const resultText = (event) =>',
  '  `Subagent "${event.title}" (id ${event.subagentId}) ended with ${event.outcome}${event.error === undefined ? "" : `: ${event.error}`}.` +',
  '  (event.text === "" ? "" : `\\n\\n${event.text}`)',
  'const ask = async (ctx, signal, fields) => {',
  '  if (!ctx.hasUI) return { failed: failure(NO_DIALOG) }',
  '  const answer = await ctx.ui.input(sentinel(fields), undefined, { signal })',
  '  if (answer === undefined) return { failed: failure(UNANSWERED) }',
  '  const reply = JSON.parse(answer)',
  '  return typeof reply.error === "string" ? { failed: failure(reply.error) } : { reply }',
  '}',
  'export default function (pi) {',
  '  const takeFinish = (event) => {',
  '    if (event.usage !== null) {',
  '      pi.appendUsage({ kind: USAGE_KIND, provider: event.provider, model: event.model, usage: event.usage, note: event.subagentId })',
  '    }',
  '    return resultText(event)',
  '  }',
  '  pi.registerTool({',
  '    ...START_TOOL,',
  '    async execute(toolCallId, params, signal, _onUpdate, ctx) {',
  '      const { failed, reply } = await ask(ctx, signal, { operation: START, toolCallId, params })',
  '      if (failed) return failed',
  '      return replied(`Started subagent "${reply.title}" (id ${reply.subagentId}). Its result arrives as a message when it finishes.`, reply)',
  '    },',
  '  })',
  '  pi.registerTool({',
  '    ...MESSAGE_TOOL,',
  '    async execute(toolCallId, params, signal, _onUpdate, ctx) {',
  '      const { failed, reply } = await ask(ctx, signal, { operation: MESSAGE, toolCallId, params })',
  '      return failed ?? replied(reply.text, reply.details)',
  '    },',
  '  })',
  '  pi.registerTool({',
  '    ...LIST_TOOL,',
  '    async execute(toolCallId, _params, signal, _onUpdate, ctx) {',
  '      const { failed, reply } = await ask(ctx, signal, { operation: LIST, toolCallId })',
  '      return failed ?? replied(reply.text, reply.details)',
  '    },',
  '  })',
  '  pi.registerTool({',
  '    ...WAIT_TOOL,',
  '    async execute(toolCallId, params, signal, _onUpdate, ctx) {',
  '      const { failed, reply } = await ask(ctx, signal, { operation: WAIT, toolCallId, params })',
  '      if (failed) return failed',
  '      return reply.finish === undefined ? replied(reply.text, reply.details) : replied(takeFinish(reply.finish), reply.finish)',
  '    },',
  '  })',
  '  const serveEvents = async (ctx) => {',
  '    for (;;) {',
  '      const answer = await ctx.ui.input(sentinel({ operation: EVENTS }))',
  '      if (answer === undefined) return',
  '      try {',
  '        const event = JSON.parse(answer)',
  '        pi.sendMessage(',
  '          { customType: RESULT_MESSAGE_TYPE, content: takeFinish(event), display: true, details: event },',
  '          { triggerTurn: true, deliverAs: "followUp" },',
  '        )',
  '      } catch (error) {',
  '        ctx.ui.notify(`subagent events: delivering a finished subagent failed: ${describe(error)}`, "error")',
  '      }',
  '    }',
  '  }',
  '  pi.on("session_start", (_event, ctx) => {',
  '    if (!ctx.hasUI) return',
  '    serveEvents(ctx).catch((error) => ctx.ui.notify(`subagent events: the channel stopped: ${describe(error)}`, "error"))',
  '  })',
  '}',
  '',
].join('\n')

/** Written once at startup; a main session loads it with `-e` while subagents are on. */
export function materializeSubagentExtension(): string {
  return materializeExtension(SUBAGENT_EXTENSION_FILENAME, SUBAGENT_EXTENSION_SOURCE)
}
