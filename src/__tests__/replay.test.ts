import { describe, expect, it } from 'vitest'

import { BASH_EXIT_CUSTOM_TYPE, CURSOR_ID_PREFIX, FORK_CWD_ENTRY_TYPE, PI_REDACTED_THINKING_PLACEHOLDER, PLAN_RESULT_MARKER, PLAN_TOOL, SUBAGENT_TOOL_START } from '../constants.js'
import { pendingSteps, seededTask } from '../plan/extension.js'
import type { ReplayMessage, SubagentReplay } from '../session/replay.js'
import { replayFrames, replayUpdates as replayUpdatesIn, startedSubagentIds } from '../session/replay.js'
import { extensionMeta, planUpdate, toolCallEnded } from '../turn/mappers.js'

const CWD = '/repo'
const replayUpdates = (messages: readonly ReplayMessage[]) => replayUpdatesIn(messages, CWD)

const msg = (message: Record<string, unknown>): ReplayMessage => message as unknown as ReplayMessage

const user = (content: unknown): ReplayMessage => msg({ role: 'user', content, timestamp: 1 })
const assistant = (content: unknown[]): ReplayMessage => msg({ role: 'assistant', content, timestamp: 2 })
const toolResult = (fields: Record<string, unknown>): ReplayMessage =>
  msg({ role: 'toolResult', isError: false, timestamp: 3, ...fields })

