import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { SessionConfigOption, SessionUpdate, ToolCallContent, ToolCallLocation, ToolKind, Usage } from '@agentclientprotocol/sdk/unstable'

import {
  type AgentTurnState,
  EXTENSION_META_NAMESPACES,
  FILE_URL_PATTERN,
  META_KEY_AGENT_TURN,
  META_KEY_ANSWERED_BY,
  META_KEY_BACKGROUNDED,
  META_KEY_TURN_COST,
  PI_PATH_MENTION_PREFIX,
  PI_PATH_UNICODE_SPACE_REPLACEMENT,
  PI_PATH_UNICODE_SPACES,
  PI_REDACTED_THINKING_PLACEHOLDER,
  PLAN_ENTRY_PRIORITY,
  PLAN_ENTRY_STATUSES,
  PLAN_RESULT_MARKER,
  type PlanEntryStatus,
  POSIX_SEPARATOR,
  SHELL_EMPTY_OUTPUT_PLACEHOLDER,
  SHELL_EXIT_STATUS_PATTERN,
  SHELL_FAILURE_EXIT_CODE,
  SHELL_SUCCESS_EXIT_CODE,
  SHELL_TOOL_NAMES,
  SUBAGENT_TOOL_LIST,
  SUBAGENT_TOOL_MESSAGE,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
  TOOL_KIND_DEFAULT,
  TOOL_KIND_MAP,
  TOOL_NAME_EDIT,
  USAGE_COST_CURRENCY,
  WINDOWS_PLATFORM,
  WINDOWS_SEPARATOR,
  WINDOWS_SHELL_DRIVE_PATH,
} from '../constants.js'
import type { SessionStats } from '../pi/types.js'
import { expandTilde } from '../session/sessionDirectory.js'

// Pi tool events carry `args`/`result`/`partialResult` as `any` (emitted before
// schema validation), so every field is read defensively.

export interface ToolStart {
  readonly toolCallId: string
  readonly toolName: string
  readonly args: unknown
}

export interface ToolEnd {
  readonly toolCallId: string
  readonly toolName: string
  readonly result: unknown
  readonly isError: boolean
  /** The input cached from `tool_execution_start`; `tool_execution_end` omits it. */
  readonly args: unknown
  /** The session cwd, which a relative path argument resolves against. */
  readonly cwd: string
  /** Which of the subagents a subagent tool's result names it may reference as
   * `session` content: those its client was announced. Absent references none. */
  readonly sessionReferences?: ((sessionId: string) => boolean) | undefined
  /** The shell call's output already went out from its log, so the end carries none. */
  readonly logStreamed?: boolean
}

/** What the background bash extension puts in a shell result's `details`. */
export interface ShellLog {
  readonly logPath: string
  readonly processId: string
  readonly background: boolean
}

/** What the adapter reads from a background process's exit entry. */
export interface BashExit {
  readonly toolCallId: string
  readonly exitCode: number | null
}

/** The result of folding one shell partial into the streamed output so far. */
export interface ShellProgress {
  readonly update: SessionUpdate | undefined
  /** The snapshot text the next partial is diffed against. */
  readonly text: string
}

/** The reasoning a thinking delta or block holds for a reader: its text without
 * Pi's placeholder for encrypted reasoning. Empty when there is none to show. */
export function readableThinking(thinking: string): string {
  return thinking.replace(PI_REDACTED_THINKING_PLACEHOLDER, '')
}

export function isShellTool(toolName: string): boolean {
  return SHELL_TOOL_NAMES.includes(toolName)
}

/** The `tool_call` sent when a tool first appears. A shell tool is announced as a
 * terminal entry rooted at the session cwd, where Pi runs every command. */
export function toolCallStarted(start: ToolStart, cwd: string): SessionUpdate {
  const locations = toolLocations(start.args, cwd)
  const base: SessionUpdate = {
    sessionUpdate: 'tool_call',
    toolCallId: start.toolCallId,
    title: toolTitle(start.toolName, start.args),
    name: start.toolName,
    kind: toolKind(start.toolName),
    status: 'in_progress',
    rawInput: start.args,
    ...(locations ? { locations } : {}),
  }
  if (!isShellTool(start.toolName)) return base
  return {
    ...base,
    content: [{ type: 'terminal', terminalId: start.toolCallId }],
    _meta: { terminal_info: { terminal_id: start.toolCallId, cwd } },
  }
}

