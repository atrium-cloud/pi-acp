import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'

import { BUILTIN_COMMANDS, ZED_TERMINAL_META_KEYS } from '../constants.js'
import { buildPermissionOptions } from '../permissions/gate.js'
import { type ReplayMessage, replayUpdates } from '../session/replay.js'
import { buildConfigOptions } from '../turn/configOptions.js'
import { forkCursorUpdate } from '../turn/cursors.js'
import {
  extensionMeta,
  configOptionUpdate,
  sessionInfoUpdate,
  shellProgress,
  terminalChunk,
  terminalExited,
  terminalSnapshot,
  toolCallEnded,
  toolCallStarted,
  toolKind,
  toolTitle,
  usageUpdate,
} from '../turn/mappers.js'
import { toV1PermissionResponse, toV2PermissionRequest, toV2Replay, toV2Updates } from '../turn/v2Mappers.js'

const CWD = '/repo'
const KNOWN_GUARDS = Object.entries(acpV2.SessionUpdate).filter(([name]) => name !== 'isCustom')

/** Translates and checks each result against the SDK's v2 guards, plus what they
 * accept but v2 forbids here: a v1 tag, a v1 diff, the Zed terminal keys. */
function translateAll(update: SessionUpdate): acpV2.SessionUpdate[] {
  const translated = toV2Updates(update)
  for (const frame of translated) {
    expect(KNOWN_GUARDS.some(([, guard]) => guard(frame))).toBe(true)
    expect(frame.sessionUpdate).not.toBe('tool_call')
    if (acpV2.SessionUpdate.isAgentMessageChunk(frame) || acpV2.SessionUpdate.isAgentThoughtChunk(frame)) {
      expect(frame.messageId).not.toBe('')
    }
    if (acpV2.SessionUpdate.isToolCallUpdate(frame)) {
      for (const item of frame.content ?? []) {
        expect(item).not.toHaveProperty('path')
        expect(item).not.toHaveProperty('oldText')
      }
      for (const key of ZED_TERMINAL_META_KEYS) expect(frame._meta ?? {}).not.toHaveProperty(key)
    }
  }
  return translated
}

function translate(update: SessionUpdate): acpV2.SessionUpdate {
  const [translated, ...rest] = translateAll(update)
  expect(rest).toEqual([])
  if (translated === undefined) throw new Error('the update translated to nothing')
  return translated
}

const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64')

// An edit as Pi's edit tool reports it, its patch from Pi's own `generateEditDiff`.
const EDIT_ARGS = { path: 'src/a.ts', edits: [{ oldText: 'a = 1', newText: 'a = 10' }, { oldText: 'c = 3', newText: 'c = 30' }] }
const PI_HUNKS = '@@ -1,3 +1,3 @@\n-export const a = 1\n+export const a = 10\n export const b = 2\n-export const c = 3\n+export const c = 30\n'
const EDIT_RESULT = {
  content: [{ type: 'text', text: 'Successfully replaced 2 block(s) in src/a.ts.' }],
  details: {
    diff: '-1 export const a = 1\n+1 export const a = 10\n 2 export const b = 2\n-3 export const c = 3\n+3 export const c = 30',
    patch: `--- src/a.ts\n+++ src/a.ts\n${PI_HUNKS}`,
    firstChangedLine: 1,
  },
}
const EDIT_DIFF: acpV2.ToolCallContent = {
  type: 'diff',
  changes: [{ operation: 'modify', path: '/repo/src/a.ts', fileType: 'text' }],
  patch: {
    format: 'git_patch',
    text: `diff --git /repo/src/a.ts /repo/src/a.ts\n--- /repo/src/a.ts\n+++ /repo/src/a.ts\n${PI_HUNKS}`,
  },
}

