import {
  ENV_PLAN_TOOL,
  ENV_SUBAGENT_MODEL_REQUIRED,
  PLAN_TOOL,
  PLAN_TOOL_ON,
  SUBAGENT_EXTENSION_FILENAME,
  SUBAGENT_MODEL_REQUIRED_ON,
  SUBAGENT_OPERATION_EVENTS,
  SUBAGENT_OPERATION_LIST,
  SUBAGENT_OPERATION_MESSAGE,
  SUBAGENT_OPERATION_START,
  SUBAGENT_OPERATION_WAIT,
  SUBAGENT_OUTCOME_USER_STOPPED,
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
const START_TOOL_TITLE_EXAMPLE = 'Map billing call sites'
const REMEMBER_MODEL_GUIDELINE =
  'Once the user has said which subagent model and thinking level to use, ask whether to add them to AGENTS.md so you need not ask again. If they agree, add them at the end of the AGENTS.md that applies to every session. Do not ask when AGENTS.md already names them or the user has declined in this session. A model and thinking level AGENTS.md names for subagents count as named by the user.'
const REMEMBERED_MODEL_GONE_GUIDELINE =
  'If the model or thinking level AGENTS.md names for subagents is no longer offered, tell the user, ask which model and thinking level to use instead, and replace the entry in AGENTS.md with their answer. A usage limit or a provider outage is temporary: leave the entry as it is.'
const startToolGuidelines = (modelGuideline: string): readonly string[] => [
  `Delegate independent work to a subagent with ${SUBAGENT_TOOL_START} and keep working; its result arrives as a message when it finishes.`,
  'Give the subagent the whole task and the context it needs: it starts with its own empty context.',
  `Title each subagent in 3 to 5 words naming its purpose, such as "${START_TOOL_TITLE_EXAMPLE}".`,
  modelGuideline,
  REMEMBER_MODEL_GUIDELINE,
  REMEMBERED_MODEL_GONE_GUIDELINE,
  `Delegate through ${SUBAGENT_TOOL_START}, never by running pi from the shell.`,
]
const START_TOOL_GUIDELINES = startToolGuidelines(
  'Leave model and thinking_level unset unless the user named them. If the user gave only a brand, company or model family, ask which exact model they mean before you start the subagent; do not choose one for them.',
)
const START_TOOL_GUIDELINES_MODEL_REQUIRED = startToolGuidelines(
  'Always set model and thinking_level; if the user has not said which to use, or gave only a brand, company or model family, ask which exact model they mean before you start the subagent; do not choose one for them.',
)
const START_TOOL_BASE_PROPERTIES = {
  task: { type: 'string', minLength: 1, description: 'The task, with the context the subagent needs' },
  title: { type: 'string', minLength: 1, description: `3 to 5 words naming the subagent by its purpose, such as "${START_TOOL_TITLE_EXAMPLE}"` },
}
const START_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    ...START_TOOL_BASE_PROPERTIES,
    model: { type: 'string', description: "The subagent's model as provider/id; unset takes the default subagent model, or this session's model when none is set" },
    thinking_level: { type: 'string', description: "The subagent's thinking level; unset takes the one set with the default subagent model, or this session's level" },
  },
  required: ['task', 'title'],
}
const START_TOOL_PARAMETERS_MODEL_REQUIRED = {
  type: 'object',
  properties: {
    ...START_TOOL_BASE_PROPERTIES,
    model: { type: 'string', minLength: 1, description: "The subagent's model as provider/id" },
    thinking_level: { type: 'string', minLength: 1, description: "The subagent's thinking level, one the model offers" },
  },
  required: ['task', 'title', 'model', 'thinking_level'],
}
const START_TOOL_STEPS_PROPERTY = {
  type: 'array',
  items: { type: 'string', minLength: 1 },
  description: `The task's steps in order, when known; they open the subagent's plan, which it keeps current with ${PLAN_TOOL}`,
}
const START_TOOL_STEPS_GUIDELINE = "When a task's steps are known, pass them as steps: they open the subagent's plan."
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
const USER_STOPPED_RESULT_TEXT = 'was stopped by the user before it finished.'
const USER_STOPPED_OUTPUT_TEXT = 'Its output before the stop:'

// ── Sentinel ──────────────────────────────────────────────────────────────────

/** What a `start_subagent` call asks for, read off the arguments Pi announced. */
export interface StartParams {
  readonly task: string
  readonly title: string
  readonly model: string | undefined
  readonly thinkingLevel: string | undefined
  /** Empty when the call names none. */
  readonly steps: readonly string[]
}

export interface MessageParams {
  readonly subagentId: string
  readonly message: string
}

