import type { ContentBlock, SessionUpdate } from '@agentclientprotocol/sdk/unstable'

import { FORK_CWD_ENTRY_TYPE, PLAN_TOOL, SUBAGENT_RESULT_MESSAGE_TYPE, SUBAGENT_TOOL_START } from '../constants.js'
import type { RpcResponse } from '../pi/types.js'
import { pendingSteps, seededTask } from '../plan/extension.js'
import { decodeSeededSteps } from '../subagents/extension.js'
import { ChunkMessageIds, forkCursorUpdate } from '../turn/cursors.js'
import {
  isShellTool,
  planOfToolResult,
  planUpdate,
  readableThinking,
  shellLog,
  terminalChunk,
  terminalExited,
  terminalSnapshot,
  type ToolEnd,
  toolCallEnded,
  toolCallStarted,
} from '../turn/mappers.js'

/** One entry of the active-branch, post-compaction history `get_messages` returns. */
export type ReplayMessage = Extract<RpcResponse, { command: 'get_messages'; success: true }>['data']['messages'][number]

type UserContent = Extract<ReplayMessage, { role: 'user' }>['content']
type ToolResultMessage = Extract<ReplayMessage, { role: 'toolResult' }>
type CustomMessage = Extract<ReplayMessage, { role: 'custom' }>

/** What a replay for a client that handles `cursor_update` adds: message ids,
 * and a fork cursor before each user message. */
export interface ReplayIds {
  /** The Pi entry that stores exactly this user message, if one does. */
  readonly userEntryId: (message: ReplayMessage) => string | undefined
  readonly mintMessageId: () => string
}

/** One replayed update and the session it goes out on. */
export interface ReplayFrame {
  readonly sessionId: string
  readonly update: SessionUpdate
}

/** A subagent the replayed main session owns. */
export interface OwnedSubagent {
  /** Pi's name for its session; undefined when it has none. */
  readonly title: string | undefined
  /** Its stored history, oldest first; empty when none could be read. */
  readonly messages: readonly ReplayMessage[]
  /** The tool calls its live turn runs, whose ends it still reports. */
  readonly runningToolCallIds: ReadonlySet<string>
  /** Its own logs, stored exits and running background terminals. */
  readonly shell: ReplayShell
}

/** What a main session's replay adds for a client that takes subagent sessions. */
export interface SubagentReplay {
  readonly sessionId: string
  /** By id. A tool result naming any other id is replayed without it. */
  readonly owned: ReadonlyMap<string, OwnedSubagent>
  readonly mintMessageId: () => string
  /** Whether a subagent's chunks carry a `messageId`, as its live ones do. */
  readonly chunkMessageIds: boolean
  /** Lets the live subagents' terminal output and exits go once the replay is out. */
  readonly release: () => void
}

/** Where a replay departs from the plain one. */
interface ReplayHooks {
  /** In place of a user message's chunks and cursor. */
  readonly userMessage?: (blocks: ContentBlock[]) => void
  /** In place of a tool call's ending update. */
  readonly toolEnded?: (end: ToolEnd) => void
  readonly customMessage?: (message: CustomMessage) => void
}

/** How a replay reads the output logs shell results name, and ends backgrounded calls. */
export interface ReplayShell {
  /** The log's text in chunks, or undefined when it cannot be read. */
  readLog(path: string): string[] | undefined
  /** The stored exit code of each background process that ended, by tool call id. */
  readonly exits: ReadonlyMap<string, number | null>
  /** Background terminals still running, whose live tailer reports the exit. */
  readonly running: ReadonlySet<string>
}

/** Whether the history holds a backgrounded shell result, whose exit only an entry records. */
export function holdsBackgroundedShellResult(messages: readonly ReplayMessage[]): boolean {
  return messages.some((message) => message.role === 'toolResult' && isShellTool(message.toolName) && shellLog(message)?.background === true)
}

/** Replays a stored transcript as the `session/update`s a live turn would have
 * sent. History keeps messages, not events, so only what a message preserves is
 * reproducible: no deltas (each block is one whole chunk) and no mid-run tool
 * progress. A replayed shell call is the same terminal entry the live turn sent,
 * rooted at the session cwd, its output read from its log when one is readable.
 * A call with no result is replayed only when it is one of `runningToolCallIds`,
 * whose end the live turn still reports. */