describe('toV2Updates tool calls', () => {
  it('turns a read tool_call into the tool_call_update that creates it, and keeps its text result', () => {
    const args = { path: '/repo/a.ts' }
    expect(translate(toolCallStarted({ toolCallId: 'r1', toolName: 'read', args }, CWD))).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'r1',
      title: 'read /repo/a.ts',
      name: 'read',
      kind: 'read',
      status: 'in_progress',
      rawInput: args,
      locations: [{ path: '/repo/a.ts' }],
    })
    const result = { content: [{ type: 'text', text: 'body' }] }
    expect(translate(toolCallEnded({ toolCallId: 'r1', toolName: 'read', result, isError: false, args, cwd: CWD }))).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'r1',
      status: 'completed',
      rawOutput: result,
      content: [{ type: 'content', content: { type: 'text', text: 'body' } }],
    })
  })

  it("sends an edit as one diff of its file, with Pi's hunks under a Git header naming the absolute path", () => {
    const ended = toolCallEnded({ toolCallId: 'e1', toolName: 'edit', result: EDIT_RESULT, isError: false, args: EDIT_ARGS, cwd: CWD })
    expect(ended).toMatchObject({ content: [{ type: 'diff' }, { type: 'diff' }] })
    const translated = translate(ended)
    expect(translated).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'e1',
      status: 'completed',
      rawOutput: EDIT_RESULT,
      content: [EDIT_DIFF],
    })
    expect(acpV2.ToolCallContent.isDiff(EDIT_DIFF) && EDIT_DIFF.changes.every(acpV2.DiffChange.isModify)).toBe(true)
    // Some models send `edits` as JSON text, which Pi parses after reporting the call.
    const encoded = { ...EDIT_ARGS, edits: JSON.stringify(EDIT_ARGS.edits) }
    expect(translate(toolCallEnded({ toolCallId: 'e1', toolName: 'edit', result: EDIT_RESULT, isError: false, args: encoded, cwd: CWD }))).toEqual(translated)
  })

  it('quotes a path with unusual characters as Git does, leaving the changes path as is', () => {
    const path = '/repo/a b\té"q.ts'
    const quoted = '"/repo/a b\\t\\303\\251\\"q.ts"'
    const result = { ...EDIT_RESULT, details: { ...EDIT_RESULT.details, patch: `--- ${path}\n+++ ${path}\n${PI_HUNKS}` } }
    const translated = translate(toolCallEnded({ toolCallId: 'e2', toolName: 'edit', result, isError: false, args: { ...EDIT_ARGS, path }, cwd: CWD }))
    expect(translated).toMatchObject({
      content: [{ changes: [{ path }], patch: { text: `diff --git ${quoted} ${quoted}\n--- ${quoted}\n+++ ${quoted}\n${PI_HUNKS}` } }],
    })
  })

  it("sends no diff for an edit result without Pi's patch, omitting the emptied content rather than clearing", () => {
    const result = { content: [{ type: 'text', text: 'edited' }] }
    const ended = toolCallEnded({ toolCallId: 'e3', toolName: 'edit', result, isError: false, args: EDIT_ARGS, cwd: CWD })
    expect(ended).toMatchObject({ content: [{ type: 'diff' }, { type: 'diff' }] })
    expect(translate(ended)).toEqual({ sessionUpdate: 'tool_call_update', toolCallId: 'e3', status: 'completed', rawOutput: result })
  })

  it("announces a shell call's terminal ahead of the tool call, then sends its output and exit as terminal updates", () => {
    expect(translateAll(toolCallStarted({ toolCallId: 's1', toolName: 'bash', args: { command: 'ls' } }, CWD))).toEqual([
      { sessionUpdate: 'terminal_update', terminalId: 's1', command: 'ls', cwd: CWD },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 's1',
        title: 'ls',
        name: 'bash',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'ls' },
        content: [{ type: 'terminal', terminalId: 's1' }],
      },
    ])

    const delta = shellProgress('s1', { content: [{ type: 'text', text: 'a\né' }] }, 'a')
    const replace = shellProgress('s1', { content: [{ type: 'text', text: 'c' }] }, 'a')
    expect(delta.update && translateAll(delta.update)).toEqual([{ sessionUpdate: 'terminal_output_chunk', terminalId: 's1', data: base64('\né') }])
    expect(replace.update && translateAll(replace.update)).toEqual([{ sessionUpdate: 'terminal_update', terminalId: 's1', output: { data: base64('c') } }])

    const result = { content: [{ type: 'text', text: 'out\n\nCommand exited with code 2' }] }
    expect(translateAll(toolCallEnded({ toolCallId: 's1', toolName: 'bash', result, isError: true, args: {}, cwd: CWD }))).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'failed', rawOutput: result },
      { sessionUpdate: 'terminal_update', terminalId: 's1', output: { data: base64('out') }, exitStatus: { exitCode: 2 }, capabilities: null },
    ])
  })

  it('makes a backgrounded terminal cancellable until its exit, keeping the flag on the tool call', () => {
    const result = { content: [{ type: 'text', text: 'Running in the background as sh-1' }], details: { logPath: '/l', processId: 'sh-1', background: true } }
    expect(translateAll(toolCallEnded({ toolCallId: 's2', toolName: 'bash', result, isError: false, args: {}, cwd: CWD, logStreamed: true }))).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 's2', status: 'completed', rawOutput: result, _meta: extensionMeta({ backgrounded: true }) },
      { sessionUpdate: 'terminal_update', terminalId: 's2', capabilities: { cancel: {} } },
    ])
    expect(translateAll(terminalChunk('s2', 'late\n'))).toEqual([{ sessionUpdate: 'terminal_output_chunk', terminalId: 's2', data: base64('late\n') }])
    expect(translateAll(terminalExited('s2', null))).toEqual([
      { sessionUpdate: 'terminal_update', terminalId: 's2', exitStatus: {}, capabilities: null },
    ])
  })
})