describe('replayUpdates', () => {
  it('replays a string user message as one text chunk', () => {
    expect(replayUpdates([user('hello pi')])).toEqual([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello pi' } },
    ])
  })

  it('replays user content blocks in order, mapping an image to an ACP image block', () => {
    const updates = replayUpdates([
      user([
        { type: 'text', text: 'look at this' },
        { type: 'image', data: 'YmFzZTY0', mimeType: 'image/png' },
        { type: 'text', text: 'and this' },
      ]),
    ])
    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'look at this' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'image', data: 'YmFzZTY0', mimeType: 'image/png' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'and this' } },
    ])
  })

  it('splits assistant text and thinking into message and thought chunks', () => {
    const updates = replayUpdates([
      assistant([
        { type: 'thinking', thinking: 'pondering' },
        { type: 'text', text: 'answer' },
      ]),
    ])
    expect(updates).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pondering' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
    ])
  })

  it('replays the readable part of redacted thinking and nothing for a block with none', () => {
    const updates = replayUpdates([
      assistant([
        { type: 'thinking', thinking: PI_REDACTED_THINKING_PLACEHOLDER,thinkingSignature: 'opaque', redacted: true },
        { type: 'thinking', thinking: `weighing it${PI_REDACTED_THINKING_PLACEHOLDER}`, thinkingSignature: 'opaque', redacted: true },
      ]),
    ])
    expect(updates).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'weighing it' } }])
  })

  it('announces and completes a tool call that has a stored result', () => {
    const updates = replayUpdates([
      assistant([{ type: 'toolCall', id: 't1', name: 'read', arguments: { path: '/repo/a.ts' } }]),
      toolResult({
        toolCallId: 't1',
        toolName: 'read',
        content: [{ type: 'text', text: 'file body' }],
        details: { lines: 1 },
      }),
    ])
    expect(updates).toEqual([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'read /repo/a.ts',
        name: 'read',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: '/repo/a.ts' },
        locations: [{ path: '/repo/a.ts' }],
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
        rawOutput: { content: [{ type: 'text', text: 'file body' }], details: { lines: 1 } },
        content: [{ type: 'content', content: { type: 'text', text: 'file body' } }],
      },
    ])
  })

  it('rebuilds an edit into the same diff blocks the live path produces', () => {
    const args = { path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }] }
    const result = { content: [{ type: 'text', text: 'edited' }], details: { patch: 'IGNORED' } }
    const updates = replayUpdates([
      assistant([{ type: 'toolCall', id: 't2', name: 'edit', arguments: args }]),
      toolResult({ toolCallId: 't2', toolName: 'edit', ...result }),
    ])
    expect(updates[1]).toEqual(
      toolCallEnded({ toolCallId: 't2', toolName: 'edit', result, isError: false, args, cwd: CWD }),
    )
    expect(updates[1]).toMatchObject({ content: [{ type: 'diff', path: '/repo/a.ts' }] })
  })

  it("resolves a fork's copied history against each cwd it ran in, as its cwd markers name them", () => {
    const read = (id: string): ReplayMessage[] => [
      assistant([{ type: 'toolCall', id, name: 'read', arguments: { path: 'a.ts' } }]),
      toolResult({ toolCallId: id, toolName: 'read', content: [] }),
    ]
    const marker = (from: string, to: string): ReplayMessage => msg({ role: 'custom', customType: FORK_CWD_ENTRY_TYPE, content: '', display: false, details: { from, to }, timestamp: 4 })
    const updates = replayUpdates([...read('r1'), marker('/first', '/second'), ...read('r2'), marker('/second', CWD), ...read('r3')])
    expect(updates.flatMap((update) => ('locations' in update ? update.locations : []))).toEqual([{ path: '/first/a.ts' }, { path: '/second/a.ts' }, { path: '/repo/a.ts' }])
  })

  it('replays a shell call as the same terminal entry the live turn sends', () => {
    const updates = replayUpdates([
      assistant([{ type: 'toolCall', id: 'sh', name: 'bash', arguments: { command: 'ls' } }]),
      toolResult({ toolCallId: 'sh', toolName: 'bash', content: [{ type: 'text', text: 'a.ts\n' }] }),
    ])
    expect(updates).toEqual([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'sh',
        title: 'ls',
        name: 'bash',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'ls' },
        content: [{ type: 'terminal', terminalId: 'sh' }],
        _meta: { terminal_info: { terminal_id: 'sh', cwd: CWD } },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'sh',
        status: 'completed',
        rawOutput: { content: [{ type: 'text', text: 'a.ts\n' }] },
        _meta: {
          terminal_output: { terminal_id: 'sh', data: 'a.ts\n' },
          terminal_exit: { terminal_id: 'sh', exit_code: 0, signal: null },
        },
      },
    ])
  })

  describe('a shell call whose result names its output log', () => {
    const LOG_PATH = '/sessions/s.bash/sh-1.log'
    const details = { logPath: LOG_PATH, processId: 'sh-1' }
    const history = (resultDetails: Record<string, unknown>) => [
      assistant([{ type: 'toolCall', id: 'sh', name: 'bash', arguments: { command: 'make' } }]),
      toolResult({ toolCallId: 'sh', toolName: 'bash', content: [{ type: 'text', text: 'tail only\n' }], details: resultDetails }),
    ]
    const replayWithLog = (
      resultDetails: Record<string, unknown>,
      chunks: string[] | undefined,
      background: { exits?: Map<string, number | null>; running?: Set<string>; after?: ReplayMessage[] } = {},
    ) =>
      replayUpdatesIn([...history(resultDetails), ...(background.after ?? [])], CWD, undefined, new Set(), {
        readLog: (path) => (path === LOG_PATH ? chunks : undefined),
        exits: background.exits ?? new Map(),
        running: background.running ?? new Set(),
      }).slice(1)
    const end = (resultDetails: Record<string, unknown>) => ({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'sh',
      rawOutput: { content: [{ type: 'text', text: 'tail only\n' }], details: resultDetails },
    })
    const backgrounded = { ...details, background: true }
    const backgroundedEnd = { ...end(backgrounded), status: 'completed', _meta: extensionMeta({ backgrounded: true }) }
    const snapshot = (data: string) => ({ sessionUpdate: 'tool_call_update', toolCallId: 'sh', _meta: { terminal_output: { terminal_id: 'sh', data } } })
    const exited = (exitCode: number | null) => ({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'sh',
      _meta: { terminal_exit: { terminal_id: 'sh', exit_code: exitCode, signal: null } },
    })

    it('replays the log as a snapshot and deltas, then an end with only the exit', () => {
      expect(replayWithLog(details, ['line 1\n', 'line 2\n'])).toEqual([
        { sessionUpdate: 'tool_call_update', toolCallId: 'sh', _meta: { terminal_output: { terminal_id: 'sh', data: 'line 1\n' } } },
        { sessionUpdate: 'tool_call_update', toolCallId: 'sh', _meta: { terminal_output_delta: { terminal_id: 'sh', data: 'line 2\n' } } },
        { ...end(details), status: 'completed', _meta: { terminal_exit: { terminal_id: 'sh', exit_code: 0, signal: null } } },
      ])
    })

    it('replays a backgrounded call with its flag, then the exit its entry stored, and the exit message as nothing', () => {
      const exitMessage = msg({ role: 'custom', customType: BASH_EXIT_CUSTOM_TYPE, content: 'Background command sh-1 exited', display: true, timestamp: 4 })
      expect(replayWithLog(backgrounded, [], { exits: new Map([['sh', 3]]), after: [exitMessage] })).toEqual([
        snapshot(''),
        backgroundedEnd,
        exited(3),
      ])
    })

    it('replays no exit for a backgrounded call still running, and an unknown one for a call with no exit entry', () => {
      expect(replayWithLog(backgrounded, ['up\n'], { running: new Set(['sh']) })).toEqual([snapshot('up\n'), backgroundedEnd])
      expect(replayWithLog(backgrounded, ['up\n'])).toEqual([snapshot('up\n'), backgroundedEnd, exited(null)])
    })

    it('replays a backgrounded call whose log is gone on its result text, still without an exit of its own', () => {
      expect(replayWithLog(backgrounded, undefined)).toEqual([
        { ...backgroundedEnd, _meta: { ...backgroundedEnd._meta, terminal_output: { terminal_id: 'sh', data: 'tail only\n' } } },
        exited(null),
      ])
    })

    it('replays the result text when the log is gone', () => {
      expect(replayWithLog(details, undefined)).toEqual([
        {
          ...end(details),
          status: 'completed',
          _meta: { terminal_output: { terminal_id: 'sh', data: 'tail only\n' }, terminal_exit: { terminal_id: 'sh', exit_code: 0, signal: null } },
        },
      ])
    })
  })

  it('carries usage into the replayed raw output', () => {
    const updates = replayUpdates([
      assistant([{ type: 'toolCall', id: 't3', name: 'bash', arguments: { command: 'ls' } }]),
      toolResult({
        toolCallId: 't3',
        toolName: 'bash',
        content: [{ type: 'text', text: 'a.ts' }],
        details: {},
        usage: { input: 1, output: 2 },
      }),
    ])
    expect(updates[1]).toMatchObject({
      rawOutput: {
        content: [{ type: 'text', text: 'a.ts' }],
        details: {},
        usage: { input: 1, output: 2 },
      },
    })
  })

  it('marks a stored error result failed', () => {
    const updates = replayUpdates([
      assistant([{ type: 'toolCall', id: 't4', name: 'bash', arguments: { command: 'nope' } }]),
      toolResult({
        toolCallId: 't4',
        toolName: 'bash',
        content: [{ type: 'text', text: 'command not found' }],
        isError: true,
      }),
    ])
    expect(updates[1]).toMatchObject({ status: 'failed' })
  })

  it('omits a tool call whose result the history does not hold', () => {
    const updates = replayUpdates([
      assistant([
        { type: 'text', text: 'running' },
        { type: 'toolCall', id: 'orphan', name: 'bash', arguments: { command: 'sleep 100' } },
      ]),
    ])
    expect(updates).toEqual([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'running' } }])
  })

  it("replays a running call's start without a result, still omitting a dead run's dangling call", () => {
    const updates = replayUpdatesIn(
      [
        assistant([{ type: 'toolCall', id: 'orphan', name: 'bash', arguments: { command: 'sleep 100' } }]),
        user('check a.ts instead'),
        assistant([{ type: 'toolCall', id: 'live', name: 'read', arguments: { path: '/repo/a.ts' } }]),
      ],
      CWD,
      undefined,
      new Set(['live']),
    )
    expect(updates.filter((update) => update.sessionUpdate !== 'user_message_chunk')).toEqual([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'live',
        title: 'read /repo/a.ts',
        name: 'read',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: '/repo/a.ts' },
        locations: [{ path: '/repo/a.ts' }],
      },
    ])
  })

  it('omits a result whose call is gone', () => {
    const updates = replayUpdates([
      toolResult({ toolCallId: 'lost', toolName: 'edit', content: [{ type: 'text', text: 'edited' }] }),
    ])
    expect(updates).toEqual([])
  })

  it('matches each result to its own call when results arrive out of call order', () => {
    const updates = replayUpdates([
      assistant([
        { type: 'toolCall', id: 'a', name: 'read', arguments: { path: '/repo/a.ts' } },
        { type: 'toolCall', id: 'b', name: 'read', arguments: { path: '/repo/b.ts' } },
      ]),
      toolResult({ toolCallId: 'b', toolName: 'read', content: [{ type: 'text', text: 'b body' }] }),
      toolResult({ toolCallId: 'a', toolName: 'read', content: [{ type: 'text', text: 'a body' }] }),
    ])
    expect(updates.map((update) => [update.sessionUpdate, 'toolCallId' in update ? update.toolCallId : null])).toEqual([
      ['tool_call', 'a'],
      ['tool_call', 'b'],
      ['tool_call_update', 'b'],
      ['tool_call_update', 'a'],
    ])
    expect(updates[0]).toMatchObject({ rawInput: { path: '/repo/a.ts' } })
    expect(updates[1]).toMatchObject({ rawInput: { path: '/repo/b.ts' } })
  })

  it('preserves transcript order across roles', () => {
    const updates = replayUpdates([
      user('first'),
      assistant([{ type: 'text', text: 'second' }]),
      user('third'),
      assistant([{ type: 'thinking', thinking: 'fourth' }]),
    ])
    expect(updates.map((update) => update.sessionUpdate)).toEqual([
      'user_message_chunk',
      'agent_message_chunk',
      'user_message_chunk',
      'agent_thought_chunk',
    ])
  })

  it('skips the Pi-only history roles', () => {
    const updates = replayUpdates([
      msg({ role: 'system', content: 'You are Pi.', timestamp: 0 }),
      msg({ role: 'bashExecution', command: 'ls', output: 'a.ts', exitCode: 0, cancelled: false, truncated: false, timestamp: 1 }),
      msg({ role: 'custom', customType: 'note', content: 'injected', display: true, timestamp: 2 }),
      msg({ role: 'branchSummary', summary: 'branched', fromId: 'sess-0', timestamp: 3 }),
      msg({ role: 'compactionSummary', summary: 'compacted', tokensBefore: 100, timestamp: 4 }),
    ])
    expect(updates).toEqual([])
  })

  it('returns nothing for an empty history', () => {
    expect(replayUpdates([])).toEqual([])
  })
})