export function replayUpdates(
  messages: readonly ReplayMessage[],
  cwd: string,
  ids?: ReplayIds,
  runningToolCallIds: ReadonlySet<string> = new Set(),
  shell?: ReplayShell,
): SessionUpdate[] {
  const updates: SessionUpdate[] = []
  replayInto(messages, cwd, (update) => updates.push(update), ids, runningToolCallIds, {}, shell)
  return updates
}

/** The plain replay of a main session, with each subagent it owns announced
 * before its start call ends, followed by that subagent's own history on its id.
 * Session references and result messages name announced subagents only. Running
 * tool calls, the main session's and each subagent's, replay only when given. */
export function replayFrames(
  messages: readonly ReplayMessage[],
  cwd: string,
  subagents: SubagentReplay,
  ids?: ReplayIds,
  runningToolCallIds?: ReadonlySet<string>,
  shell?: ReplayShell,
): ReplayFrame[] {
  const mainId = subagents.sessionId
  const frames: ReplayFrame[] = []
  const announced = new Set<string>()
  replayInto(messages, cwd, (update) => frames.push({ sessionId: mainId, update }), ids, runningToolCallIds ?? new Set(), {
    toolEnded: (end) => {
      const subagentId = end.toolName === SUBAGENT_TOOL_START && !end.isError ? stringField(end.result, 'details', 'subagentId') : undefined
      const owned = subagentId === undefined || announced.has(subagentId) ? undefined : subagents.owned.get(subagentId)
      if (subagentId !== undefined && owned !== undefined) {
        announced.add(subagentId)
        const running = runningToolCallIds === undefined ? new Set<string>() : owned.runningToolCallIds
        frames.push(...subagentFrames(subagentId, owned, end, end.cwd, subagents, running))
      }
      frames.push({ sessionId: mainId, update: toolCallEnded({ ...end, sessionReferences: (sessionId) => announced.has(sessionId) }) })
    },
    customMessage: (message) => {
      if (message.customType !== SUBAGENT_RESULT_MESSAGE_TYPE) return
      const subagentId = stringField(message.details, 'subagentId')
      const text = stringField(message.details, 'text')
      if (subagentId === undefined || !announced.has(subagentId) || text === undefined || text === '') return
      const content: ContentBlock[] = [{ type: 'text', text }]
      const update: SessionUpdate = { sessionUpdate: 'session_message', messageId: subagents.mintMessageId(), senderSessionId: subagentId, recipientSessionId: mainId, content }
      frames.push({ sessionId: mainId, update })
    },
  }, shell)
  return frames
}

/** The subagent ids the `start_subagent` results in `messages` name, unverified;
 * as in the replay, a result whose call fell before the compaction cut names none. */
export function startedSubagentIds(messages: readonly ReplayMessage[]): string[] {
  const calls = new Set<string>()
  return messages.flatMap((message) => {
    if (message.role === 'assistant') {
      for (const block of message.content) if (block.type === 'toolCall') calls.add(block.id)
    }
    if (message.role !== 'toolResult' || message.toolName !== SUBAGENT_TOOL_START || message.isError || !calls.has(message.toolCallId)) return []
    const subagentId = stringField(message.details, 'subagentId')
    return subagentId === undefined ? [] : [subagentId]
  })
}

