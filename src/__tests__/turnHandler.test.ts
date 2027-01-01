import * as acp from '@agentclientprotocol/sdk/unstable'
import type { AgentContext, SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it, vi } from 'vitest'

import { PI_REDACTED_THINKING_PLACEHOLDER } from '../constants.js'
import type { JsonAgentSessionEvent } from '../pi/types.js'
import { v1ClientSink } from '../server/clientSink.js'
import { TurnHandler } from '../turn/TurnHandler.js'
import { extensionMeta } from '../turn/mappers.js'

const SESSION_ID = 'sess-1'
const CWD = '/repo'

function makeTurn(graceMs = 10_000, mintMessageId?: () => string) {
  const notify = vi.fn(async (_method: string, _params: { sessionId: string; update: SessionUpdate }) => {})
  const notifier = { notify } as unknown as AgentContext
  const turn = new TurnHandler({ sink: v1ClientSink(notifier), sessionId: SESSION_ID, cwd: CWD, graceMs, mintMessageId })
  return { turn, notify }
}

const evt = (event: Record<string, unknown>): JsonAgentSessionEvent => event as unknown as JsonAgentSessionEvent
const messageUpdate = (sub: Record<string, unknown>): JsonAgentSessionEvent =>
  evt({ type: 'message_update', usage: {}, assistantMessageEvent: sub })

function chunkCall(sessionUpdate: string, text: string) {
  return [acp.methods.client.session.update, { sessionId: SESSION_ID, update: { sessionUpdate, content: { type: 'text', text } } }]
}