/** A mid-run `tool_call_update` carrying the accumulated result snapshot; returns
 * undefined when the partial has no renderable content (nothing to send). */
export function toolCallProgress(toolCallId: string, partialResult: unknown): SessionUpdate | undefined {
  const content = resultContent(partialResult)
  if (content === undefined) return undefined
  return { sessionUpdate: 'tool_call_update', toolCallId, content }
}

/** A shell partial is a cumulative snapshot, not a chunk: the new tail is sent
 * as a `terminal_output_delta`. Pi's accumulator keeps only the last N lines, so
 * once the snapshot stops extending the previous one it is sent whole as a
 * `terminal_output`, which the client applies as a replace. */
export function shellProgress(toolCallId: string, partialResult: unknown, previousText: string): ShellProgress {
  const text = resultText(partialResult)
  if (text === undefined || text === previousText) return { update: undefined, text: previousText }
  const meta = text.startsWith(previousText)
    ? { terminal_output_delta: { terminal_id: toolCallId, data: text.slice(previousText.length) } }
    : { terminal_output: { terminal_id: toolCallId, data: text } }
  return { update: { sessionUpdate: 'tool_call_update', toolCallId, _meta: meta }, text }
}

/** The terminal `tool_call_update`: status, raw output, and content (an edit's
 * diff blocks from its input, otherwise the result's text). A shell tool sends no
 * content at all, so the terminal item from its `tool_call` persists; its exit,
 * and its full output snapshot unless its log streamed the output, ride `_meta`. */
export function toolCallEnded(end: ToolEnd): SessionUpdate {
  if (isShellTool(end.toolName)) return shellEnded(end)
  const ended =
    end.toolName === TOOL_NAME_EDIT && !end.isError
      ? (editDiffContent(end.args, end.cwd) ?? resultContent(end.result))
      : resultContent(end.result)
  const referable = end.sessionReferences
  const references = referable === undefined || end.isError ? [] : subagentReferences(end.toolName, fieldOf(end.result, 'details'), referable)
  const content = references.length === 0 ? ended : [...(ended ?? []), ...references]
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: end.toolCallId,
    status: end.isError ? 'failed' : 'completed',
    rawOutput: end.result,
    ...(content ? { content } : {}),
  }
}

/** Appends log text to a terminal. */
export function terminalChunk(toolCallId: string, data: string): SessionUpdate {
  return { sessionUpdate: 'tool_call_update', toolCallId, _meta: { terminal_output_delta: { terminal_id: toolCallId, data } } }
}

/** Replaces a terminal's text; a replay opens a terminal with it. */
export function terminalSnapshot(toolCallId: string, data: string): SessionUpdate {
  return { sessionUpdate: 'tool_call_update', toolCallId, _meta: { terminal_output: { terminal_id: toolCallId, data } } }
}

/** A background process's exit on its terminal; a null code is a kill or an unknown exit. */
export function terminalExited(toolCallId: string, exitCode: number | null): SessionUpdate {
  return { sessionUpdate: 'tool_call_update', toolCallId, _meta: { terminal_exit: { terminal_id: toolCallId, exit_code: exitCode, signal: null } } }
}

/** The log a shell result or partial names in its `details`, if any. */
export function shellLog(resultOrPartial: unknown): ShellLog | undefined {
  const details = fieldOf(resultOrPartial, 'details')
  const logPath = stringField(details, 'logPath')
  const processId = stringField(details, 'processId')
  if (logPath === undefined || processId === undefined) return undefined
  return { logPath, processId, background: fieldOf(details, 'background') === true }
}

/** The `data` of an exit entry, or undefined when it is malformed. */
export function readBashExit(data: unknown): BashExit | undefined {
  const toolCallId = stringField(data, 'toolCallId')
  const exitCode = fieldOf(data, 'exitCode')
  if (toolCallId === undefined) return undefined
  if (exitCode === null || (typeof exitCode === 'number' && Number.isInteger(exitCode))) return { toolCallId, exitCode }
  return undefined
}