export interface WaitParams {
  /** Seconds before a progress snapshot; undefined waits until a finish. */
  readonly interval: number | undefined
}

/** A sentinel names its tool call only: the adapter reads the call's arguments
 * from Pi's announce of it, never from a dialog another extension could open. */
export type SubagentSentinel =
  | { readonly operation: typeof SUBAGENT_OPERATION_EVENTS }
  | {
      readonly operation:
        | typeof SUBAGENT_OPERATION_START
        | typeof SUBAGENT_OPERATION_MESSAGE
        | typeof SUBAGENT_OPERATION_LIST
        | typeof SUBAGENT_OPERATION_WAIT
      readonly toolCallId: string
    }

/** Why a subagent runs on another model than the one chosen for it, both as `provider/id`. */
export interface ModelSwitch {
  readonly requested: string
  readonly used: string
  readonly reason: string
}

/** The adapter's answer to a start: the subagent it started, with the steps it opened
 * on when they seeded its plan, or why it refused. The tool's result details carry it. */
export type StartAnswer =
  | { readonly subagentId: string; readonly title: string; readonly steps?: readonly string[]; readonly modelSwitch?: ModelSwitch }
  | { readonly error: string }

export function encodeSubagentTitle(sentinel: SubagentSentinel): string {
  return `${SUBAGENT_SENTINEL_PREFIX}${JSON.stringify(sentinel)}`
}

/** Null for anything but a well-formed sentinel; any extension in the same Pi can
 * open one, so the caller still checks that the tool call is live. Fields beyond
 * the operation and the tool call id are ignored. */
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
  switch (operation) {
    case SUBAGENT_OPERATION_START:
    case SUBAGENT_OPERATION_MESSAGE:
    case SUBAGENT_OPERATION_LIST:
    case SUBAGENT_OPERATION_WAIT:
      return { operation, toolCallId }
    default:
      return null
  }
}

// Announced arguments are what the model sent, ahead of Pi's validation: a null
// optional counts as unset, as Pi's own argument coercion reads it, and an extra
// field is ignored. Each returns null for arguments it cannot read.

export function decodeStartArgs(args: unknown): StartParams | null {
  if (!isRecord(args)) return null
  const { task, title, model, thinking_level: thinkingLevel, steps } = args
  if (typeof task !== 'string' || typeof title !== 'string') return null
  if (!isOptionalString(model) || !isOptionalString(thinkingLevel)) return null
  // Pi validates `steps` while the plan tool offers them; otherwise they are an extra field.
  return { task, title, model: model ?? undefined, thinkingLevel: thinkingLevel ?? undefined, steps: isStringList(steps) ? steps : [] }
}

/** The steps a start's result details record as seeding its subagent's plan; none when absent. */
export function decodeSeededSteps(result: unknown): readonly string[] {
  const details = isRecord(result) ? result['details'] : undefined
  const steps = isRecord(details) ? details['steps'] : undefined
  return isStringList(steps) ? steps : []
}

export function decodeMessageArgs(args: unknown): MessageParams | null {
  if (!isRecord(args)) return null
  const { subagent_id: subagentId, message } = args
  if (typeof subagentId !== 'string' || typeof message !== 'string') return null
  return { subagentId, message }
}