function replayInto(
  messages: readonly ReplayMessage[],
  cwd: string,
  emit: (update: SessionUpdate) => void,
  ids: ReplayIds | undefined,
  runningToolCallIds: ReadonlySet<string>,
  hooks: ReplayHooks,
  shell: ReplayShell | undefined,
): void {
  const resultIds = new Set<string>()
  // The adapter's plan tool calls, by the plans they set; each replays as its plan alone.
  const plans = new Map<string, SessionUpdate>()
  for (const message of messages) {
    if (message.role !== 'toolResult') continue
    resultIds.add(message.toolCallId)
    const plan = message.toolName === PLAN_TOOL ? planOfToolResult(toolResultPayload(message), message.isError) : undefined
    if (plan !== undefined) plans.set(message.toolCallId, plan)
  }

  // A fork into another cwd marks where its copied history ends; paths before it
  // resolve against the cwd that history ran in.
  const firstForkCwd = messages.find((message) => message.role === 'custom' && message.customType === FORK_CWD_ENTRY_TYPE)
  let toolCwd = firstForkCwd === undefined ? cwd : (stringField(firstForkCwd, 'details', 'from') ?? cwd)

  // The tool input, cached by id for the end update: an edit's diff is built from
  // its input and the toolResult message carries only the output.
  const toolCallArgs = new Map<string, unknown>()
  const chunkIds = ids === undefined ? undefined : new ChunkMessageIds(ids.mintMessageId)

  for (const message of messages) {
    switch (message.role) {
      case 'user': {
        const blocks = userContentBlocks(message.content)
        if (hooks.userMessage !== undefined) {
          hooks.userMessage(blocks)
          break
        }
        const entryId = ids?.userEntryId(message)
        for (const content of blocks) {
          emit({ sessionUpdate: 'user_message_chunk', content, ...(entryId === undefined ? {} : { messageId: entryId }) })
        }
        if (entryId !== undefined && blocks.length > 0) {
          emit(forkCursorUpdate(entryId, { type: 'user_message', messageId: entryId }, 'before'))
        }
        break
      }
      case 'assistant':
        chunkIds?.startMessage()
        for (const block of message.content) {
          switch (block.type) {
            case 'text':
              emit(agentChunk('agent_message_chunk', block.text, chunkIds))
              break
            case 'thinking': {
              const readable = readableThinking(block.thinking)
              if (readable !== '') emit(agentChunk('agent_thought_chunk', readable, chunkIds))
              break
            }
            case 'toolCall':
              toolCallArgs.set(block.id, block.arguments)
              // A call with no result in the history that is not running never
              // finished, and ACP has no terminal state for that, so it is left out.
              if (!plans.has(block.id) && (resultIds.has(block.id) || runningToolCallIds.has(block.id))) {
                emit(toolCallStarted({ toolCallId: block.id, toolName: block.name, args: block.arguments }, toolCwd))
              }
              break
            default:
              break
          }
        }
        break
      case 'toolResult': {
        // A result whose call fell before the compaction cut was never announced;
        // an update for an unknown id is a protocol error on the client side.
        if (!toolCallArgs.has(message.toolCallId)) break
        const plan = plans.get(message.toolCallId)
        if (plan !== undefined) {
          emit(plan)
          toolCallArgs.delete(message.toolCallId)
          break
        }
        const result = toolResultPayload(message)
        const logChunks = isShellTool(message.toolName) ? readShellLog(result, shell) : undefined
        if (logChunks !== undefined) {
          const [first = '', ...rest] = logChunks
          emit(terminalSnapshot(message.toolCallId, first))
          for (const chunk of rest) emit(terminalChunk(message.toolCallId, chunk))
        }
        const end: ToolEnd = {
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          result,
          isError: message.isError,
          args: toolCallArgs.get(message.toolCallId),
          cwd: toolCwd,
          logStreamed: logChunks !== undefined,
        }
        if (hooks.toolEnded === undefined) emit(toolCallEnded(end))
        else hooks.toolEnded(end)
        if (isShellTool(message.toolName) && shellLog(result)?.background === true) {
          const exit = backgroundExit(message.toolCallId, shell)
          if (exit !== undefined) emit(exit)
        }
        toolCallArgs.delete(message.toolCallId)
        break
      }
      case 'custom':
        if (message.customType === FORK_CWD_ENTRY_TYPE) toolCwd = stringField(message, 'details', 'to') ?? toolCwd
        hooks.customMessage?.(message)
        break
      // Pi-side history entries with no ACP session update: the prompt and tool
      // state, a `!` bash run, and the two summary markers.
      case 'system':
      case 'bashExecution':
      case 'branchSummary':
      case 'compactionSummary':
        break
      default: {
        const unhandled: never = message
        void unhandled
        break
      }
    }
  }
}

/** A subagent's announce, its start task as the main session sent it, and its
 * stored history on its own id. Each user message there is a task the main session
 * gave it; only the first one's outgoing view is stored, in the start call's input. */