describe('replayUpdates for a client that handles cursors', () => {
  /** `userEntries` pairs each stored user message with its Pi entry id. */
  function replayWithIds(messages: readonly ReplayMessage[], userEntries: ReadonlyMap<ReplayMessage, string>) {
    let minted = 0
    return replayUpdatesIn(messages, CWD, {
      userEntryId: (message) => userEntries.get(message),
      mintMessageId: () => `msg-${++minted}`,
    })
  }

  const cursorBefore = (entryId: string) => ({
    sessionUpdate: 'cursor_update',
    cursorId: `${CURSOR_ID_PREFIX}${entryId}`,
    capabilities: { fork: {} },
    anchor: { type: 'user_message', messageId: entryId, position: 'before' },
  })

  it('ids user chunks by their Pi entry, follows each user message with its cursor, and mints agent ids', () => {
    const first = user([
      { type: 'text', text: 'look at this' },
      { type: 'image', data: 'YmFzZTY0', mimeType: 'image/png' },
    ])
    const second = user('again')
    const updates = replayWithIds(
      [
        first,
        assistant([
          { type: 'thinking', thinking: 'pondering' },
          { type: 'text', text: 'answer' },
        ]),
        second,
        assistant([{ type: 'text', text: 'done' }]),
      ],
      new Map([
        [first, 'u1'],
        [second, 'u2'],
      ]),
    )

    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'look at this' }, messageId: 'u1' },
      { sessionUpdate: 'user_message_chunk', content: { type: 'image', data: 'YmFzZTY0', mimeType: 'image/png' }, messageId: 'u1' },
      cursorBefore('u1'),
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pondering' }, messageId: 'msg-1' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' }, messageId: 'msg-2' },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'again' }, messageId: 'u2' },
      cursorBefore('u2'),
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' }, messageId: 'msg-3' },
    ])
  })

  it('sends a user message no entry stores exactly without an id or a cursor', () => {
    const stored = user('kept')
    const updates = replayWithIds([user('rewritten by a context edit'), stored], new Map([[stored, 'u2']]))

    expect(updates).toEqual([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'rewritten by a context edit' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'kept' }, messageId: 'u2' },
      cursorBefore('u2'),
    ])
  })
})

