import { homedir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  configOptionUpdate,
  sessionInfoUpdate,
  shellProgress,
  toolCallEnded,
  toolCallProgress,
  toolCallStarted,
  toolTitle,
  turnUsage,
  usageUpdate,
} from '../turn/mappers.js'

const CWD = '/repo'

describe('tool call mappers', () => {
  it('announces a path tool as an in_progress tool_call with a location', () => {
    expect(toolCallStarted({ toolCallId: 't1', toolName: 'read', args: { path: '/repo/a.ts' } }, CWD)).toEqual({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'read /repo/a.ts',
      name: 'read',
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: '/repo/a.ts' },
      locations: [{ path: '/repo/a.ts' }],
    })
  })

  it('announces a shell call as a terminal entry titled by the verbatim command', () => {
    expect(toolCallStarted({ toolCallId: 't2', toolName: 'bash', args: { command: 'echo hi\nsecond' } }, CWD)).toEqual({
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      title: 'echo hi\nsecond',
      name: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'echo hi\nsecond' },
      content: [{ type: 'terminal', terminalId: 't2' }],
      _meta: { terminal_info: { terminal_id: 't2', cwd: CWD } },
    })
  })

  it('gives no terminal entry to a non-shell tool that happens to take a command', () => {
    const update = toolCallStarted({ toolCallId: 't2b', toolName: 'mcp_run', args: { command: 'x\ny' } }, CWD)
    expect(update).toMatchObject({ title: 'mcp_run: x', kind: 'other' })
    expect(update).not.toHaveProperty('content')
    expect(update).not.toHaveProperty('_meta')
  })

  it('titles a shell call by its tool name when the input has no command string', () => {
    expect(toolTitle('bash', {})).toBe('bash')
  })

  it("names the tool_call by Pi's tool name verbatim", () => {
    const update = toolCallStarted({ toolCallId: 'n1', toolName: 'mcp__docs__search_pages', args: { query: 'x' } }, CWD)
    expect(update).toMatchObject({ sessionUpdate: 'tool_call', name: 'mcp__docs__search_pages', kind: 'other' })
  })

  it("names a shell tool_call by Pi's shell tool name alongside its terminal entry", () => {
    const update = toolCallStarted({ toolCallId: 'n2', toolName: 'powershell', args: { command: 'dir' } }, CWD)
    expect(update).toMatchObject({ name: 'powershell', title: 'dir', content: [{ type: 'terminal', terminalId: 'n2' }] })
  })

  it('leaves the name off the end update, so the one from the tool_call stands', () => {
    const result = { content: [{ type: 'text', text: 'done' }] }
    expect(toolCallEnded({ toolCallId: 'n3', toolName: 'read', result, isError: false, args: {}, cwd: CWD })).not.toHaveProperty('name')
    expect(toolCallEnded({ toolCallId: 'n4', toolName: 'bash', result, isError: false, args: {}, cwd: CWD })).not.toHaveProperty('name')
  })

  it('maps an unknown tool to kind other', () => {
    expect(toolCallStarted({ toolCallId: 't3', toolName: 'mytool', args: {} }, CWD)).toMatchObject({ kind: 'other' })
  })

  it('emits partial content as a tool_call_update, and nothing when empty', () => {
    expect(toolCallProgress('t2', { content: [{ type: 'text', text: 'partial out' }] })).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't2',
      content: [{ type: 'content', content: { type: 'text', text: 'partial out' } }],
    })
    expect(toolCallProgress('t2', { content: [] })).toBeUndefined()
    expect(toolCallProgress('t2', undefined)).toBeUndefined()
  })

  it('completes a tool with its result text and raw output', () => {
    expect(
      toolCallEnded({ toolCallId: 't2', toolName: 'read', result: { content: [{ type: 'text', text: 'done' }] }, isError: false, args: { path: 'x' }, cwd: CWD }),
    ).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't2',
      status: 'completed',
      rawOutput: { content: [{ type: 'text', text: 'done' }] },
      content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
    })
  })

  it('marks an errored tool failed', () => {
    expect(
      toolCallEnded({ toolCallId: 't4', toolName: 'read', result: { content: [] }, isError: true, args: {}, cwd: CWD }),
    ).toMatchObject({ status: 'failed' })
  })

  it('renders an edit as one diff block per edit entry, from the cached input, at the absolute path', () => {
    const update = toolCallEnded({
      toolCallId: 't5',
      toolName: 'edit',
      result: { content: [{ type: 'text', text: 'edited' }], details: { patch: 'IGNORED' } },
      isError: false,
      args: { path: 'src/a.ts', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] },
      cwd: CWD,
    })
    expect(update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't5',
      status: 'completed',
      content: [
        { type: 'diff', path: '/repo/src/a.ts', oldText: 'a', newText: 'b' },
        { type: 'diff', path: '/repo/src/a.ts', oldText: 'c', newText: 'd' },
      ],
    })
  })

  it('reads the edit forms Pi accepts before preparing them: JSON text, a single object, and top-level fields last', () => {
    const ended = (args: Record<string, unknown>): unknown =>
      toolCallEnded({ toolCallId: 't6', toolName: 'edit', result: { content: [] }, isError: false, args: { path: 'a.ts', ...args }, cwd: CWD })
    const diffs = (...pairs: [string, string][]): object => ({ content: pairs.map(([oldText, newText]) => ({ type: 'diff', path: '/repo/a.ts', oldText, newText })) })
    expect(ended({ edits: '[{"oldText":"a","newText":"b"}]' })).toMatchObject(diffs(['a', 'b']))
    expect(ended({ edits: { oldText: 'a', newText: 'b' } })).toMatchObject(diffs(['a', 'b']))
    expect(ended({ edits: [{ oldText: 'a', newText: 'b' }], oldText: 'c', newText: 'd' })).toMatchObject(diffs(['a', 'b'], ['c', 'd']))
  })

  it("locates a path argument where Pi's tools resolve it, keeping the title verbatim", () => {
    const located = (path: string): unknown => toolCallStarted({ toolCallId: 'p1', toolName: 'read', args: { path } }, CWD)
    expect(located('../b.ts')).toMatchObject({ title: 'read ../b.ts', locations: [{ path: '/b.ts' }] })
    expect(located('@~/notes.md')).toMatchObject({ locations: [{ path: join(homedir(), 'notes.md') }] })
    expect(located('my file.ts')).toMatchObject({ locations: [{ path: '/repo/my file.ts' }] })
    // Pi fails a call on a file URL with a host, so it names no file.
    expect(located('file://src/a.ts')).not.toHaveProperty('locations')
  })
})

