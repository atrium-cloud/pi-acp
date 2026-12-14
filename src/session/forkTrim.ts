import {
  BASH_EXIT_CUSTOM_TYPE,
  FORK_TRIM_ARGUMENT_MARKER,
  FORK_TRIM_ARGUMENT_MAX_BYTES,
  FORK_TRIM_IMAGE_STUB,
  FORK_TRIM_TOOL_RESULT_STUB,
  FORK_TRIM_USAGE_KIND,
  SESSION_ENTRY_TYPE_CONTEXT_EDIT,
  SESSION_ENTRY_TYPE_CUSTOM_MESSAGE,
  SESSION_ENTRY_TYPE_MESSAGE,
  SESSION_ENTRY_TYPE_USAGE,
  SUBAGENT_TOOL_LIST,
  SUBAGENT_TOOL_MESSAGE,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
} from '../constants.js'
import type { AppendedEntry, SessionFileEntry } from './sessionDirectory.js'

// A trimmed fork holds the history Pi itself sends after a model switch (pi-ai
// `transformMessages`), which drops reasoning and every signature tied to it, with
// tool output stubbed on top. The fork runs the parent's model, so the provider
// converters take their same-model paths and the removal has to be in the file.

// ── Constants ─────────────────────────────────────────────────────────────────

/** pi-ai's OpenAI Responses tool call id is `<call id>|<item id>`, and the item id
 * ties the call to the reasoning item before it. */
const RESPONSES_ITEM_ID_SEPARATOR = '|'
const BLOCK_TYPE_TEXT = 'text'
const BLOCK_TYPE_THINKING = 'thinking'
const BLOCK_TYPE_IMAGE = 'image'
const BLOCK_TYPE_TOOL_CALL = 'toolCall'
const ROLE_USER = 'user'
const ROLE_ASSISTANT = 'assistant'
const ROLE_TOOL_RESULT = 'toolResult'
/** A `!` shell run in Pi, whose output reaches the model as user text. */
const ROLE_BASH_EXECUTION = 'bashExecution'
/** Set on every UTF-8 continuation byte under this mask. */
const UTF8_CONTINUATION_MASK = 0xc0
const UTF8_CONTINUATION_BITS = 0x80
/** pi-ai's `Usage` token counts and `Usage.cost` amounts, summed per model. */
const USAGE_TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const
const USAGE_COST_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const
const USAGE_GROUP_SEPARATOR = '\0'
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set([SUBAGENT_TOOL_START, SUBAGENT_TOOL_MESSAGE, SUBAGENT_TOOL_LIST, SUBAGENT_TOOL_WAIT])

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TrimmedEntries {
  readonly entries: readonly SessionFileEntry[]
  /** Pi `usage` entries to write after the copied ones. */
  readonly appended: readonly AppendedEntry[]
  /** Whether any entry lost content. */
  readonly removed: boolean
}

type JsonRecord = Record<string, unknown>

interface UsageTotals {
  readonly provider: unknown
  readonly model: unknown
  readonly tokens: Record<(typeof USAGE_TOKEN_FIELDS)[number], number>
  readonly cost: Record<(typeof USAGE_COST_FIELDS)[number], number>
}

// ── Trim ──────────────────────────────────────────────────────────────────────

/** Rewrites the message and custom message entries; every other entry, and every
 * id and parent id, is kept as it is, so the tree and its leaf are unchanged. A
 * trim that removes nothing returns the entries untouched. */
export function trimForkEntries(entries: readonly SessionFileEntry[]): TrimmedEntries {
  const byId = new Map(entries.flatMap((entry) => (typeof entry.id === 'string' ? [[entry.id, entry] as const] : [])))
  let removed = false
  const trimmed = entries.map((entry) => {
    const rewritten = entry.type === SESSION_ENTRY_TYPE_CONTEXT_EDIT ? trimContextEdit(entry, byId) : trimEntry(entry)
    if (JSON.stringify(rewritten) === JSON.stringify(entry)) return entry
    removed = true
    return rewritten
  })
  if (!removed) return { entries, appended: [], removed }
  const totals = new Map<string, UsageTotals>()
  const moved = trimmed.map((entry) => withUsageMoved(entry, totals))
  const appended = [...totals.values()].filter((total) => Object.values(total.tokens).some((count) => count !== 0) || total.cost.total !== 0).map(usageEntry)
  return { entries: moved, appended, removed }
}

/** Pi's model context takes an edit's replacement content in place of its target's,
 * so the replacement is trimmed as the target would be. */
function trimContextEdit(edit: SessionFileEntry, byId: ReadonlyMap<string, SessionFileEntry>): SessionFileEntry {
  const replacement = edit.replacement
  const target = typeof edit.targetId === 'string' ? byId.get(edit.targetId) : undefined
  if (!isRecord(replacement) || target === undefined) return edit
  if (target.type === SESSION_ENTRY_TYPE_CUSTOM_MESSAGE) {
    return { ...edit, replacement: { ...replacement, content: trimEntry({ ...target, content: replacement['content'] }).content } }
  }
  if (target.type !== SESSION_ENTRY_TYPE_MESSAGE || !isRecord(target.message)) return edit
  return { ...edit, replacement: { ...replacement, content: trimMessage({ ...target.message, content: replacement['content'] })['content'] } }
}

function trimEntry(entry: SessionFileEntry): SessionFileEntry {
  // A background process's exit message carries the last lines of its output.
  if (entry.type === SESSION_ENTRY_TYPE_CUSTOM_MESSAGE && entry.customType === BASH_EXIT_CUSTOM_TYPE) return { ...entry, content: FORK_TRIM_TOOL_RESULT_STUB }
  if (entry.type === SESSION_ENTRY_TYPE_CUSTOM_MESSAGE) return { ...entry, content: withoutImages(entry.content) }
  if (entry.type !== SESSION_ENTRY_TYPE_MESSAGE || !isRecord(entry.message)) return entry
  return { ...entry, message: trimMessage(entry.message) }
}