describe('toV2Updates session state', () => {
  it('requires a messageId on agent chunks', () => {
    const chunk: SessionUpdate = { sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'hm' } }
    expect(translate(chunk)).toEqual(chunk)
    const bare: SessionUpdate = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }
    expect(acpV2.SessionUpdate.isAgentMessageChunk(bare as acpV2.SessionUpdate)).toBe(false)
    expect(() => toV2Updates(bare)).toThrow('v2 mapping: agent_message_chunk has no messageId')
  })

  it('tags commands and their text input', () => {
    const update = translate({ sessionUpdate: 'available_commands_update', availableCommands: [...BUILTIN_COMMANDS] })
    if (!acpV2.SessionUpdate.isAvailableCommandsUpdate(update)) throw new Error('not a commands update')
    expect(update.availableCommands.every((command) => acpV2.AvailableCommand.isCommand(command))).toBe(true)
    expect(update.availableCommands[0]).toEqual({
      type: 'command',
      name: 'name',
      description: 'Set session display name',
      input: { type: 'text', hint: '<name>' },
    })
  })

  it('renames config option and group ids', () => {
    const options = buildConfigOptions({
      models: [
        { provider: 'anthropic', id: 'm-a', name: 'Model A' },
        { provider: 'openrouter', id: 'm-b', name: 'Model B' },
      ],
      currentModel: { provider: 'anthropic', id: 'm-a' },
      levels: ['low', 'high'],
      currentLevel: 'high',
    })
    const update = translate(configOptionUpdate(options))
    if (!acpV2.SessionUpdate.isConfigOptionUpdate(update)) throw new Error('not a config update')
    const [model, level] = update.configOptions
    expect(model).toEqual({
      type: 'select',
      configId: 'model',
      name: 'Model',
      category: 'model',
      currentValue: 'anthropic/m-a',
      options: [
        { groupId: 'anthropic', name: 'anthropic', options: [{ value: 'anthropic/m-a', name: 'Model A' }] },
        { groupId: 'openrouter', name: 'openrouter', options: [{ value: 'openrouter/m-b', name: 'Model B' }] },
      ],
    })
    expect(level).toMatchObject({ configId: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] })
    expect(JSON.stringify(update.configOptions)).not.toMatch(/"(id|group)":/)
    expect(update.configOptions.every((option) => acpV2.SessionConfigOption.isSelect(option))).toBe(true)
  })

  it('carries the title, usage and notice shapes over', () => {
    expect(translate(sessionInfoUpdate('Fix the build'))).toEqual({ sessionUpdate: 'session_info_update', title: 'Fix the build' })
    expect(translate(usageUpdate(1200, 200000, 0.25))).toEqual({
      sessionUpdate: 'usage_update',
      used: 1200,
      size: 200000,
      cost: { amount: 0.25, currency: 'USD' },
    })
    expect(translate(usageUpdate(1200, 200000, 0.25, 0.1))).toHaveProperty('_meta', extensionMeta({ turnCost: { amount: 0.1, currency: 'USD' } }))
    expect(translate({ sessionUpdate: 'notice', severity: 'warning', title: 'MCP server failed' })).toEqual({
      sessionUpdate: 'notice',
      severity: 'warning',
      title: 'MCP server failed',
    })
  })

  it('throws for a kind with no translation yet', () => {
    const cursor = forkCursorUpdate('e1', { type: 'tool_call', toolCallId: 't1' }, 'after')
    expect(() => toV2Updates(cursor)).toThrow('v2 mapping: no translation for session update "cursor_update"')
  })
})