describe('subagent tool session references', () => {
  const everyone = (): boolean => true
  const ended = (
    toolName: string,
    details: unknown,
    options: { isError?: boolean; sessionReferences?: ((sessionId: string) => boolean) | undefined } = { sessionReferences: everyone },
  ): unknown =>
    (toolCallEnded({
      toolCallId: 'ts',
      toolName,
      result: { content: [{ type: 'text', text: 'reply' }], details },
      isError: options.isError ?? false,
      args: {},
      cwd: CWD,
      sessionReferences: options.sessionReferences,
    }) as { content?: unknown }).content
  const text = { type: 'content', content: { type: 'text', text: 'reply' } }
  const finish = { subagentId: 'sub-1', title: 'Call sites', outcome: 'end_turn', text: 'done' }

  it.each([
    ['start_subagent', { subagentId: 'sub-1', title: 'Call sites' }, ['sub-1']],
    ['message_subagent', { subagentId: 'sub-1', title: 'Call sites', delivery: 'prompted' }, ['sub-1']],
    ['wait_subagent', finish, ['sub-1']],
    ['wait_subagent', { subagents: [{ subagentId: 'sub-1', title: 'Call sites', secondsRunning: 30, activity: '' }] }, []],
    ['list_subagents', { subagents: [{ subagentId: 'sub-1', state: 'running' }, { subagentId: 'sub-2', state: 'running' }] }, ['sub-1', 'sub-2']],
    ['read', { subagentId: 'sub-1' }, []],
  ])('%s with %j names %j after its text', (toolName, details, sessionIds) => {
    expect(ended(toolName, details)).toEqual([text, ...sessionIds.map((sessionId) => ({ type: 'session', sessionId }))])
  })

  it('names none for a failed call or a client that takes no subagent sessions, and only the referable ones of a list', () => {
    expect(ended('start_subagent', { subagentId: 'sub-1' }, { isError: true, sessionReferences: everyone })).toEqual([text])
    expect(ended('start_subagent', { subagentId: 'sub-1' }, { sessionReferences: undefined })).toEqual([text])
    const listed = { subagents: [{ subagentId: 'sub-1' }, { subagentId: 'sub-stored' }] }
    expect(ended('list_subagents', listed, { sessionReferences: (sessionId) => sessionId === 'sub-1' })).toEqual([text, { type: 'session', sessionId: 'sub-1' }])
  })
})