describe('subagent replay', () => {
  const noShell = { readLog: () => undefined, exits: new Map(), running: new Set<string>() }
  const startCall = (id: string) => assistant([{ type: 'toolCall', id, name: SUBAGENT_TOOL_START, arguments: { task: 'Find the call sites', title: 'Call sites' } }])
  const startResult = (toolCallId: string, subagentId: string) =>
    toolResult({ toolCallId, toolName: SUBAGENT_TOOL_START, content: [], details: { subagentId, title: 'Call sites' } })

  it('takes no subagent from a start result whose call fell before the compaction cut', () => {
    expect(startedSubagentIds([startResult('tc-old', 'sub-0'), startCall('tc-s'), startResult('tc-s', 'sub-1')])).toEqual(['sub-1'])
  })

  it("replays a live subagent's running tool call only for a caller that asks for running calls", () => {
    let minted = 0
    const subagents: SubagentReplay = {
      sessionId: 'main',
      owned: new Map([
        ['sub-1', { title: 'Call sites', messages: [user('Find the call sites'), assistant([{ type: 'toolCall', id: 'tc-bash', name: 'bash', arguments: { command: 'ls' } }])], runningToolCallIds: new Set(['tc-bash']), shell: noShell }],
      ]),
      mintMessageId: () => `m${++minted}`,
      chunkMessageIds: false,
      release: () => undefined,
    }
    const subagentToolCalls = (running?: ReadonlySet<string>) =>
      replayFrames([startCall('tc-s'), startResult('tc-s', 'sub-1')], CWD, subagents, undefined, running).flatMap(({ sessionId, update }) =>
        sessionId === 'sub-1' && update.sessionUpdate === 'tool_call' ? [update.toolCallId] : [],
      )

    expect(subagentToolCalls(new Set())).toEqual(['tc-bash'])
    expect(subagentToolCalls()).toEqual([])
  })

  it("replays a subagent's shell calls from its own logs and exits on the subagent's id", () => {
    const details = { logPath: '/subagents/sub-1.bash/sh-1.log', processId: 'sh-1' }
    const backgrounded = { logPath: '/subagents/sub-1.bash/sh-2.log', processId: 'sh-2', background: true }
    const subagents: SubagentReplay = {
      sessionId: 'main',
      owned: new Map([
        [
          'sub-1',
          {
            title: 'Call sites',
            messages: [
              assistant([
                { type: 'toolCall', id: 'tc-bash', name: 'bash', arguments: { command: 'make' } },
                { type: 'toolCall', id: 'tc-serve', name: 'bash', arguments: { command: 'serve' } },
              ]),
              toolResult({ toolCallId: 'tc-bash', toolName: 'bash', content: [{ type: 'text', text: 'built\n' }], details }),
              toolResult({ toolCallId: 'tc-serve', toolName: 'bash', content: [{ type: 'text', text: 'Running in the background as sh-2' }], details: backgrounded }),
            ],
            runningToolCallIds: new Set(),
            shell: { readLog: (path: string) => (path === details.logPath ? ['built\n'] : path === backgrounded.logPath ? ['up\n'] : undefined), exits: new Map([['tc-serve', 2]]), running: new Set() },
          },
        ],
      ]),
      mintMessageId: () => 'm',
      chunkMessageIds: false,
      release: () => undefined,
    }
    const frames = replayFrames([startCall('tc-s'), startResult('tc-s', 'sub-1')], CWD, subagents, undefined, undefined, noShell)
    const terminal = (id: string, meta: Record<string, unknown>) => ({ sessionId: 'sub-1', update: { sessionUpdate: 'tool_call_update', toolCallId: id, _meta: meta } })

    expect(frames.filter(({ update }) => update.sessionUpdate === 'tool_call_update' && update.toolCallId !== 'tc-s')).toEqual([
      terminal('tc-bash', { terminal_output: { terminal_id: 'tc-bash', data: 'built\n' } }),
      { sessionId: 'sub-1', update: expect.objectContaining({ status: 'completed', _meta: { terminal_exit: { terminal_id: 'tc-bash', exit_code: 0, signal: null } } }) },
      terminal('tc-serve', { terminal_output: { terminal_id: 'tc-serve', data: 'up\n' } }),
      { sessionId: 'sub-1', update: expect.objectContaining({ status: 'completed', _meta: extensionMeta({ backgrounded: true }) }) },
      terminal('tc-serve', { terminal_exit: { terminal_id: 'tc-serve', exit_code: 2, signal: null } }),
    ])
  })

  describe('a subagent started with steps', () => {
    const steps = ['Search for parseConfig', 'Read each caller']
    const done = steps.map((content) => ({ content, status: 'completed' as const }))
    const start = assistant([{ type: 'toolCall', id: 'tc-s', name: SUBAGENT_TOOL_START, arguments: { task: 'Find the call sites', title: 'Call sites', steps } }])

    /** The main session's frames and the subagent's own, for a subagent whose first task was `task`. */
    function replayed(task: string, startDetails: Record<string, unknown>, messages: readonly ReplayMessage[]) {
      const subagents: SubagentReplay = {
        sessionId: 'main',
        owned: new Map([['sub-1', { title: 'Call sites', messages: [user(task), ...messages], runningToolCallIds: new Set(), shell: noShell }]]),
        mintMessageId: () => 'm',
        chunkMessageIds: false,
        release: () => undefined,
      }
      const result = toolResult({ toolCallId: 'tc-s', toolName: SUBAGENT_TOOL_START, content: [], details: { subagentId: 'sub-1', title: 'Call sites', ...startDetails } })
      const frames = replayFrames([start, result], CWD, subagents)
      return {
        sent: frames.find(({ update }) => update.sessionUpdate === 'session_message')?.update,
        own: frames.filter(({ sessionId }) => sessionId === 'sub-1').map(({ update }) => update),
      }
    }

    it('replays on its task listing them, then its pending plan, then the plan its own call set, when they seeded its plan', () => {
      const task = seededTask('Find the call sites', steps)
      const { sent, own } = replayed(task, { steps }, [
        assistant([{ type: 'toolCall', id: 'tc-plan', name: PLAN_TOOL, arguments: { entries: done } }]),
        toolResult({ toolCallId: 'tc-plan', toolName: PLAN_TOOL, content: [], details: { [PLAN_RESULT_MARKER]: true, entries: done } }),
      ])
      expect(own).toEqual([
        expect.objectContaining({ sessionUpdate: 'session_message', content: [{ type: 'text', text: task }] }),
        planUpdate(pendingSteps(steps)),
        planUpdate(done),
      ])
      expect(sent).toMatchObject({ content: [{ type: 'text', text: task }] })
    })

    it('replays on its plain task with no plan when the plan tool was off and its result records none', () => {
      const { sent, own } = replayed('Find the call sites', {}, [])
      expect(own).toEqual([expect.objectContaining({ sessionUpdate: 'session_message', content: [{ type: 'text', text: 'Find the call sites' }] })])
      expect(sent).toMatchObject({ content: [{ type: 'text', text: 'Find the call sites' }] })
    })
  })
})