/** `_meta` entries carrying the extension `fields`. */
export function extensionMeta(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(EXTENSION_META_NAMESPACES.map((namespace) => [namespace, fields]))
}

/** The extension field under `key`, from the first namespace that has it. */
export function extensionField(meta: unknown, key: string): unknown {
  return EXTENSION_META_NAMESPACES.map((namespace) => fieldOf(fieldOf(meta, namespace), key)).find((value) => value !== undefined)
}

/** `cost` is the session's running total; `turnCost`, when given, is the turn's
 * own share of it. */
export function usageUpdate(used: number, size: number, cost: number, turnCost?: number): SessionUpdate {
  return {
    sessionUpdate: 'usage_update',
    used,
    size,
    cost: { amount: cost, currency: USAGE_COST_CURRENCY },
    ...(turnCost === undefined
      ? {}
      : { _meta: extensionMeta({ [META_KEY_TURN_COST]: { amount: turnCost, currency: USAGE_COST_CURRENCY } }) }),
  }
}

/** The turn's share of Pi's running session totals, from reads taken just before
 * and just after it. The stats carry no reasoning count, so `thoughtTokens`
 * stays unset. */
export function turnUsage(before: SessionStats['tokens'], after: SessionStats['tokens']): Usage {
  return {
    inputTokens: after.input - before.input,
    outputTokens: after.output - before.output,
    cachedReadTokens: after.cacheRead - before.cacheRead,
    cachedWriteTokens: after.cacheWrite - before.cacheWrite,
    totalTokens: after.total - before.total,
  }
}

/** Both turns' token counts added, the optional ones where either has them. */
export function addUsage(left: Usage | undefined, right: Usage | undefined): Usage | undefined {
  if (left === undefined || right === undefined) return left ?? right
  const optional = (key: 'cachedReadTokens' | 'cachedWriteTokens' | 'thoughtTokens'): Partial<Usage> => {
    const [a, b] = [left[key], right[key]]
    return (a ?? null) === null && (b ?? null) === null ? {} : { [key]: (a ?? 0) + (b ?? 0) }
  }
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    ...optional('cachedReadTokens'),
    ...optional('cachedWriteTokens'),
    ...optional('thoughtTokens'),
  }
}

export function sessionInfoUpdate(title: string): SessionUpdate {
  return { sessionUpdate: 'session_info_update', title }
}

export interface PlanStep {
  readonly content: string
  readonly status: PlanEntryStatus
}

export function planUpdate(steps: readonly PlanStep[]): SessionUpdate {
  return { sessionUpdate: 'plan', entries: steps.map(({ content, status }) => ({ content, status, priority: PLAN_ENTRY_PRIORITY })) }
}

/** The plan the adapter's plan tool set: its marked details carry every step. Undefined
 * for a failed call, whose error the model reads, or any other result. */
export function planOfToolResult(result: unknown, isError: boolean): SessionUpdate | undefined {
  const details = isError ? undefined : fieldOf(result, 'details')
  const entries = fieldOf(details, 'entries')
  if (fieldOf(details, PLAN_RESULT_MARKER) !== true || !Array.isArray(entries)) return undefined
  const steps: PlanStep[] = []
  for (const entry of entries as unknown[]) {
    const content = fieldOf(entry, 'content')
    const status = fieldOf(entry, 'status')
    const known = PLAN_ENTRY_STATUSES.find((candidate) => candidate === status)
    if (typeof content !== 'string' || known === undefined) return undefined
    steps.push({ content, status: known })
  }
  return planUpdate(steps)
}

/** No title or timestamp: in v1 a null one clears it. */
export function agentTurnUpdate(state: AgentTurnState): SessionUpdate {
  return { sessionUpdate: 'session_info_update', _meta: extensionMeta({ [META_KEY_AGENT_TURN]: { state } }) }
}

/** No title or timestamp, as in `agentTurnUpdate`. */
export function answeredByUpdate(modelValue: string): SessionUpdate {
  return { sessionUpdate: 'session_info_update', _meta: extensionMeta({ [META_KEY_ANSWERED_BY]: modelValue }) }
}