describe('shell tool terminal mappers', () => {
  const ANSI_OUT = '[32mok[0m\n'
  const partial = (text: string) => ({ content: [{ type: 'text', text }] })

  it('streams the new tail of a cumulative snapshot as terminal_output_delta, ANSI intact', () => {
    const first = shellProgress('t1', partial(ANSI_OUT), '')
    expect(first.update).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      _meta: { terminal_output_delta: { terminal_id: 't1', data: ANSI_OUT } },
    })
    expect(first.text).toBe(ANSI_OUT)
    const second = shellProgress('t1', partial(`${ANSI_OUT}more\n`), first.text)
    expect(second.update).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      _meta: { terminal_output_delta: { terminal_id: 't1', data: 'more\n' } },
    })
    expect(second.text).toBe(`${ANSI_OUT}more\n`)
  })

  it('sends nothing for an empty or unchanged partial', () => {
    expect(shellProgress('t1', { content: [] }, '').update).toBeUndefined()
    expect(shellProgress('t1', undefined, '').update).toBeUndefined()
    expect(shellProgress('t1', partial('same'), 'same')).toEqual({ update: undefined, text: 'same' })
  })

  it('falls back to a terminal_output replace once the snapshot no longer extends the last one', () => {
    const progress = shellProgress('t1', partial('line3\nline4\n'), 'line1\nline2\nline3\n')
    expect(progress.update).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      _meta: { terminal_output: { terminal_id: 't1', data: 'line3\nline4\n' } },
    })
  })

  it('never puts a text content block on a shell progress update', () => {
    expect(shellProgress('t1', partial('out'), '').update).not.toHaveProperty('content')
  })

  it('ends a successful shell call with the output snapshot and exit 0, no content', () => {
    const result = { content: [{ type: 'text', text: ANSI_OUT }], details: undefined }
    const update = toolCallEnded({ toolCallId: 't1', toolName: 'bash', result, isError: false, args: { command: 'ls' }, cwd: CWD })
    expect(update).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      rawOutput: result,
      _meta: {
        terminal_output: { terminal_id: 't1', data: ANSI_OUT },
        terminal_exit: { terminal_id: 't1', exit_code: 0, signal: null },
      },
    })
    expect(update).not.toHaveProperty('content')
  })

  it('parses a nonzero exit from the status line Pi appends, drops it from the data, and fails the call', () => {
    const result = { content: [{ type: 'text', text: 'boom\n\nCommand exited with code 127' }] }
    expect(toolCallEnded({ toolCallId: 't2', toolName: 'bash', result, isError: true, args: {}, cwd: CWD })).toMatchObject({
      status: 'failed',
      _meta: {
        terminal_output: { terminal_id: 't2', data: 'boom' },
        terminal_exit: { terminal_id: 't2', exit_code: 127, signal: null },
      },
    })
  })

  it('reports exit 1 for a failure with no status line (denied, aborted, timed out)', () => {
    const result = { content: [{ type: 'text', text: 'Denied by the ACP client' }] }
    expect(toolCallEnded({ toolCallId: 't3', toolName: 'bash', result, isError: true, args: {}, cwd: CWD })).toMatchObject({
      status: 'failed',
      _meta: {
        terminal_output: { terminal_id: 't3', data: 'Denied by the ACP client' },
        terminal_exit: { terminal_id: 't3', exit_code: 1, signal: null },
      },
    })
  })

  it("sends empty data for Pi's empty-output placeholder, on success and on a nonzero exit", () => {
    const ok = { content: [{ type: 'text', text: '(no output)' }] }
    expect(toolCallEnded({ toolCallId: 't5', toolName: 'bash', result: ok, isError: false, args: {}, cwd: CWD })).toMatchObject({
      status: 'completed',
      _meta: { terminal_output: { terminal_id: 't5', data: '' }, terminal_exit: { terminal_id: 't5', exit_code: 0, signal: null } },
    })
    const failed = { content: [{ type: 'text', text: '(no output)\n\nCommand exited with code 3' }] }
    expect(toolCallEnded({ toolCallId: 't6', toolName: 'bash', result: failed, isError: true, args: {}, cwd: CWD })).toMatchObject({
      status: 'failed',
      _meta: { terminal_output: { terminal_id: 't6', data: '' }, terminal_exit: { terminal_id: 't6', exit_code: 3, signal: null } },
    })
  })

  it('keeps a truncation notice in the data and still parses the exit after it', () => {
    const text = 'tail\n\n[Showing lines 5-9 of 9. Full output: /tmp/x]\n\nCommand exited with code 4'
    expect(toolCallEnded({ toolCallId: 't7', toolName: 'bash', result: { content: [{ type: 'text', text }] }, isError: true, args: {}, cwd: CWD })).toMatchObject({
      _meta: {
        terminal_output: { terminal_id: 't7', data: 'tail\n\n[Showing lines 5-9 of 9. Full output: /tmp/x]' },
        terminal_exit: { terminal_id: 't7', exit_code: 4, signal: null },
      },
    })
  })

  it("treats the status line in a successful command's own output as data, not an exit", () => {
    const text = 'done\n\nCommand exited with code 3'
    expect(toolCallEnded({ toolCallId: 't8', toolName: 'bash', result: { content: [{ type: 'text', text }] }, isError: false, args: {}, cwd: CWD })).toMatchObject({
      status: 'completed',
      _meta: {
        terminal_output: { terminal_id: 't8', data: text },
        terminal_exit: { terminal_id: 't8', exit_code: 0, signal: null },
      },
    })
  })

  it('still sends terminal_exit when the result carries no output', () => {
    const update = toolCallEnded({ toolCallId: 't4', toolName: 'powershell', result: { content: [] }, isError: false, args: {}, cwd: CWD })
    expect(update).toMatchObject({
      status: 'completed',
      _meta: {
        terminal_output: { terminal_id: 't4', data: '' },
        terminal_exit: { terminal_id: 't4', exit_code: 0, signal: null },
      },
    })
    expect(update).not.toHaveProperty('content')
  })
})