describe('plan tool replay', () => {
  it("replays the adapter's plan tool call as the plan it set, and a failed or another extension's update_plan as an ordinary tool call", () => {
    const entries = [{ content: 'Fix the parser', status: 'in_progress' as const }]
    const updates = replayUpdates([
      assistant([
        { type: 'toolCall', id: 'tc-plan', name: PLAN_TOOL, arguments: { entries } },
        { type: 'toolCall', id: 'tc-bad', name: PLAN_TOOL, arguments: { entries: 'none' } },
        { type: 'toolCall', id: 'tc-other', name: PLAN_TOOL, arguments: { entries } },
      ]),
      toolResult({ toolCallId: 'tc-plan', toolName: PLAN_TOOL, content: [], details: { [PLAN_RESULT_MARKER]: true, entries } }),
      toolResult({ toolCallId: 'tc-bad', toolName: PLAN_TOOL, content: [{ type: 'text', text: 'Validation failed' }], isError: true }),
      toolResult({ toolCallId: 'tc-other', toolName: PLAN_TOOL, content: [{ type: 'text', text: 'Saved.' }], details: { entries } }),
    ])
    expect(updates).toEqual([
      expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'tc-bad' }),
      expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'tc-other' }),
      planUpdate(entries),
      expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-bad', status: 'failed' }),
      expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-other', status: 'completed' }),
    ])
  })
})