describe('TurnHandler', () => {
  it('streams a text delta and ends a plain turn end_turn', async () => {
    const { turn, notify } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(messageUpdate({ type: 'text_delta', contentIndex: 0, delta: 'Hello' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))

    await expect(turn.settled).resolves.toBe('end_turn')
    expect(notify).toHaveBeenCalledWith(...chunkCall('agent_message_chunk', 'Hello'))
  })

  it('names the Roam model that answers once a turn, and none for another provider', () => {
    const { turn, notify } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    for (const provider of ['openrouter', 'roam', 'roam']) {
      turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', provider, model: 'flash', responseModel: 'glm-5.3-flash', stopReason: 'toolUse' } }))
    }
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', provider: 'roam', model: 'glm-5.4', stopReason: 'stop' } }))

    const update = { sessionUpdate: 'session_info_update', _meta: extensionMeta({ answeredBy: 'roam/glm-5.3-flash' }) }
    expect(notify.mock.calls).toEqual([[acp.methods.client.session.update, { sessionId: SESSION_ID, update }]])
  })

  it('routes thinking deltas to thought chunks and text deltas to message chunks', async () => {
    const { turn, notify } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(messageUpdate({ type: 'thinking_delta', contentIndex: 0, delta: 'pondering' }))
    turn.handleEvent(messageUpdate({ type: 'text_delta', contentIndex: 1, delta: 'answer' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))

    await expect(turn.settled).resolves.toBe('end_turn')
    expect(notify).toHaveBeenCalledWith(...chunkCall('agent_thought_chunk', 'pondering'))
    expect(notify).toHaveBeenCalledWith(...chunkCall('agent_message_chunk', 'answer'))
  })

  // Bedrock streams the placeholder as a delta; Anthropic sends it only as the block's end content.
  it('sends no thought chunk for redacted thinking, streamed or whole', async () => {
    const { turn, notify } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(messageUpdate({ type: 'thinking_delta', contentIndex: 0, delta: 'weighing it' }))
    turn.handleEvent(messageUpdate({ type: 'thinking_delta', contentIndex: 0, delta: PI_REDACTED_THINKING_PLACEHOLDER }))
    turn.handleEvent(messageUpdate({ type: 'thinking_end', contentIndex: 1, content: PI_REDACTED_THINKING_PLACEHOLDER }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))

    await expect(turn.settled).resolves.toBe('end_turn')
    expect(notify.mock.calls).toEqual([chunkCall('agent_thought_chunk', 'weighing it')])
  })

  it('tags chunks with a minted message id, new per Pi message and per chunk kind', async () => {
    let minted = 0
    const { turn, notify } = makeTurn(10_000, () => `msg-${++minted}`)
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'message_start', message: { role: 'assistant' } }))
    turn.handleEvent(messageUpdate({ type: 'thinking_delta', contentIndex: 0, delta: 'pondering' }))
    turn.handleEvent(messageUpdate({ type: 'text_delta', contentIndex: 1, delta: 'Let me ' }))
    turn.handleEvent(messageUpdate({ type: 'text_delta', contentIndex: 1, delta: 'check.' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } }))
    turn.handleEvent(evt({ type: 'message_start', message: { role: 'assistant' } }))
    turn.handleEvent(messageUpdate({ type: 'text_delta', contentIndex: 0, delta: 'Done.' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))

    await expect(turn.settled).resolves.toBe('end_turn')
    expect(notify.mock.calls.map(([, params]) => params.update)).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pondering' }, messageId: 'msg-1' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me ' }, messageId: 'msg-2' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'check.' }, messageId: 'msg-2' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' }, messageId: 'msg-3' },
    ])
  })

  it('throws a RequestError carrying Pi\'s message on an errored turn', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider exploded' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))

    await expect(turn.settled).rejects.toMatchObject({ name: 'RequestError', code: -32_603, message: 'provider exploded' })
  })

  it('maps a length stop reason to max_tokens', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'length' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))
    await expect(turn.settled).resolves.toBe('max_tokens')
  })

  it('resolves cancelled when Pi reports the settled run as aborted without a client cancel', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    // An abort that ran before the first assistant message_end leaves no stop
    // reason on the wire; only the flag says the run was cancelled.
    turn.handleEvent(evt({ type: 'agent_settled', aborted: true }))
    await expect(turn.settled).resolves.toBe('cancelled')
  })

  it('lets an aborted agent_settled outrank a recorded clean stop reason', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }))
    turn.handleEvent(evt({ type: 'agent_settled', aborted: true }))
    await expect(turn.settled).resolves.toBe('cancelled')
  })

  it('resolves cancelled when cancel precedes settlement', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.cancel()
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))
    await expect(turn.settled).resolves.toBe('cancelled')
  })

  it('reports a protocol error when a started prompt begins no turn within the grace window', async () => {
    const { turn } = makeTurn(15)
    turn.acknowledge('started')
    await expect(turn.settled).rejects.toMatchObject({ code: -32_603, message: expect.stringMatching(/no turn/) })
    expect(turn.startedTurn).toBe(false)
  })

  it('resolves cancelled when a started prompt cancelled during the ack begins no turn', async () => {
    const { turn } = makeTurn(15)
    turn.cancel()
    turn.acknowledge('started')
    await expect(turn.settled).resolves.toBe('cancelled')
  })

  it('reports the real stop reason once a started prompt begins its turn', async () => {
    const { turn } = makeTurn(15)
    turn.acknowledge('started')
    turn.handleEvent(evt({ type: 'agent_start' }))
    expect(turn.startedTurn).toBe(true)
    // Settled after the grace window has passed, so a live timer would have decided first.
    await new Promise((resolve) => setTimeout(resolve, 30))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'length' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))
    await expect(turn.settled).resolves.toBe('max_tokens')
  })

  it('resolves end_turn at once for a prompt Pi handled without a run', async () => {
    const { turn } = makeTurn()
    turn.acknowledge('handled')
    expect(turn.isSettled).toBe(true)
    await expect(turn.settled).resolves.toBe('end_turn')
    expect(turn.startedTurn).toBe(false)
  })

  it('resolves cancelled for a handled prompt cancelled during the ack', async () => {
    const { turn } = makeTurn()
    turn.cancel()
    turn.acknowledge('handled')
    await expect(turn.settled).resolves.toBe('cancelled')
  })

  it('fails a prompt Pi queued with an internal error', async () => {
    const { turn } = makeTurn()
    turn.acknowledge('queued')
    await expect(turn.settled).rejects.toMatchObject({ name: 'RequestError', code: -32_603, message: expect.stringMatching(/queued/) })
  })

  it('reports the user message on its message_end, not its message_start', () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'message_start', message: { role: 'user', content: 'hi', timestamp: 1 } }))
    expect(turn.reportedUserMessage).toBe(false)
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'user', content: 'hi', timestamp: 1 } }))
    expect(turn.reportedUserMessage).toBe(true)
  })

  it('reports each user message of a run with two steered messages, never the system message', async () => {
    const onUserMessage = vi.fn()
    const notify = vi.fn(async () => {})
    const turn = new TurnHandler({ sink: v1ClientSink({ notify } as unknown as AgentContext), sessionId: SESSION_ID, cwd: CWD, onUserMessage })
    const message = (role: string, extra: Record<string, unknown> = {}) => [
      evt({ type: 'message_start', message: { role } }),
      evt({ type: 'message_end', message: { role, ...extra } }),
    ]
    const assistant = (stopReason: string) => message('assistant', { stopReason })
    const tool = { toolCallId: 't1', toolName: 'read' }
    const events = [
      evt({ type: 'agent_start' }),
      evt({ type: 'turn_start' }),
      ...message('system'),
      ...message('user'),
      ...assistant('toolUse'),
      evt({ type: 'tool_execution_start', ...tool, args: { path: '/a' } }),
      evt({ type: 'tool_execution_end', ...tool, result: { content: [{ type: 'text', text: 'ok' }] }, isError: false }),
      ...message('toolResult'),
      evt({ type: 'turn_end' }),
      evt({ type: 'turn_start' }),
      ...message('user'),
      ...assistant('stop'),
      evt({ type: 'turn_end' }),
      evt({ type: 'turn_start' }),
      ...message('user'),
      ...assistant('stop'),
      evt({ type: 'turn_end' }),
      evt({ type: 'agent_end' }),
      evt({ type: 'agent_settled', aborted: false }),
    ]
    for (const event of events) turn.handleEvent(event)

    await expect(turn.settled).resolves.toBe('end_turn')
    expect(onUserMessage).toHaveBeenCalledTimes(3)
  })

  it('counts as settled from agent_settled on, not from the last assistant message_end', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }))
    expect(turn.isSettled).toBe(false)
    turn.handleEvent(evt({ type: 'agent_settled' }))
    expect(turn.isSettled).toBe(true)
    await expect(turn.settled).resolves.toBe('end_turn')
  })

  it('fails the turn with the subprocess exit cause', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.fail(new Error('pi exited: code 1, signal null'))
    await expect(turn.settled).rejects.toThrow(/pi exited: code 1/)
  })

  it('rejects a turn that settles with no stop reason rather than reporting end_turn', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'agent_settled' }))
    await expect(turn.settled).rejects.toMatchObject({ code: -32_603, message: expect.stringMatching(/without a stop reason/) })
  })

  it('streams a tool call as tool_call then tool_call_update through to completed', async () => {
    const { turn, notify } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'tool_execution_start', toolCallId: 'x', toolName: 'read', args: { path: '/f' } }))
    turn.handleEvent(evt({ type: 'tool_execution_update', toolCallId: 'x', toolName: 'read', args: { path: '/f' }, partialResult: { content: [{ type: 'text', text: 'reading' }] } }))
    turn.handleEvent(evt({ type: 'tool_execution_end', toolCallId: 'x', toolName: 'read', result: { content: [{ type: 'text', text: 'file body' }] }, isError: false }))

    const updates = notify.mock.calls.map((call) => call[1].update)
    expect(updates[0]).toMatchObject({ sessionUpdate: 'tool_call', toolCallId: 'x', kind: 'read', status: 'in_progress' })
    expect(updates[1]).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: 'x', content: [{ type: 'content', content: { type: 'text', text: 'reading' } }] })
    expect(updates[2]).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed' })
  })

  it('streams a shell call as a terminal entry: info on start, deltas while running, output and exit at the end', async () => {
    const { turn, notify } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'bash', args: { command: 'make' } }))
    // Pi's first partial is the empty accumulator, then cumulative snapshots.
    turn.handleEvent(evt({ type: 'tool_execution_update', toolCallId: 'b', toolName: 'bash', args: { command: 'make' }, partialResult: { content: [] } }))
    turn.handleEvent(evt({ type: 'tool_execution_update', toolCallId: 'b', toolName: 'bash', args: { command: 'make' }, partialResult: { content: [{ type: 'text', text: 'one\n' }] } }))
    turn.handleEvent(evt({ type: 'tool_execution_update', toolCallId: 'b', toolName: 'bash', args: { command: 'make' }, partialResult: { content: [{ type: 'text', text: 'one\ntwo\n' }] } }))
    turn.handleEvent(evt({ type: 'tool_execution_end', toolCallId: 'b', toolName: 'bash', result: { content: [{ type: 'text', text: 'one\ntwo\n\n\nCommand exited with code 2' }] }, isError: true }))

    const updates = notify.mock.calls.map((call) => call[1].update)
    expect(updates).toEqual([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'b',
        title: 'make',
        name: 'bash',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'make' },
        content: [{ type: 'terminal', terminalId: 'b' }],
        _meta: { terminal_info: { terminal_id: 'b', cwd: CWD } },
      },
      { sessionUpdate: 'tool_call_update', toolCallId: 'b', _meta: { terminal_output_delta: { terminal_id: 'b', data: 'one\n' } } },
      { sessionUpdate: 'tool_call_update', toolCallId: 'b', _meta: { terminal_output_delta: { terminal_id: 'b', data: 'two\n' } } },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'b',
        status: 'failed',
        rawOutput: { content: [{ type: 'text', text: 'one\ntwo\n\n\nCommand exited with code 2' }] },
        _meta: {
          terminal_output: { terminal_id: 'b', data: 'one\ntwo\n' },
          terminal_exit: { terminal_id: 'b', exit_code: 2, signal: null },
        },
      },
    ])
    for (const update of updates.slice(1)) expect(update).not.toHaveProperty('content')
  })

  describe('a shell call that names its output log', () => {
    const LOG_PATH = '/sessions/s.bash/sh-1.log'
    const details = { logPath: LOG_PATH, processId: 'sh-1' }
    const bash = (toolCallId: string) => ({ toolCallId, toolName: 'bash', args: { command: 'make' } })

    function makeLogTurn(finish: (toolCallId: string, backgrounded: boolean) => boolean) {
      const attach = vi.fn()
      const finishSpy = vi.fn((toolCallId: string, backgrounded: boolean) => ({ streamed: finish(toolCallId, backgrounded) }))
      const notify = vi.fn(async (_method: string, _params: { sessionId: string; update: SessionUpdate }) => {})
      const turn = new TurnHandler({
        sink: v1ClientSink({ notify } as unknown as AgentContext),
        sessionId: SESSION_ID,
        cwd: CWD,
        terminals: { attach, finish: finishSpy },
      })
      const updates = () => notify.mock.calls.map((call) => call[1].update).filter((update) => update.sessionUpdate !== 'tool_call')
      return { turn, attach, finish: finishSpy, updates }
    }

    it('attaches once, ignores Pi snapshots, and ends with the exit and no output snapshot', () => {
      const { turn, attach, finish, updates } = makeLogTurn(() => true)
      turn.handleEvent(evt({ type: 'tool_execution_start', ...bash('b') }))
      // The extension sends its first partial twice before any output.
      turn.handleEvent(evt({ type: 'tool_execution_update', ...bash('b'), partialResult: { content: [], details } }))
      turn.handleEvent(evt({ type: 'tool_execution_update', ...bash('b'), partialResult: { content: [], details } }))
      turn.handleEvent(evt({ type: 'tool_execution_update', ...bash('b'), partialResult: { content: [{ type: 'text', text: 'one\n' }], details } }))
      const result = { content: [{ type: 'text', text: 'one\n\n\nCommand exited with code 2' }], details }
      turn.handleEvent(evt({ type: 'tool_execution_end', ...bash('b'), result, isError: true }))

      expect(attach.mock.calls).toEqual([['b', LOG_PATH]])
      expect(finish.mock.calls).toEqual([['b', false]])
      expect(updates()).toEqual([
        { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'failed', rawOutput: result, _meta: { terminal_exit: { terminal_id: 'b', exit_code: 2, signal: null } } },
      ])
    })

    it('ends a backgrounded call completed and flagged, on its result text when its log failed, and a failed foreground call with the snapshot end', () => {
      const { turn, finish, updates } = makeLogTurn((toolCallId) => toolCallId === 'bg')
      for (const id of ['bg', 'bg-lost', 'lost']) {
        turn.handleEvent(evt({ type: 'tool_execution_start', ...bash(id) }))
        turn.handleEvent(evt({ type: 'tool_execution_update', ...bash(id), partialResult: { content: [], details } }))
      }
      const backgrounded = { content: [{ type: 'text', text: 'Running in the background as sh-1' }], details: { ...details, background: true } }
      turn.handleEvent(evt({ type: 'tool_execution_end', ...bash('bg'), result: backgrounded, isError: false }))
      turn.handleEvent(evt({ type: 'tool_execution_end', ...bash('bg-lost'), result: backgrounded, isError: false }))
      // A thrown tool error reaches Pi's end event with empty details.
      const aborted = { content: [{ type: 'text', text: 'Command aborted' }], details: {} }
      turn.handleEvent(evt({ type: 'tool_execution_end', ...bash('lost'), result: aborted, isError: true }))

      expect(finish.mock.calls).toEqual([['bg', true], ['bg-lost', true], ['lost', false]])
      expect(updates()).toEqual([
        { sessionUpdate: 'tool_call_update', toolCallId: 'bg', status: 'completed', rawOutput: backgrounded, _meta: extensionMeta({ backgrounded: true }) },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'bg-lost',
          status: 'completed',
          rawOutput: backgrounded,
          _meta: { terminal_output: { terminal_id: 'bg-lost', data: 'Running in the background as sh-1' }, ...extensionMeta({ backgrounded: true }) },
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'lost',
          status: 'failed',
          rawOutput: aborted,
          _meta: {
            terminal_output: { terminal_id: 'lost', data: 'Command aborted' },
            terminal_exit: { terminal_id: 'lost', exit_code: 1, signal: null },
          },
        },
      ])
    })
  })

  it('exposes the cached input for a running tool and diffs an edit from it at the end', async () => {
    const { turn, notify } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    const args = { path: '/a', edits: [{ oldText: 'x', newText: 'y' }] }
    turn.handleEvent(evt({ type: 'tool_execution_start', toolCallId: 'e1', toolName: 'edit', args }))
    expect(turn.announcedToolCall('e1')).toEqual({ toolName: 'edit', args })
    expect(turn.announcedToolCall('nope')).toBeUndefined()
    turn.handleEvent(evt({ type: 'tool_execution_end', toolCallId: 'e1', toolName: 'edit', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false }))
    expect(turn.announcedToolCall('e1')).toBeUndefined()

    const updates = notify.mock.calls.map((call) => call[1].update)
    expect(updates[0]).toMatchObject({ sessionUpdate: 'tool_call', toolCallId: 'e1' })
    expect(updates[1]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'e1',
      status: 'completed',
      content: [{ type: 'diff', path: '/a', oldText: 'x', newText: 'y' }],
    })
  })

  it('re-issues the abort when a cancel landed before the turn started', async () => {
    const requestAbort = vi.fn()
    const notify = vi.fn(async () => {})
    const turn = new TurnHandler({ sink: v1ClientSink({ notify } as unknown as AgentContext), sessionId: SESSION_ID, cwd: CWD, requestAbort })
    turn.cancel()
    expect(requestAbort).not.toHaveBeenCalled()
    turn.handleEvent(evt({ type: 'agent_start' }))
    expect(requestAbort).toHaveBeenCalledTimes(1)
    turn.handleEvent(evt({ type: 'agent_settled' }))
    await expect(turn.settled).resolves.toBe('cancelled')
  })

  it('abandons an in-flight turn as cancelled without waiting for Pi', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.abandon()
    await expect(turn.settled).resolves.toBe('cancelled')
  })

  it('ignores an abandon of an already-settled turn', async () => {
    const { turn } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))
    turn.abandon()
    await expect(turn.settled).resolves.toBe('end_turn')
  })

  it('emits the full content on *_end when no delta streamed for that index', async () => {
    const { turn, notify } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'message_start', message: { role: 'assistant' } }))
    turn.handleEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'whole answer' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))

    await expect(turn.settled).resolves.toBe('end_turn')
    expect(notify).toHaveBeenCalledWith(...chunkCall('agent_message_chunk', 'whole answer'))
  })

  it('clears the streamed-index set on message_start so a later index re-emits on end', async () => {
    const { turn, notify } = makeTurn()
    turn.handleEvent(evt({ type: 'agent_start' }))
    turn.handleEvent(evt({ type: 'message_start', message: { role: 'assistant' } }))
    turn.handleEvent(messageUpdate({ type: 'text_delta', contentIndex: 0, delta: 'partial' }))
    // A new assistant message restarts contentIndex at 0; the fallback must fire again.
    turn.handleEvent(evt({ type: 'message_start', message: { role: 'assistant' } }))
    turn.handleEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'second message' }))
    turn.handleEvent(evt({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }))
    turn.handleEvent(evt({ type: 'agent_settled' }))

    await expect(turn.settled).resolves.toBe('end_turn')
    expect(notify).toHaveBeenCalledWith(...chunkCall('agent_message_chunk', 'partial'))
    expect(notify).toHaveBeenCalledWith(...chunkCall('agent_message_chunk', 'second message'))
  })
})