describe('toV2Replay', () => {
  const stored = (message: Record<string, unknown>): ReplayMessage => message as unknown as ReplayMessage
  const prompt = stored({ role: 'user', content: 'look at a.ts', timestamp: 1 })
  const rewritten = stored({
    role: 'user',
    content: [
      { type: 'text', text: 'and this' },
      { type: 'image', data: 'YmFzZTY0', mimeType: 'image/png' },
    ],
    timestamp: 4,
  })
  const TRANSCRIPT = [
    prompt,
    stored({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'pondering' },
        { type: 'text', text: 'Reading it.' },
        { type: 'toolCall', id: 't1', name: 'read', arguments: { path: '/repo/a.ts' } },
        { type: 'text', text: 'Then editing.' },
      ],
      timestamp: 2,
    }),
    stored({ role: 'toolResult', toolCallId: 't1', toolName: 'read', content: [{ type: 'text', text: 'body' }], isError: false, timestamp: 3 }),
    rewritten,
    stored({ role: 'assistant', content: [{ type: 'toolCall', id: 'e1', name: 'edit', arguments: EDIT_ARGS }], timestamp: 5 }),
    stored({ role: 'toolResult', toolCallId: 'e1', toolName: 'edit', ...EDIT_RESULT, isError: false, timestamp: 6 }),
  ]

  /** The v1 replay of TRANSCRIPT as a client with message ids gets it: only `prompt` has a Pi entry. */
  function replayed(): SessionUpdate[] {
    let minted = 0
    return replayUpdates(TRANSCRIPT, CWD, {
      userEntryId: (message) => (message === prompt ? 'u1' : undefined),
      mintMessageId: () => `msg-${++minted}`,
    })
  }

  function translateReplay(updates: readonly SessionUpdate[]): acpV2.SessionUpdate[] {
    let minted = 0
    const translated = toV2Replay(updates, () => `user-${++minted}`)
    for (const update of translated) expect(KNOWN_GUARDS.some(([, guard]) => guard(update))).toBe(true)
    return translated
  }

  it('upserts each message whole under its id, the Pi entry id for a stored prompt, and translates tool calls as live', () => {
    const updates = replayed()
    expect(updates.map((update) => update.sessionUpdate)).toContain('cursor_update')

    expect(translateReplay(updates)).toEqual([
      { sessionUpdate: 'user_message', messageId: 'u1', content: [{ type: 'text', text: 'look at a.ts' }] },
      { sessionUpdate: 'agent_thought', messageId: 'msg-1', content: [{ type: 'text', text: 'pondering' }] },
      // Both text blocks share one id around the tool call, so one upsert carries both.
      {
        sessionUpdate: 'agent_message',
        messageId: 'msg-2',
        content: [
          { type: 'text', text: 'Reading it.' },
          { type: 'text', text: 'Then editing.' },
        ],
      },
      ...toV2Updates(toolCallStarted({ toolCallId: 't1', toolName: 'read', args: { path: '/repo/a.ts' } }, CWD)),
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
        rawOutput: { content: [{ type: 'text', text: 'body' }] },
        content: [{ type: 'content', content: { type: 'text', text: 'body' } }],
      },
      {
        sessionUpdate: 'user_message',
        messageId: 'user-1',
        content: [
          { type: 'text', text: 'and this' },
          { type: 'image', data: 'YmFzZTY0', mimeType: 'image/png' },
        ],
      },
      ...toV2Updates(toolCallStarted({ toolCallId: 'e1', toolName: 'edit', args: EDIT_ARGS }, CWD)),
      // The same diff as live, from the stored result.
      { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed', rawOutput: EDIT_RESULT, content: [EDIT_DIFF] },
    ])
  })

  it("replays a shell log as the terminal's output snapshot and the chunks after it", () => {
    expect(translateReplay([terminalSnapshot('s1', 'out\n'), terminalChunk('s1', 'more\n')])).toEqual([
      { sessionUpdate: 'terminal_update', terminalId: 's1', output: { data: base64('out\n') } },
      { sessionUpdate: 'terminal_output_chunk', terminalId: 's1', data: base64('more\n') },
    ])
  })

  it('drops cursors and throws for a kind that is no replayed history', () => {
    const cursor = forkCursorUpdate('u1', { type: 'user_message', messageId: 'u1' }, 'before')
    expect(translateReplay([cursor])).toEqual([])
    expect(() => toV2Replay([usageUpdate(1, 2, 0)], () => 'unused')).toThrow(
      'v2 mapping: no replay translation for session update "usage_update"',
    )
  })
})

describe('permission round-trip', () => {
  it('moves the tool call under a subject and titles the prompt with it', () => {
    const args = { command: 'rm -rf build' }
    const options = buildPermissionOptions()
    const request = toV2PermissionRequest({
      sessionId: 'sess',
      toolCall: { toolCallId: 't1', title: toolTitle('bash', args), kind: toolKind('bash'), rawInput: args },
      options,
    })
    expect(request).toEqual({
      sessionId: 'sess',
      title: 'rm -rf build',
      subject: { type: 'tool_call', toolCall: { toolCallId: 't1', title: 'rm -rf build', kind: 'execute', rawInput: args } },
      options,
    })
    expect(request.subject && acpV2.RequestPermissionSubject.isToolCall(request.subject)).toBe(true)
  })

  it('carries a selection over and denies everything else', () => {
    expect(toV1PermissionResponse({ outcome: { outcome: 'selected', optionId: 'allow_once' } })).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    })
    const denied = { outcome: { outcome: 'cancelled' } }
    expect(toV1PermissionResponse({ outcome: { outcome: 'cancelled' } })).toEqual(denied)
    expect(toV1PermissionResponse({ outcome: { outcome: '_vendor/later' } })).toEqual(denied)
    const malformed = { outcome: { outcome: 'selected' } } as unknown as acpV2.RequestPermissionResponse
    expect(toV1PermissionResponse(malformed)).toEqual(denied)
  })
})
