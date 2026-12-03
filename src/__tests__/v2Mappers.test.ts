import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'

import { BUILTIN_COMMANDS, ZED_TERMINAL_META_KEYS } from '../constants.js'
import { buildPermissionOptions } from '../permissions/gate.js'
import { buildConfigOptions } from '../turn/configOptions.js'
import { forkCursorUpdate } from '../turn/cursors.js'
import {
  configOptionUpdate,
  sessionInfoUpdate,
  shellProgress,
  toolCallEnded,
  toolCallStarted,
  toolKind,
  toolTitle,
  usageUpdate,
} from '../turn/mappers.js'
import { toV1PermissionResponse, toV2PermissionRequest, toV2Update } from '../turn/v2Mappers.js'

const CWD = '/repo'
const KNOWN_GUARDS = Object.entries(acpV2.SessionUpdate).filter(([name]) => name !== 'isCustom')

/** Translates and checks the result against the SDK's v2 guards, plus what they
 * accept but v2 forbids here: a v1 tag, a v1 diff, the Zed terminal keys. */
function translate(update: SessionUpdate): acpV2.SessionUpdate {
  const translated = toV2Update(update)
  expect(KNOWN_GUARDS.some(([, guard]) => guard(translated))).toBe(true)
  expect(translated.sessionUpdate).not.toBe('tool_call')
  if (acpV2.SessionUpdate.isAgentMessageChunk(translated) || acpV2.SessionUpdate.isAgentThoughtChunk(translated)) {
    expect(translated.messageId).not.toBe('')
  }
  if (acpV2.SessionUpdate.isToolCallUpdate(translated)) {
    for (const item of translated.content ?? []) {
      expect(item).not.toHaveProperty('path')
      expect(item).not.toHaveProperty('oldText')
    }
    for (const key of ZED_TERMINAL_META_KEYS) expect(translated._meta ?? {}).not.toHaveProperty(key)
  }
  return translated
}

describe('toV2Update tool calls', () => {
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
    expect(translate(toolCallEnded({ toolCallId: 'r1', toolName: 'read', result, isError: false, args }))).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'r1',
      status: 'completed',
      rawOutput: result,
      content: [{ type: 'content', content: { type: 'text', text: 'body' } }],
    })
  })

  it("drops an edit's v1 diff and omits the emptied content rather than clearing", () => {
    const args = { path: '/repo/a.ts', edits: [{ oldText: 'a', newText: 'b' }] }
    const result = { content: [{ type: 'text', text: 'edited' }] }
    const ended = toolCallEnded({ toolCallId: 'e1', toolName: 'edit', result, isError: false, args })
    expect(ended).toMatchObject({ content: [{ type: 'diff' }] })
    expect(translate(ended)).toEqual({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed', rawOutput: result })
  })

  it("drops a shell call's terminal item and every Zed terminal key", () => {
    const started = translate(toolCallStarted({ toolCallId: 's1', toolName: 'bash', args: { command: 'ls' } }, CWD))
    expect(started).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 's1',
      title: 'ls',
      name: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'ls' },
    })

    const delta = shellProgress('s1', { content: [{ type: 'text', text: 'a\nb' }] }, 'a')
    const replace = shellProgress('s1', { content: [{ type: 'text', text: 'c' }] }, 'a')
    for (const { update } of [delta, replace]) {
      if (update === undefined) throw new Error('shellProgress sent nothing')
      expect(translate(update)).toEqual({ sessionUpdate: 'tool_call_update', toolCallId: 's1' })
    }

    const result = { content: [{ type: 'text', text: 'out\n\nCommand exited with code 2' }] }
    expect(translate(toolCallEnded({ toolCallId: 's1', toolName: 'bash', result, isError: true, args: {} }))).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 's1',
      status: 'failed',
      rawOutput: result,
    })
  })
})

describe('toV2Update session state', () => {
  it('requires a messageId on agent chunks', () => {
    const chunk: SessionUpdate = { sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'hm' } }
    expect(translate(chunk)).toEqual(chunk)
    const bare: SessionUpdate = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }
    expect(acpV2.SessionUpdate.isAgentMessageChunk(bare as acpV2.SessionUpdate)).toBe(false)
    expect(() => toV2Update(bare)).toThrow('v2 mapping: agent_message_chunk has no messageId')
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
    expect(translate({ sessionUpdate: 'notice', severity: 'warning', title: 'MCP server failed' })).toEqual({
      sessionUpdate: 'notice',
      severity: 'warning',
      title: 'MCP server failed',
    })
  })

  it('throws for a kind with no translation yet', () => {
    const cursor = forkCursorUpdate('e1', { type: 'tool_call', toolCallId: 't1' }, 'after')
    expect(() => toV2Update(cursor)).toThrow('v2 mapping: no translation for session update "cursor_update"')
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