function trimMessage(message: JsonRecord): JsonRecord {
  switch (message['role']) {
    case ROLE_USER:
      return { ...message, content: withoutImages(message['content']) }
    case ROLE_ASSISTANT:
      return Array.isArray(message['content']) ? { ...message, content: message['content'].flatMap(trimAssistantBlock) } : message
    case ROLE_TOOL_RESULT: {
      if (isDelegation(message['toolName'])) return { ...message, toolCallId: callIdOf(message['toolCallId']) }
      // `details` is the tool's own output record; the pairing fields stay.
      const { details: _details, ...result } = message
      return {
        ...result,
        toolCallId: callIdOf(message['toolCallId']),
        content: [{ type: BLOCK_TYPE_TEXT, text: FORK_TRIM_TOOL_RESULT_STUB }],
      }
    }
    case ROLE_BASH_EXECUTION:
      // One the model never reads, or one with no output, has nothing to remove.
      if (message['excludeFromContext'] === true || typeof message['output'] !== 'string' || message['output'] === '') return message
      return { ...message, output: FORK_TRIM_TOOL_RESULT_STUB }
    default:
      return message
  }
}

/** Pi reads the fork's context size from the last assistant `usage`, which counts
 * the parent's untrimmed context. Zeroed, it reads as no usage and Pi estimates from
 * the content; the amounts move to `usage` entries, so the session's token and cost
 * totals stay the same. */
function withUsageMoved(entry: SessionFileEntry, totals: Map<string, UsageTotals>): SessionFileEntry {
  const message = entry.message
  if (entry.type !== SESSION_ENTRY_TYPE_MESSAGE || !isRecord(message) || message['role'] !== ROLE_ASSISTANT) return entry
  const usage = message['usage']
  if (!isRecord(usage)) return entry
  // The model that answered, as Pi's own cost breakdown attributes it.
  const model = message['responseModel'] ?? message['model']
  const key = `${String(message['provider'])}${USAGE_GROUP_SEPARATOR}${String(model)}`
  const total = totals.get(key) ?? { provider: message['provider'], model, tokens: zeroed(USAGE_TOKEN_FIELDS), cost: zeroed(USAGE_COST_FIELDS) }
  totals.set(key, total)
  const cost = isRecord(usage['cost']) ? usage['cost'] : {}
  for (const field of USAGE_TOKEN_FIELDS) total.tokens[field] += numberOf(usage[field])
  for (const field of USAGE_COST_FIELDS) total.cost[field] += numberOf(cost[field])
  return { ...entry, message: { ...message, usage: { ...zeroed(USAGE_TOKEN_FIELDS), cost: zeroed(USAGE_COST_FIELDS) } } }
}

function usageEntry(total: UsageTotals): AppendedEntry {
  return { type: SESSION_ENTRY_TYPE_USAGE, kind: FORK_TRIM_USAGE_KIND, provider: total.provider, model: total.model, usage: { ...total.tokens, cost: total.cost } }
}

function zeroed<Field extends string>(fields: readonly Field[]): Record<Field, number> {
  return Object.fromEntries(fields.map((field) => [field, 0])) as Record<Field, number>
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Thinking in every form goes, and with it the signatures on text and tool calls
 * and the Responses item id, so no reference to removed reasoning is left. */
function trimAssistantBlock(block: unknown): unknown[] {
  if (!isRecord(block)) return [block]
  switch (block['type']) {
    case BLOCK_TYPE_THINKING:
      return []
    case BLOCK_TYPE_TEXT:
      return [{ type: BLOCK_TYPE_TEXT, text: block['text'] }]
    case BLOCK_TYPE_TOOL_CALL: {
      const { thoughtSignature: _signature, ...call } = block
      const args = isDelegation(block['name']) ? block['arguments'] : capStrings(block['arguments'])
      return [{ ...call, id: callIdOf(block['id']), arguments: args }]
    }
    default:
      return [block]
  }
}

function callIdOf(id: unknown): unknown {
  return typeof id === 'string' ? id.split(RESPONSES_ITEM_ID_SEPARATOR)[0] : id
}

/** A subagent tool call carries a task or message the main agent wrote and its
 * result a subagent's reply, the delegated conversation, so both are kept whole,
 * as a subagent result message is. */
function isDelegation(toolName: unknown): boolean {
  return typeof toolName === 'string' && SUBAGENT_TOOLS.has(toolName)
}

/** A content array that held only images keeps one text stub, so the message
 * still has content. */
function withoutImages(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  const kept = content.filter((block) => !(isRecord(block) && block['type'] === BLOCK_TYPE_IMAGE))
  if (kept.length === content.length) return content
  return kept.length > 0 ? kept : [{ type: BLOCK_TYPE_TEXT, text: FORK_TRIM_IMAGE_STUB }]
}

/** Cuts each string inside the arguments rather than the serialized whole, so the
 * arguments stay the JSON object providers require. */
function capStrings(value: unknown): unknown {
  if (typeof value === 'string') return capString(value)
  if (Array.isArray(value)) return value.map(capStrings)
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, capStrings(field)]))
  return value
}

function capString(text: string): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= FORK_TRIM_ARGUMENT_MAX_BYTES) return text
  // Backs off to the first byte of a character the cap would split.
  let end = FORK_TRIM_ARGUMENT_MAX_BYTES
  while (end > 0 && ((bytes[end] ?? 0) & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_BITS) end--
  return `${bytes.subarray(0, end).toString('utf8')}${FORK_TRIM_ARGUMENT_MARKER}`
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