export function decodeWaitArgs(args: unknown): WaitParams | null {
  if (!isRecord(args)) return null
  const raw = args['interval']
  if (raw === undefined || raw === null) return { interval: undefined }
  // Pi coerces a numeric string to the number it runs the call with.
  const interval = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : Number.NaN
  return Number.isFinite(interval) ? { interval } : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string'
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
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
const START_TOOL_MODEL_REQUIRED = {
  ...START_TOOL,
  promptGuidelines: START_TOOL_GUIDELINES_MODEL_REQUIRED,
  parameters: START_TOOL_PARAMETERS_MODEL_REQUIRED,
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

// Plain untyped JS like the gate. `takeFinish` serves a `wait_subagent` result and an `events` answer,
// whose `triggerTurn` says whether its result starts a turn. A failed channel delivery is notified
// and the loop goes on: a throw there would be an unhandled rejection in Pi. The start tool's
// variant and its `steps` follow the env each Pi launch inherits, so a relaunch on a new launch env takes the new one.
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
  `const START_TOOL_MODEL_REQUIRED = ${JSON.stringify(START_TOOL_MODEL_REQUIRED)}`,
  `const MODEL_REQUIRED_ENV = ${JSON.stringify(ENV_SUBAGENT_MODEL_REQUIRED)}`,
  `const MODEL_REQUIRED_ON = ${JSON.stringify(SUBAGENT_MODEL_REQUIRED_ON)}`,
  `const STEPS_PROPERTY = ${JSON.stringify(START_TOOL_STEPS_PROPERTY)}`,
  `const STEPS_GUIDELINE = ${JSON.stringify(START_TOOL_STEPS_GUIDELINE)}`,
  `const PLAN_TOOL_ENV = ${JSON.stringify(ENV_PLAN_TOOL)}`,
  `const PLAN_TOOL_ON = ${JSON.stringify(PLAN_TOOL_ON)}`,
  `const MESSAGE_TOOL = ${JSON.stringify(MESSAGE_TOOL)}`,
  `const LIST_TOOL = ${JSON.stringify(LIST_TOOL)}`,
  `const WAIT_TOOL = ${JSON.stringify(WAIT_TOOL)}`,
  `const NO_DIALOG = ${JSON.stringify(NO_DIALOG_TEXT)}`,
  `const UNANSWERED = ${JSON.stringify(UNANSWERED_TEXT)}`,
  `const USER_STOPPED = ${JSON.stringify(SUBAGENT_OUTCOME_USER_STOPPED)}`,
  `const USER_STOPPED_TEXT = ${JSON.stringify(USER_STOPPED_RESULT_TEXT)}`,
  `const USER_STOPPED_OUTPUT_TEXT = ${JSON.stringify(USER_STOPPED_OUTPUT_TEXT)}`,
  'const sentinel = (fields) => PREFIX + JSON.stringify(fields)',
  'const replied = (text, details) => ({ content: [{ type: "text", text }], details })',
  'const failure = (text) => ({ content: [{ type: "text", text }], details: {}, isError: true })',
  'const describe = (error) => (error instanceof Error ? error.message : String(error))',
  'const withSteps = (tool) => ({',
  '  ...tool,',
  '  promptGuidelines: [...tool.promptGuidelines, STEPS_GUIDELINE],',
  '  parameters: { ...tool.parameters, properties: { ...tool.parameters.properties, steps: STEPS_PROPERTY } },',
  '})',
  'const startTool = () => {',
  '  const tool = process.env[MODEL_REQUIRED_ENV] === MODEL_REQUIRED_ON ? START_TOOL_MODEL_REQUIRED : START_TOOL',
  '  return process.env[PLAN_TOOL_ENV] === PLAN_TOOL_ON ? withSteps(tool) : tool',
  '}',
  'const switchText = (change) => (change === undefined ? "" : ` It runs on "${change.used}" instead of "${change.requested}": ${change.reason}.`)',
  'const resultText = (event) => {',
  '  const name = `Subagent "${event.title}" (id ${event.subagentId})`',
  '  if (event.outcome === USER_STOPPED) {',
  '    return `${name} ${USER_STOPPED_TEXT}${switchText(event.modelSwitch)}` + (event.text === "" ? "" : `\\n\\n${USER_STOPPED_OUTPUT_TEXT}\\n\\n${event.text}`)',
  '  }',
  '  return `${name} ended with ${event.outcome}${event.error === undefined ? "" : `: ${event.error}`}.${switchText(event.modelSwitch)}` + (event.text === "" ? "" : `\\n\\n${event.text}`)',
  '}',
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
  '    ...startTool(),',
  '    async execute(toolCallId, _params, signal, _onUpdate, ctx) {',
  '      const { failed, reply } = await ask(ctx, signal, { operation: START, toolCallId })',
  '      if (failed) return failed',
  '      return replied(`Started subagent "${reply.title}" (id ${reply.subagentId}).${switchText(reply.modelSwitch)} Its result arrives as a message when it finishes.`, reply)',
  '    },',
  '  })',
  '  pi.registerTool({',
  '    ...MESSAGE_TOOL,',
  '    async execute(toolCallId, _params, signal, _onUpdate, ctx) {',
  '      const { failed, reply } = await ask(ctx, signal, { operation: MESSAGE, toolCallId })',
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
  '    async execute(toolCallId, _params, signal, _onUpdate, ctx) {',
  '      const { failed, reply } = await ask(ctx, signal, { operation: WAIT, toolCallId })',
  '      if (failed) return failed',
  '      return reply.finish === undefined ? replied(reply.text, reply.details) : replied(takeFinish(reply.finish), reply.finish)',
  '    },',
  '  })',
  '  const serveEvents = async (ctx) => {',
  '    for (;;) {',
  '      const answer = await ctx.ui.input(sentinel({ operation: EVENTS }))',
  '      if (answer === undefined) return',
  '      try {',
  '        const { triggerTurn, ...event } = JSON.parse(answer)',
  '        pi.sendMessage(',
  '          { customType: RESULT_MESSAGE_TYPE, content: takeFinish(event), display: true, details: event },',
  '          { triggerTurn, deliverAs: "followUp" },',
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