function subagentFrames(
  subagentId: string,
  owned: OwnedSubagent,
  start: ToolEnd,
  cwd: string,
  context: SubagentReplay,
  runningToolCallIds: ReadonlySet<string>,
): ReplayFrame[] {
  const mainId = context.sessionId
  const title = owned.title ?? stringField(start.result, 'details', 'title')
  const frames: ReplayFrame[] = [{ sessionId: mainId, update: { sessionUpdate: 'subagent_update', sessionId: subagentId, ...(title === undefined ? {} : { title }) } }]
  const participants = { senderSessionId: mainId, recipientSessionId: subagentId }
  // The result records the steps only when they seeded the plan, which args alone cannot tell.
  const steps = decodeSeededSteps(start.result)
  const startTask = stringField(start.args, 'task')
  const task = startTask === undefined ? undefined : seededTask(startTask, steps)
  // Follows the task it opens, as live.
  let seededPlan = steps.length === 0 ? undefined : planUpdate(pendingSteps(steps))
  const firstTask = owned.messages.find((message) => message.role === 'user')
  let link: { readonly outgoing: string; readonly incoming: string } | undefined
  if (task !== undefined) {
    const outgoing = context.mintMessageId()
    const linked = firstTask !== undefined && userContentBlocks(firstTask.content).length > 0
    link = linked ? { outgoing, incoming: context.mintMessageId() } : undefined
    const content: ContentBlock[] = [{ type: 'text', text: task }]
    frames.push({ sessionId: mainId, update: { sessionUpdate: 'session_message', messageId: outgoing, ...participants, ...(link === undefined ? {} : { recipientMessageId: link.incoming }), content } })
  }
  const chunkIds: ReplayIds | undefined = context.chunkMessageIds ? { userEntryId: () => undefined, mintMessageId: context.mintMessageId } : undefined
  replayInto(owned.messages, cwd, (update) => frames.push({ sessionId: subagentId, update }), chunkIds, runningToolCallIds, {
    userMessage: (blocks) => {
      if (blocks.length === 0) return
      const linked = link
      link = undefined
      const messageId = linked?.incoming ?? context.mintMessageId()
      const update: SessionUpdate = { sessionUpdate: 'session_message', messageId, ...participants, ...(linked === undefined ? {} : { senderMessageId: linked.outgoing }), content: blocks }
      frames.push({ sessionId: subagentId, update })
      if (seededPlan !== undefined) frames.push({ sessionId: subagentId, update: seededPlan })
      seededPlan = undefined
    },
  }, owned.shell)
  return frames
}

function readShellLog(result: unknown, shell: ReplayShell | undefined): string[] | undefined {
  const log = shellLog(result)
  return log === undefined ? undefined : shell?.readLog(log.logPath)
}

/** The stored exit, none while the process still runs, else an unknown one,
 * since a background process never outlives its Pi. */
function backgroundExit(toolCallId: string, shell: ReplayShell | undefined): SessionUpdate | undefined {
  const exitCode = shell?.exits.get(toolCallId)
  if (exitCode !== undefined) return terminalExited(toolCallId, exitCode)
  return shell?.running.has(toolCallId) === true ? undefined : terminalExited(toolCallId, null)
}

function agentChunk(
  sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk',
  text: string,
  chunkIds: ChunkMessageIds | undefined,
): SessionUpdate {
  const messageId = chunkIds?.idFor(sessionUpdate)
  return { sessionUpdate, content: { type: 'text', text }, ...(messageId === undefined ? {} : { messageId }) }
}

function userContentBlocks(content: UserContent): ContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  const blocks: ContentBlock[] = []
  for (const block of content) {
    switch (block.type) {
      case 'text':
        blocks.push({ type: 'text', text: block.text })
        break
      case 'image':
        blocks.push({ type: 'image', data: block.data, mimeType: block.mimeType })
        break
      default:
        break
    }
  }
  return blocks
}

/** Live `tool_execution_end` carries the tool's own result object; persistence
 * flattens it into the message. Rebuilt here so a replayed `rawOutput` matches
 * the live one — except `terminate`, which is never persisted. */
function toolResultPayload(message: ToolResultMessage): unknown {
  return {
    content: message.content,
    ...(message.details !== undefined ? { details: message.details } : {}),
    ...(message.usage !== undefined ? { usage: message.usage } : {}),
  }
}

/** The string at `path` inside `value`, if there is one. */
function stringField(value: unknown, ...path: readonly string[]): string | undefined {
  let current = value
  for (const key of path) current = typeof current === 'object' && current !== null ? (current as Record<string, unknown>)[key] : undefined
  return typeof current === 'string' ? current : undefined
}