describe('usage and session mappers', () => {
  it('builds a usage_update with an amount+currency cost', () => {
    expect(usageUpdate(1200, 200_000, 0.42)).toEqual({
      sessionUpdate: 'usage_update',
      used: 1200,
      size: 200_000,
      cost: { amount: 0.42, currency: 'USD' },
    })
    expect(usageUpdate(1200, 200_000, 0.42)).not.toHaveProperty('_meta')
  })

  it("carries the turn's own cost under both extension namespaces", () => {
    expect(usageUpdate(1200, 200_000, 0.42, 0.07)).toMatchObject({
      cost: { amount: 0.42, currency: 'USD' },
      _meta: { runtime: { turnCost: { amount: 0.07, currency: 'USD' } }, acpStack: { turnCost: { amount: 0.07, currency: 'USD' } } },
    })
  })

  it("reports the turn's share of Pi's session totals, field by field", () => {
    const before = { input: 300, output: 40, cacheRead: 5_000, cacheWrite: 700, total: 6_040 }
    const after = { input: 350, output: 95, cacheRead: 11_000, cacheWrite: 900, total: 12_345 }
    expect(turnUsage(before, after)).toEqual({
      inputTokens: 50,
      outputTokens: 55,
      cachedReadTokens: 6_000,
      cachedWriteTokens: 200,
      totalTokens: 6_305,
    })
  })

  it('sends both cache fields at zero and never a thought count', () => {
    const before = { input: 10, output: 2, cacheRead: 30, cacheWrite: 4, total: 46 }
    const usage = turnUsage(before, { ...before, input: 20, output: 5, total: 59 })
    expect(usage).toHaveProperty('cachedReadTokens', 0)
    expect(usage).toHaveProperty('cachedWriteTokens', 0)
    expect(usage).not.toHaveProperty('thoughtTokens')
  })

  it('builds session_info_update and config_option_update', () => {
    expect(sessionInfoUpdate('My Session')).toEqual({ sessionUpdate: 'session_info_update', title: 'My Session' })
    expect(configOptionUpdate([])).toEqual({ sessionUpdate: 'config_option_update', configOptions: [] })
  })
})
