import {
  SUBAGENT_EXTENSION_FILENAME,
  SUBAGENT_OPERATION_EVENTS,
  SUBAGENT_OPERATION_START,
  SUBAGENT_RESULT_MESSAGE_TYPE,
  SUBAGENT_SENTINEL_PREFIX,
  SUBAGENT_TOOL_START,
  SUBAGENT_USAGE_KIND,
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
  additionalProperties: false,
}
const NO_DIALOG_TEXT = `${SUBAGENT_TOOL_START} needs the dialogs Pi's RPC mode offers, which this session lacks.`
const NOT_STARTED_TEXT = 'The adapter did not start the subagent.'

// ── Sentinel ──────────────────────────────────────────────────────────────────

/** What `start_subagent` passes through, as Pi validated it against the schema. */
export interface StartParams {
  readonly task: string
  readonly title: string
  readonly model: string | undefined
  readonly thinkingLevel: string | undefined
}

export type SubagentSentinel =
  | { readonly operation: typeof SUBAGENT_OPERATION_EVENTS }
  | { readonly operation: typeof SUBAGENT_OPERATION_START; readonly toolCallId: string; readonly params: StartParams }

/** The adapter's answer to a start: the subagent it started, or why it refused. */
export type StartAnswer = { readonly subagentId: string; readonly title: string } | { readonly error: string }

export function encodeSubagentTitle(sentinel: SubagentSentinel): string {
  if (sentinel.operation === SUBAGENT_OPERATION_EVENTS) return `${SUBAGENT_SENTINEL_PREFIX}${JSON.stringify(sentinel)}`
  const { model, thinkingLevel, ...required } = sentinel.params
  const params = { ...required, ...(model === undefined ? {} : { model }), ...(thinkingLevel === undefined ? {} : { thinking_level: thinkingLevel }) }
  return `${SUBAGENT_SENTINEL_PREFIX}${JSON.stringify({ operation: sentinel.operation, toolCallId: sentinel.toolCallId, params })}`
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
  if (operation !== SUBAGENT_OPERATION_START) return null
  const toolCallId = parsed['toolCallId']
  const params = parsed['params']
  if (typeof toolCallId !== 'string' || !isRecord(params)) return null
  const { task, title: subagentTitle, model, thinking_level: thinkingLevel } = params
  if (typeof task !== 'string' || typeof subagentTitle !== 'string') return null
  if (!isOptionalString(model) || !isOptionalString(thinkingLevel)) return null
  return {
    operation,
    toolCallId,
    params: { task, title: subagentTitle, model: model ?? undefined, thinkingLevel: thinkingLevel ?? undefined },
  }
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

// Plain untyped JS like the gate. Each answer to the `events` dialog is one
// finished subagent; a failed delivery is notified and the loop goes on, since a
// throw there would be an unhandled rejection inside Pi.
export const SUBAGENT_EXTENSION_SOURCE = [
  `const PREFIX = ${JSON.stringify(SUBAGENT_SENTINEL_PREFIX)}`,
  `const START = ${JSON.stringify(SUBAGENT_OPERATION_START)}`,
  `const EVENTS = ${JSON.stringify(SUBAGENT_OPERATION_EVENTS)}`,
  `const RESULT_MESSAGE_TYPE = ${JSON.stringify(SUBAGENT_RESULT_MESSAGE_TYPE)}`,
  `const USAGE_KIND = ${JSON.stringify(SUBAGENT_USAGE_KIND)}`,
  `const START_TOOL = ${JSON.stringify(START_TOOL)}`,
  `const NO_DIALOG = ${JSON.stringify(NO_DIALOG_TEXT)}`,
  `const NOT_STARTED = ${JSON.stringify(NOT_STARTED_TEXT)}`,
  'const sentinel = (fields) => PREFIX + JSON.stringify(fields)',
  'const failure = (text) => ({ content: [{ type: "text", text }], details: {}, isError: true })',
  'const describe = (error) => (error instanceof Error ? error.message : String(error))',
  'const resultText = (event) =>',
  '  `Subagent "${event.title}" (id ${event.subagentId}) ended with ${event.outcome}${event.error === undefined ? "" : `: ${event.error}`}.` +',
  '  (event.text === "" ? "" : `\\n\\n${event.text}`)',
  'export default function (pi) {',
  '  pi.registerTool({',
  '    ...START_TOOL,',
  '    async execute(toolCallId, params, signal, _onUpdate, ctx) {',
  '      if (!ctx.hasUI) return failure(NO_DIALOG)',
  '      const answer = await ctx.ui.input(sentinel({ operation: START, toolCallId, params }), undefined, { signal })',
  '      if (answer === undefined) return failure(NOT_STARTED)',
  '      const reply = JSON.parse(answer)',
  '      if (typeof reply.error === "string") return failure(reply.error)',
  '      const text = `Started subagent "${reply.title}" (id ${reply.subagentId}). Its result arrives as a message when it finishes.`',
  '      return { content: [{ type: "text", text }], details: reply }',
  '    },',
  '  })',
  '  const serveEvents = async (ctx) => {',
  '    for (;;) {',
  '      const answer = await ctx.ui.input(sentinel({ operation: EVENTS }))',
  '      if (answer === undefined) return',
  '      try {',
  '        const event = JSON.parse(answer)',
  '        if (event.usage !== null) {',
  '          pi.appendUsage({ kind: USAGE_KIND, provider: event.provider, model: event.model, usage: event.usage, note: event.subagentId })',
  '        }',
  '        pi.sendMessage(',
  '          { customType: RESULT_MESSAGE_TYPE, content: resultText(event), display: true, details: event },',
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