export function configOptionUpdate(configOptions: SessionConfigOption[]): SessionUpdate {
  return { sessionUpdate: 'config_option_update', configOptions }
}

export function toolKind(toolName: string): ToolKind {
  return TOOL_KIND_MAP[toolName] ?? TOOL_KIND_DEFAULT
}

/** A shell call is titled by its command verbatim (the terminal entry's header);
 * other tools carry their name. */
export function toolTitle(toolName: string, args: unknown): string {
  const command = stringField(args, 'command')
  if (isShellTool(toolName) && command !== undefined) return command
  const path = stringField(args, 'path')
  if (path !== undefined) return `${toolName} ${path}`
  if (command !== undefined) return `${toolName}: ${firstLine(command)}`
  return toolName
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** A backgrounded call ends `completed` with no exit, since its process is still
 * running. Its output is the snapshot of Pi's result text unless its log streamed it. */
function shellEnded(end: ToolEnd): SessionUpdate {
  const base = { sessionUpdate: 'tool_call_update', toolCallId: end.toolCallId, rawOutput: end.result } as const
  const { data, exitCode } = shellOutcome(resultText(end.result) ?? '', end.isError)
  const output = end.logStreamed === true ? {} : { terminal_output: { terminal_id: end.toolCallId, data } }
  if (shellLog(end.result)?.background === true) {
    return { ...base, status: 'completed', _meta: { ...output, ...extensionMeta({ [META_KEY_BACKGROUNDED]: true }) } }
  }
  return {
    ...base,
    status: end.isError ? 'failed' : 'completed',
    _meta: { ...output, terminal_exit: { terminal_id: end.toolCallId, exit_code: exitCode, signal: null } },
  }
}

/** Pi reports a nonzero exit only as a status line appended to a failed result's
 * output; it is parsed into `exit_code` and dropped from the data since the client
 * renders the exit itself. The parse is gated on `isError` because a successful
 * command can print the same line itself. Signals are never reported, so a killed
 * command is a plain 1. */
function shellOutcome(text: string, isError: boolean): { data: string; exitCode: number } {
  const match = isError ? SHELL_EXIT_STATUS_PATTERN.exec(text) : null
  const output = match === null ? text : text.slice(0, match.index)
  const data = output === SHELL_EMPTY_OUTPUT_PLACEHOLDER ? '' : output
  if (match !== null) return { data, exitCode: Number(match[1]) }
  return { data, exitCode: isError ? SHELL_FAILURE_EXIT_CODE : SHELL_SUCCESS_EXIT_CODE }
}

/** The referable subagents a subagent tool's result `details` name: the one
 * started, messaged or finished, or every one listed. A wait's progress snapshot names none. */
function subagentReferences(toolName: string, details: unknown, referable: (sessionId: string) => boolean): ToolCallContent[] {
  const reference = (sessionId: unknown): ToolCallContent[] =>
    typeof sessionId === 'string' && referable(sessionId) ? [{ type: 'session', sessionId }] : []
  switch (toolName) {
    case SUBAGENT_TOOL_START:
    case SUBAGENT_TOOL_MESSAGE:
    case SUBAGENT_TOOL_WAIT:
      return reference(fieldOf(details, 'subagentId'))
    case SUBAGENT_TOOL_LIST: {
      const listed = fieldOf(details, 'subagents')
      return Array.isArray(listed) ? listed.flatMap((entry) => reference(fieldOf(entry, 'subagentId'))) : []
    }
    default:
      return []
  }
}

function toolLocations(args: unknown, cwd: string): ToolCallLocation[] | undefined {
  const rawPath = stringField(args, 'path')
  const path = rawPath === undefined ? undefined : resolveToolPath(rawPath, cwd)
  return path === undefined ? undefined : [{ path }]
}

/** A path argument as Pi's tools resolve it (`resolveToCwd`), since ACP wants it
 * absolute; undefined for a file URL Pi fails the call on. */
function resolveToolPath(path: string, cwd: string): string | undefined {
  const spaced = path.replace(PI_PATH_UNICODE_SPACES, PI_PATH_UNICODE_SPACE_REPLACEMENT)
  const normalized = normalizePiPath(spaced.startsWith(PI_PATH_MENTION_PREFIX) ? spaced.slice(PI_PATH_MENTION_PREFIX.length) : spaced)
  const base = normalizePiPath(cwd)
  if (normalized === undefined || base === undefined) return undefined
  return isAbsolute(normalized) ? resolve(normalized) : resolve(base, normalized)
}

/** The steps of Pi's `normalizePath` that apply to every path, the cwd included. */
function normalizePiPath(path: string): string | undefined {
  const native = process.platform === WINDOWS_PLATFORM ? windowsShellPath(path) : path
  const expanded = expandTilde(native, homedir())
  if (!FILE_URL_PATTERN.test(expanded)) return expanded
  try {
    return fileURLToPath(expanded)
  } catch {
    // Pi throws the same error as the call's failed result, which reports it.
    return undefined
  }
}

/** Pi's `normalizeWindowsShellPath`: a shell's drive path in the form Windows APIs take. */
function windowsShellPath(path: string): string {
  const match = path.includes(WINDOWS_SEPARATOR) ? null : WINDOWS_SHELL_DRIVE_PATH.exec(path)
  if (match === null) return path
  const [, drive = '', rest = ''] = match
  return `${drive.toUpperCase()}:${WINDOWS_SEPARATOR}${rest.replaceAll(POSIX_SEPARATOR, WINDOWS_SEPARATOR)}`
}

function resultContent(result: unknown): ToolCallContent[] | undefined {
  const parts = resultTextParts(result)
  if (parts === undefined) return undefined
  const blocks: ToolCallContent[] = parts.map((text) => ({ type: 'content', content: { type: 'text', text } }))
  return blocks.length > 0 ? blocks : undefined
}

/** The result's text parts joined, or undefined when it holds none. */
function resultText(result: unknown): string | undefined {
  const parts = resultTextParts(result)
  if (parts === undefined || parts.length === 0) return undefined
  return parts.join('\n')
}

function resultTextParts(result: unknown): string[] | undefined {
  const parts = fieldOf(result, 'content')
  if (!Array.isArray(parts)) return undefined
  const texts: string[] = []
  for (const part of parts) {
    if (stringField(part, 'type') !== 'text') continue
    const text = stringField(part, 'text')
    if (text !== undefined) texts.push(text)
  }
  return texts
}

function editDiffContent(args: unknown, cwd: string): ToolCallContent[] | undefined {
  const rawPath = stringField(args, 'path')
  const path = rawPath === undefined ? undefined : resolveToolPath(rawPath, cwd)
  if (path === undefined) return undefined
  const blocks: ToolCallContent[] = []
  for (const edit of preparedEdits(args)) {
    const newText = stringField(edit, 'newText')
    if (newText === undefined) continue
    const oldText = stringField(edit, 'oldText')
    blocks.push({ type: 'diff', path, ...(oldText !== undefined ? { oldText } : {}), newText })
  }
  return blocks.length > 0 ? blocks : undefined
}

/** An edit's replacements as Pi's `prepareEditArguments` reads them, since Pi
 * reports the arguments before preparing them: `edits` as JSON text or a single
 * object, and a top-level `oldText`/`newText` appended last. */
function preparedEdits(args: unknown): unknown[] {
  const raw = fieldOf(args, 'edits')
  const decoded = typeof raw === 'string' ? parsedJson(raw) : raw
  const edits = Array.isArray(decoded) ? decoded : isSingleEdit(decoded) ? [decoded] : []
  return isSingleEdit(args) ? [...edits, { oldText: fieldOf(args, 'oldText'), newText: fieldOf(args, 'newText') }] : edits
}

function isSingleEdit(value: unknown): boolean {
  return !Array.isArray(value) && stringField(value, 'oldText') !== undefined && stringField(value, 'newText') !== undefined
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // Pi keeps unparseable text as it is and fails the call on it, which the result reports.
    return undefined
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
}

function fieldOf(value: unknown, key: string): unknown {
  return asRecord(value)?.[key]
}

function stringField(value: unknown, key: string): string | undefined {
  const field = fieldOf(value, key)
  return typeof field === 'string' ? field : undefined
}

function firstLine(text: string): string {
  const line = text.split('\n', 1)[0] ?? text
  return line
}
