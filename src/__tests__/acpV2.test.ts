import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AGENT_NAME,
  AGENT_TITLE,
  AGENT_VERSION,
  BASH_EXIT_CUSTOM_TYPE,
  BASH_KILL_COMMAND,
  ENV_MCP_SERVERS,
  LAUNCH_ENV_METHOD,
  MCP_EXPOSURE,
  PERMISSION_OPTION_ALLOW_ONCE,
  PI_SESSION_DIR_ARG,
  PROMPT_KEY_COMMAND,
  PROMPT_KEY_ENTRY_TYPE,
  resolveProtocol,
  SUBAGENT_RESULT_MESSAGE_TYPE,
  SUBAGENT_SESSION_DIR_SEGMENTS,
  SUBAGENT_TOOL_START,
} from '../constants.js'
import { encodeSentinelTitle } from '../permissions/gate.js'
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from '../pi/types.js'
import { V2ClientSink } from '../server/V2ClientSink.js'
import { encodeSubagentTitle } from '../subagents/extension.js'
import { extensionMeta } from '../turn/mappers.js'
import { toV2Commands, toV2ConfigOptions } from '../turn/v2Mappers.js'
import { defaultFakePiSpec, TEST_SESSION_ID } from './acpTestFixture.js'
import {
  type AcpV2TestFixture,
  anonymizeIds,
  createAcpV2TestFixture,
  type Frame,
  updateKind,
  updateOf,
} from './acpV2TestFixture.js'
import {
  DEFAULT_TURN_TOKENS,
  DEFAULT_TURN_USAGE,
  type FakeCustomEntry,
  type FakePiClient,
  type FakePiSpec,
  makeFakePiClient,
  UNREAD_SOURCE_INFO,
} from './fixtures/fakePiClient.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const ABS_CWD = '/tmp/pi-acp-session'
const PROMPT = [{ type: 'text', text: 'hi' }]
const USER_ENTRY_ID = 'entry-u1'
const USER_ENTRY = { type: 'message', id: USER_ENTRY_ID, parentId: null, message: { role: 'user', content: 'hi' } }
const FOLLOW_UP = 'also check b.txt'
const IMAGE = { type: 'image', data: 'aGk=', mimeType: 'image/png' }
const CANCELLED = { code: -32_800 }
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
const METHOD = {
  new: acpV2.methods.agent.session.new,
  prompt: acpV2.methods.agent.session.prompt,
  cancel: acpV2.methods.agent.session.cancel,
  close: acpV2.methods.agent.session.close,
  delete: acpV2.methods.agent.session.delete,
  setConfigOption: acpV2.methods.agent.session.setConfigOption,
  list: acpV2.methods.agent.session.list,
  resume: acpV2.methods.agent.session.resume,
  cancelTerminal: acpV2.methods.agent.terminal.cancel,
  update: acpV2.methods.client.session.update,
  requestPermission: acpV2.methods.client.session.requestPermission,
} as const

type Emit = Parameters<NonNullable<FakePiSpec['onPrompt']>>[0]

/** Pi starts the run and reports the prompt's user message, as it does before any output. */
const startTurn = (emit: Emit): void => {
  emit({ type: 'agent_start' } as never)
  emit({ type: 'message_end', message: { role: 'user', content: 'hi' } } as never)
}

const textDelta = (delta: string): never =>
  ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } }) as never
const assistantEnd = (stopReason: string, errorMessage?: string): never =>
  ({ type: 'message_end', message: { role: 'assistant', stopReason, ...(errorMessage === undefined ? {} : { errorMessage }) } }) as never
const settled = (aborted: boolean): never => ({ type: 'agent_settled', aborted }) as never

function sentinelSelect(toolCallId: string, toolName: string): RpcExtensionUIRequest {
  return {
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'select',
    title: encodeSentinelTitle({ toolCallId, toolName }),
    options: ['allow_once', 'allow_always', 'reject_once'],
  } as RpcExtensionUIRequest
}

const toolStart = (toolCallId: string, toolName: string, args: Record<string, unknown>): never =>
  ({ type: 'tool_execution_start', toolCallId, toolName, args }) as never

const isUpdate = (kind: string) => (frame: Frame): boolean => updateKind(frame) === kind
const isState = (state: string) => (frame: Frame): boolean =>
  updateKind(frame) === 'state_update' && updateOf(frame)['state'] === state
const isResponseTo = (id: number) => (frame: Frame): boolean => frame['id'] === id && !('method' in frame)

/** A transcript's updates alone, for where responses have no fixed place. */
function updatesOf(frames: unknown): unknown[] {
  return (frames as Record<string, unknown>[]).filter((frame) => 'sessionUpdate' in frame)
}

/** The frames from `from` on as a readable transcript: each update, each
 * response's result or error, each agent request's method. */
function transcript(fixture: AcpV2TestFixture, from: number): unknown {
  return anonymizeIds(
    fixture.frames.slice(from).map((frame) => {
      if (frame['method'] === METHOD.update) return updateOf(frame)
      if (typeof frame['method'] === 'string') return { [String(frame['method'])]: frame['params'] }
      return 'error' in frame ? { error: frame['error'] } : { result: frame['result'] }
    }),
  )
}

// ── Shell terminals ───────────────────────────────────────────────────────────

const SHELL_COMMAND = 'npm run dev'
const STORED_ENTRY_TIME = '2026-01-01T00:00:02.000Z'
const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64')

interface ShellCall {
  readonly toolCallId: string
  readonly result: { content: { type: 'text'; text: string }[]; details: { logPath: string; processId: string; background?: true } }
}

/** A call of the background bash extension, its log in `dir`. */
function shellCall(dir: string, toolCallId: string, background: boolean): ShellCall {
  const processId = `sh-${toolCallId}`
  const details = { logPath: join(dir, `${processId}.log`), processId, ...(background ? { background: true as const } : {}) }
  return { toolCallId, result: { content: [{ type: 'text', text: `output of ${processId}` }], details } }
}

/** Pi runs the call: its first partial names the log the extension created, the output lands in it, then the call ends. */
function runShell(fake: FakePiClient, call: ShellCall, output: string): void {
  const { toolCallId, result } = call
  const { logPath, processId } = result.details
  writeFileSync(logPath, '')
  fake.emit(toolStart(toolCallId, 'bash', { command: SHELL_COMMAND }))
  fake.emit({ type: 'tool_execution_update', toolCallId, toolName: 'bash', args: {}, partialResult: { content: [], details: { logPath, processId } } } as never)
  appendFileSync(logPath, output)
  fake.emit({ type: 'tool_execution_end', toolCallId, toolName: 'bash', result, isError: false } as never)
}

/** The extension's exit entry for a background process, as Pi reports it appended. */
function exitEntry(call: ShellCall, exitCode: number | null): FakeCustomEntry {
  const data = { processId: call.result.details.processId, toolCallId: call.toolCallId, exitCode, killed: exitCode === null, durationMs: 1, logLines: 1, logCapped: false }
  return { type: 'custom', customType: BASH_EXIT_CUSTOM_TYPE, data, id: `entry-exit-${call.toolCallId}`, parentId: USER_ENTRY_ID, timestamp: STORED_ENTRY_TIME }
}

function terminalAnnounced(cwd: string, toolCallId: string): unknown[] {
  return [
    { sessionUpdate: 'terminal_update', terminalId: toolCallId, command: SHELL_COMMAND, cwd },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      title: SHELL_COMMAND,
      name: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: SHELL_COMMAND },
      content: [{ type: 'terminal', terminalId: toolCallId }],
    },
  ]
}

function terminalBackgrounded(call: ShellCall): unknown[] {
  return [
    { sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed', rawOutput: call.result, _meta: extensionMeta({ backgrounded: true }) },
    { sessionUpdate: 'terminal_update', terminalId: call.toolCallId, capabilities: { cancel: {} } },
  ]
}

const listedTerminals = (...terminalIds: string[]): unknown[] => terminalIds.map((terminalId) => ({ type: 'terminal', terminalId }))

describe('ACP v2 agent', () => {
  let fixture: AcpV2TestFixture | undefined

  afterEach(async () => {
    expect(fixture?.violations ?? []).toEqual([])
    await fixture?.close()
    fixture = undefined
    vi.restoreAllMocks()
  })

  it('advertises its v2 capabilities and opens a session with v2 config options and commands', async () => {
    fixture = await createAcpV2TestFixture()
    expect(fixture.frames[0]?.['result']).toEqual({
      protocolVersion: acpV2.PROTOCOL_VERSION,
      info: { name: AGENT_NAME, title: AGENT_TITLE, version: AGENT_VERSION },
      capabilities: {
        session: { prompt: { image: {}, embeddedContext: {} }, mcp: { stdio: {}, http: {} }, delete: {} },
        _meta: extensionMeta({ launchEnv: {} }),
      },
    })

    const created = await fixture.request(METHOD.new, { cwd: ABS_CWD })
    const connection = fixture.server.connectionOf('sess-1')
    expect(created['result']).toEqual({
      sessionId: 'sess-1',
      configOptions: toV2ConfigOptions(connection?.configOptions ?? []),
      availableCommands: [
        { type: 'command', name: 'name', description: 'Set session display name', input: { type: 'text', hint: '<name>' } },
        { type: 'command', name: 'session', description: 'Show session info and stats' },
        { type: 'command', name: 'compact', description: 'Manually compact the session context' },
        { type: 'command', name: 'review', description: 'Review code' },
      ],
    })
    const result = created['result'] as { configOptions: { configId: string }[] }
    expect(result.configOptions.map((option) => option.configId)).toEqual(['model', 'thought_level'])
    // The deferred command announcement follows the response.
    await fixture.waitForFrame(isUpdate('available_commands_update'))
  })

  it('hands v2 MCP servers with their optional lists left out to Pi, and refuses a relative stdio command', async () => {
    fixture = await createAcpV2TestFixture()
    const created = await fixture.request(METHOD.new, {
      cwd: ABS_CWD,
      mcpServers: [
        { type: 'stdio', name: 'local', command: '/usr/bin/mcp-server' },
        { type: 'http', name: 'remote', url: 'https://mcp.example.test/mcp' },
      ],
    })
    const refused = await fixture.request(METHOD.new, {
      cwd: ABS_CWD,
      mcpServers: [{ type: 'stdio', name: 'relative', command: 'npx' }],
    })

    expect(created['result']).toMatchObject({ sessionId: 'sess-1' })
    expect(JSON.parse(String(fixture.fake.spawns.at(-1)?.env?.[ENV_MCP_SERVERS]))).toEqual([
      { name: 'local', config: { type: 'stdio', command: '/usr/bin/mcp-server', args: [], env: {}, exposure: MCP_EXPOSURE } },
      { name: 'remote', config: { type: 'http', url: 'https://mcp.example.test/mcp', headers: {}, exposure: MCP_EXPOSURE } },
    ])
    expect(refused['error']).toMatchObject({ code: -32_602 })
    expect(fixture.fake.spawns).toHaveLength(1)
  })

  it('refuses a prompt with a skill block before inserting it', async () => {
    fixture = await createAcpV2TestFixture()
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    const response = await fixture.request(METHOD.prompt, { sessionId, prompt: [{ type: 'skill', name: 'review' }] })

    expect(response['error']).toMatchObject({ code: -32_602, message: 'v2 mapping: unsupported content block type "skill"' })
    expect(fixture.kinds(start)).toEqual(['error:session/prompt'])
  })

  it('answers the prompt at insertion and reports a tool-call turn through state updates', async () => {
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    const response = await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit({ type: 'tool_execution_start', toolCallId: 'tc1', toolName: 'read', args: { path: '/a.txt' } } as never)
    fixture.fake.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'contents' }] },
      isError: false,
    } as never)
    fixture.fake.emit({ type: 'message_start', message: { role: 'assistant' } } as never)
    fixture.fake.emit(textDelta('Done'))
    fixture.fake.emit(assistantEnd('stop'))
    fixture.fake.emit(settled(false))
    await fixture.waitForFrame(isState('idle'))

    expect(response['result']).toEqual({ messageId: USER_ENTRY_ID })
    expect(transcript(fixture, start)).toEqual([
      { sessionUpdate: 'user_message', messageId: USER_ENTRY_ID, content: PROMPT },
      { sessionUpdate: 'state_update', state: 'running' },
      { result: { messageId: USER_ENTRY_ID } },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        title: 'read /a.txt',
        name: 'read',
        kind: 'read',
        status: 'in_progress',
        locations: [{ path: '/a.txt' }],
        rawInput: { path: '/a.txt' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        status: 'completed',
        rawOutput: { content: [{ type: 'text', text: 'contents' }] },
        content: [{ type: 'content', content: { type: 'text', text: 'contents' } }],
      },
      { sessionUpdate: 'agent_message_chunk', messageId: '<uuid-1>', content: { type: 'text', text: 'Done' } },
      { sessionUpdate: 'usage_update', used: 1234, size: 200_000, cost: { amount: 0.05, currency: 'USD' } },
      { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage: DEFAULT_TURN_USAGE },
    ])
  })

  it("holds output Pi streams before the user message's id is read, and ends after the response", async () => {
    let releaseEntries = (): void => undefined
    const entriesRead = new Promise<void>((resolve) => {
      releaseEntries = resolve
    })
    fixture = await createAcpV2TestFixture({
      entries: [USER_ENTRY],
      onEntries: () => entriesRead,
      onPrompt: (emit) => {
        startTurn(emit)
        emit(textDelta('Early'))
        emit(assistantEnd('stop'))
        emit(settled(false))
      },
    })
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    const id = fixture.send(METHOD.prompt, { sessionId, prompt: PROMPT })
    // The whole turn has settled and its usage is out of Pi while the id read is open.
    await vi.waitFor(() => expect(fixture?.fake.calls.filter((call) => call['type'] === 'get_session_stats')).toHaveLength(2))
    expect(fixture.frames.length).toBe(start)
    releaseEntries()
    await fixture.waitForFrame(isState('idle'))

    expect(fixture.kinds(start)).toEqual([
      'update:user_message',
      'update:state_update:running',
      'update:agent_message_chunk',
      'update:usage_update',
      'response:session/prompt',
      'update:state_update:idle',
    ])
    expect(fixture.frames.find((frame) => frame['id'] === id)?.['result']).toEqual({ messageId: USER_ENTRY_ID })
  })

  it("answers the prompt with a minted id when the user message's entry id cannot be read", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    fixture = await createAcpV2TestFixture({ failOn: 'get_entries', onPrompt: startTurn })
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit(assistantEnd('stop'))
    fixture.fake.emit(settled(false))
    await fixture.waitForFrame(isState('idle'))

    expect(fixture.fake.calls.map((call) => call['type'])).toContain('get_entries')
    expect(transcript(fixture, start)).toEqual([
      { sessionUpdate: 'user_message', messageId: '<uuid-1>', content: PROMPT },
      { sessionUpdate: 'state_update', state: 'running' },
      { result: { messageId: '<uuid-1>' } },
      { sessionUpdate: 'usage_update', used: 1234, size: 200_000, cost: { amount: 0.05, currency: 'USD' } },
      { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage: DEFAULT_TURN_USAGE },
    ])
  })

  it('runs a built-in command as an inserted prompt with a minted id', async () => {
    fixture = await createAcpV2TestFixture()
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    const response = await fixture.request(METHOD.prompt, { sessionId, prompt: [{ type: 'text', text: '/session' }] })
    await fixture.waitForFrame(isState('idle'))

    const kinds = fixture.kinds(start)
    expect(kinds.slice(0, 2)).toEqual(['update:user_message', 'update:state_update:running'])
    expect(kinds.at(-1)).toBe('update:state_update:idle')
    expect(kinds.indexOf('response:session/prompt')).toBeLessThan(kinds.length - 1)
    expect(kinds.filter((kind) => kind === 'update:agent_message_chunk')).toHaveLength(1)
    const updates = fixture.frames.slice(start).filter((frame) => frame['method'] === METHOD.update).map(updateOf)
    const userMessage = updates[0]
    const reply = updates.find((update) => update['sessionUpdate'] === 'agent_message_chunk')
    expect(anonymizeIds([response['result'], userMessage?.['messageId'], reply?.['messageId']])).toEqual([
      { messageId: '<uuid-1>' },
      '<uuid-1>',
      '<uuid-2>',
    ])
    expect(updates.at(-1)).toEqual({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
    expect(fixture.fake.calls.map((call) => call['type'])).not.toContain('get_entries')
  })

  it('reports a prompt an extension command handled as an inserted prompt that ends at once', async () => {
    fixture = await createAcpV2TestFixture({ promptDisposition: 'handled' })
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    await fixture.request(METHOD.prompt, { sessionId, prompt: [{ type: 'text', text: '/review' }] })
    await fixture.waitForFrame(isState('idle'))

    expect(transcript(fixture, start)).toEqual([
      { sessionUpdate: 'user_message', messageId: '<uuid-1>', content: [{ type: 'text', text: '/review' }] },
      { sessionUpdate: 'state_update', state: 'running' },
      { result: { messageId: '<uuid-1>' } },
      { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
    ])
  })

  it('reports a turn that fails after insertion as idle with the error, never as an error response', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    const sessionId = await fixture.newSession()

    const response = await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit({ type: 'tool_execution_start', toolCallId: 'tc1', toolName: 'read', args: { path: '/a.txt' } } as never)
    fixture.fake.emit(assistantEnd('error', 'provider exploded'))
    fixture.fake.emit(settled(false))
    await fixture.waitForFrame(isState('idle'))

    expect(response['result']).toEqual({ messageId: USER_ENTRY_ID })
    const updates = fixture.frames.filter((frame) => frame['method'] === METHOD.update).map(updateOf)
    expect(updates.slice(-2)).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'failed' },
      { sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: { code: -32_603, message: 'provider exploded' } },
    ])
  })

  it('answers a prompt that fails before insertion with an error and reports nothing for it', async () => {
    fixture = await createAcpV2TestFixture({ preflightFails: true })
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    const response = await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })

    expect(response['error']).toMatchObject({ code: -32_603, message: 'fake pi: prompt preflight failed' })
    expect(fixture.kinds(start)).toEqual(['error:session/prompt'])
  })

  it('cancels a turn waiting on permission: requires_action, $/cancel_request, final tool status, idle cancelled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    fixture.answerRequests(() => undefined)
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit({ type: 'tool_execution_start', toolCallId: 'tc1', toolName: 'bash', args: { command: 'sleep 30' } } as never)
    const gate = fixture.fake.requestUi(sentinelSelect('tc1', 'bash'))
    await fixture.waitForFrame((frame) => frame['method'] === METHOD.requestPermission)
    await fixture.notify(METHOD.cancel, { sessionId })
    await expect(gate).resolves.toMatchObject({ cancelled: true })
    fixture.fake.emit(settled(true))
    await fixture.waitForFrame(isState('idle'))

    expect(fixture.kinds(start)).toEqual([
      'update:user_message',
      'update:state_update:running',
      'response:session/prompt',
      'update:terminal_update',
      'update:tool_call_update',
      'update:state_update:requires_action',
      'request:session/request_permission',
      'notify:$/cancel_request',
      'update:usage_update',
      'update:tool_call_update',
      'update:state_update:idle',
    ])
    const updates = fixture.frames.filter((frame) => frame['method'] === METHOD.update).map(updateOf)
    expect(updates.slice(-2)).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'cancelled' },
      { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled', usage: DEFAULT_TURN_USAGE },
    ])
    const permission = fixture.frames.find((frame) => frame['method'] === METHOD.requestPermission)
    expect(permission?.['params']).toMatchObject({ sessionId, title: 'sleep 30', subject: { type: 'tool_call', toolCall: { toolCallId: 'tc1' } } })
  })

  it('denies a permission request Pi raises after a cancel without sending it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit(toolStart('tc1', 'bash', { command: 'sleep 30' }))
    await fixture.waitForFrame(isUpdate('tool_call_update'))
    await fixture.notify(METHOD.cancel, { sessionId })
    await vi.waitFor(() => expect(fixture?.fake.calls.map((call) => call['type'])).toContain('abort'))
    await expect(fixture.fake.requestUi(sentinelSelect('tc1', 'bash'))).resolves.toMatchObject({ cancelled: true })
    fixture.fake.emit(settled(true))
    await fixture.waitForFrame(isState('idle'))

    expect(fixture.kinds(start)).toEqual([
      'update:user_message',
      'update:state_update:running',
      'response:session/prompt',
      'update:terminal_update',
      'update:tool_call_update',
      'update:usage_update',
      'update:tool_call_update',
      'update:state_update:idle',
    ])
    expect(updateOf(fixture.frames.at(-1) ?? {})).toMatchObject({ state: 'idle', stopReason: 'cancelled' })
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("v2 sink: the session's work was cancelled"))
  })

  it('reports an allowed permission request as requires_action, then running, and ends the turn normally', async () => {
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    fixture.answerRequests(() => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } }))
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit(toolStart('tc1', 'bash', { command: 'ls' }))
    await expect(fixture.fake.requestUi(sentinelSelect('tc1', 'bash'))).resolves.toMatchObject({ value: 'allow_once' })
    fixture.fake.emit({ type: 'tool_execution_end', toolCallId: 'tc1', toolName: 'bash', result: { content: [] }, isError: false } as never)
    fixture.fake.emit(assistantEnd('stop'))
    fixture.fake.emit(settled(false))
    await fixture.waitForFrame(isState('idle'))

    expect(fixture.kinds(start)).toEqual([
      'update:user_message',
      'update:state_update:running',
      'response:session/prompt',
      'update:terminal_update',
      'update:tool_call_update',
      'update:state_update:requires_action',
      'request:session/request_permission',
      'update:state_update:running',
      'update:tool_call_update',
      'update:terminal_update',
      'update:usage_update',
      'update:state_update:idle',
    ])
    expect(updateOf(fixture.frames.at(-1) ?? {})).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
  })

  it('cancels an open permission request ahead of idle when the turn fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    fixture.answerRequests(() => undefined)
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit(toolStart('tc1', 'bash', { command: 'sleep 30' }))
    const gate = fixture.fake.requestUi(sentinelSelect('tc1', 'bash'))
    const permission = await fixture.waitForFrame((frame) => frame['method'] === METHOD.requestPermission)
    fixture.fake.exit(new Error('fake pi: the subprocess exited'))
    await expect(gate).resolves.toMatchObject({ cancelled: true })
    await fixture.waitForFrame(isState('idle'))

    expect(fixture.kinds(start)).toEqual([
      'update:user_message',
      'update:state_update:running',
      'response:session/prompt',
      'update:terminal_update',
      'update:tool_call_update',
      'update:state_update:requires_action',
      'request:session/request_permission',
      'notify:$/cancel_request',
      'update:tool_call_update',
      'update:state_update:idle',
    ])
    const cancelRequest = fixture.frames.find((frame) => frame['method'] === acpV2.methods.protocol.cancelRequest)
    expect(cancelRequest?.['params']).toEqual({ requestId: permission['id'] })
    expect(updateOf(fixture.frames.at(-1) ?? {})).toMatchObject({ state: 'idle', stopReason: 'error' })
  })

  it('answers a prompt cancelled before insertion with -32800', async () => {
    fixture = await createAcpV2TestFixture()
    const sessionId = await fixture.newSession()
    const start = fixture.frames.length

    const id = fixture.send(METHOD.prompt, { sessionId, prompt: PROMPT })
    await vi.waitFor(() => expect(fixture?.fake.calls.map((call) => call['type'])).toContain('prompt'))
    await fixture.notify(METHOD.cancel, { sessionId })
    await vi.waitFor(() => expect(fixture?.fake.calls.map((call) => call['type'])).toContain('abort'))
    fixture.fake.emit(settled(true))
    const response = await fixture.waitForFrame((frame) => frame['id'] === id && !('method' in frame))

    expect(response['error']).toMatchObject({ code: -32_800 })
    expect(fixture.kinds(start)).toEqual(['error:session/prompt'])
  })

  it('closes a session mid-turn with idle cancelled ahead of the close response, and nothing after it', async () => {
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    const sessionId = await fixture.newSession()

    await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit({ type: 'tool_execution_start', toolCallId: 'tc1', toolName: 'read', args: { path: '/a.txt' } } as never)
    const start = fixture.frames.indexOf(await fixture.waitForFrame(isUpdate('tool_call_update')))
    const closed = await fixture.request(METHOD.close, { sessionId })
    // Anything sent after the response would have to come from the closed session.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(closed['result']).toEqual({})
    expect(fixture.kinds(start)).toEqual([
      'update:tool_call_update',
      'update:tool_call_update',
      'update:state_update:idle',
      'response:session/close',
    ])
    expect(updateOf(fixture.frames.at(-2) ?? {})).toEqual({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' })
  })

  it('deletes a session mid-turn with idle cancelled ahead of the delete response, and nothing after it', async () => {
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    const sessionId = await fixture.newSession()

    await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit(toolStart('tc1', 'read', { path: '/a.txt' }))
    const start = fixture.frames.indexOf(await fixture.waitForFrame(isUpdate('tool_call_update')))
    const deleted = await fixture.request(METHOD.delete, { sessionId })
    // Anything sent after the response would have to come from the deleted session.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(deleted['result']).toEqual({})
    expect(fixture.kinds(start)).toEqual([
      'update:tool_call_update',
      'update:tool_call_update',
      'update:state_update:idle',
      'response:session/delete',
    ])
    expect(updateOf(fixture.frames.at(-2) ?? {})).toEqual({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' })
  })

  it('answers a second close sent while the first is still settling the turn only after its idle', async () => {
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    const sessionId = await fixture.newSession()

    await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    const first = fixture.send(METHOD.close, { sessionId })
    const second = fixture.send(METHOD.close, { sessionId })
    const [firstResponse, secondResponse] = await Promise.all([
      fixture.waitForFrame(isResponseTo(first)),
      fixture.waitForFrame(isResponseTo(second)),
    ])

    expect([firstResponse['result'], secondResponse['result']]).toEqual([{}, {}])
    const idle = fixture.frames.findIndex(isState('idle'))
    expect(updateOf(fixture.frames[idle] ?? {})).toMatchObject({ stopReason: 'cancelled' })
    expect(idle).toBeLessThan(fixture.frames.indexOf(secondResponse))
  })

  it('answers a close of an unknown session with success', async () => {
    fixture = await createAcpV2TestFixture()
    expect((await fixture.request(METHOD.close, { sessionId: 'sess-unknown' }))['result']).toEqual({})
  })

  it('sets a config option and answers with the v2 option set, refusing a boolean value', async () => {
    fixture = await createAcpV2TestFixture()
    const sessionId = await fixture.newSession()

    const set = await fixture.request(METHOD.setConfigOption, { sessionId, configId: 'thought_level', type: 'id', value: 'low' })
    const refused = await fixture.request(METHOD.setConfigOption, { sessionId, configId: 'thought_level', type: 'boolean', value: true })

    expect(set['result']).toEqual({ configOptions: toV2ConfigOptions(fixture.server.connectionOf(sessionId)?.configOptions ?? []) })
    expect(refused['error']).toMatchObject({ code: -32_602 })
  })

  it('lists the stored sessions in the v2 shape', async () => {
    fixture = await createAcpV2TestFixture()
    expect((await fixture.request(METHOD.list, {}))['result']).toEqual({ sessions: [] })
  })

  it('refuses a prompt for an unknown session with -32002 naming the session', async () => {
    fixture = await createAcpV2TestFixture()
    const response = await fixture.request(METHOD.prompt, { sessionId: 'sess-unknown', prompt: PROMPT })
    expect(response['error']).toMatchObject({ code: -32_002, data: { sessionId: 'sess-unknown' } })
  })

  describe('session/resume', () => {
    /** Pi's history: the stored prompt, a reply that reads a file, and a closing reply. */
    const HISTORY = [
      USER_ENTRY.message,
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'pondering' },
          { type: 'text', text: 'Reading it.' },
          { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: '/a.txt' } },
        ],
        timestamp: 2,
      },
      { role: 'toolResult', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: 'contents' }], isError: false, timestamp: 3 },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }], timestamp: 4 },
    ]
    const REPLAY_FROM_START = { type: 'start' }

    /** The frames from `from` on without the core's deferred command announcement,
     * whose timer can fire on either side of the response. */
    const withoutAnnouncement = (kinds: string[]): string[] => kinds.filter((kind) => kind !== 'update:available_commands_update')

    it('replays a stored session as whole messages, then replay_complete, title, idle snapshot and the response', async () => {
      fixture = await createAcpV2TestFixture({
        messages: HISTORY,
        entries: [USER_ENTRY],
        state: { ...defaultFakePiSpec().state, sessionName: 'Fix the parser' },
      })
      fixture.storeSession('sess-1')
      const start = fixture.frames.length

      await fixture.request(METHOD.resume, { sessionId: 'sess-1', cwd: fixture.cwd, mcpServers: [], replayFrom: REPLAY_FROM_START })

      const connection = fixture.server.connectionOf('sess-1')
      const frames = transcript(fixture, start) as Record<string, unknown>[]
      expect(frames.filter((frame) => frame['sessionUpdate'] !== 'available_commands_update')).toEqual([
        { sessionUpdate: 'user_message', messageId: USER_ENTRY_ID, content: PROMPT },
        { sessionUpdate: 'agent_thought', messageId: '<uuid-1>', content: [{ type: 'text', text: 'pondering' }] },
        { sessionUpdate: 'agent_message', messageId: '<uuid-2>', content: [{ type: 'text', text: 'Reading it.' }] },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc1',
          title: 'read /a.txt',
          name: 'read',
          kind: 'read',
          status: 'in_progress',
          locations: [{ path: '/a.txt' }],
          rawInput: { path: '/a.txt' },
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc1',
          status: 'completed',
          rawOutput: { content: [{ type: 'text', text: 'contents' }] },
          content: [{ type: 'content', content: { type: 'text', text: 'contents' } }],
        },
        { sessionUpdate: 'agent_message', messageId: '<uuid-3>', content: [{ type: 'text', text: 'Done' }] },
        { sessionUpdate: 'replay_complete' },
        { sessionUpdate: 'session_info_update', title: 'Fix the parser' },
        { sessionUpdate: 'state_update', state: 'idle' },
        {
          result: {
            configOptions: toV2ConfigOptions(connection?.configOptions ?? []),
            availableCommands: toV2Commands(connection?.availableCommands ?? []),
          },
        },
      ])
      await fixture.waitForFrame(isUpdate('available_commands_update'))
      const kinds = fixture.kinds(start)
      expect(kinds.indexOf('update:available_commands_update')).toBeGreaterThan(kinds.indexOf('update:replay_complete'))
      expect(kinds.filter((kind) => kind.endsWith('_chunk') || kind === 'update:cursor_update')).toEqual([])
      expect(fixture.fake.spawns).toHaveLength(1)
    })

    it('resumes without replay with only the state snapshot ahead of the response', async () => {
      fixture = await createAcpV2TestFixture({ messages: HISTORY, entries: [USER_ENTRY] })
      const sessionId = await fixture.newSession()
      const start = fixture.frames.length

      const response = await fixture.request(METHOD.resume, { sessionId, cwd: fixture.cwd, replayFrom: null })

      expect(response['result']).toMatchObject({ configOptions: expect.any(Array), availableCommands: expect.any(Array) })
      expect(withoutAnnouncement(fixture.kinds(start))).toEqual(['update:state_update:idle', 'response:session/resume'])
      expect(fixture.fake.calls.map((call) => call['type'])).not.toContain('get_messages')
    })

    it('sends replay_complete as the first update for an empty history', async () => {
      fixture = await createAcpV2TestFixture()
      const sessionId = await fixture.newSession()
      const start = fixture.frames.length

      await fixture.request(METHOD.resume, { sessionId, cwd: fixture.cwd, replayFrom: REPLAY_FROM_START })

      expect(withoutAnnouncement(fixture.kinds(start))).toEqual([
        'update:replay_complete',
        'update:state_update:idle',
        'response:session/resume',
      ])
    })

    it('refuses an unsupported replay cursor with nothing sent, and an unknown session with -32002', async () => {
      fixture = await createAcpV2TestFixture()
      fixture.storeSession('sess-1')
      const start = fixture.frames.length

      const refused = await fixture.request(METHOD.resume, { sessionId: 'sess-1', cwd: fixture.cwd, replayFrom: { type: '_vendor/turn' } })
      const unknown = await fixture.request(METHOD.resume, { sessionId: 'sess-unknown', cwd: fixture.cwd, replayFrom: REPLAY_FROM_START })

      expect(refused['error']).toMatchObject({ code: -32_602, message: expect.stringContaining('"_vendor/turn" cursor is not supported') })
      expect(unknown['error']).toMatchObject({ code: -32_002, data: { sessionId: 'sess-unknown' } })
      expect(fixture.kinds(start)).toEqual(['error:session/resume', 'error:session/resume'])
      expect(fixture.fake.spawns).toHaveLength(0)
    })

    it('holds what a running turn sends during the replay until after replay_complete and a running snapshot', async () => {
      const sendState = vi.spyOn(V2ClientSink.prototype, 'sendState')
      let entriesReads = 0
      let releaseHistory = (): void => undefined
      const historyHeld = new Promise<void>((resolve) => {
        releaseHistory = resolve
      })
      fixture = await createAcpV2TestFixture({
        messages: [USER_ENTRY.message],
        entries: [USER_ENTRY],
        onPrompt: startTurn,
        // The prompt reads its user message's id first; the resume's read is held.
        onEntries: () => (entriesReads++ === 0 ? Promise.resolve() : historyHeld),
      })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const start = fixture.frames.length

      const id = fixture.send(METHOD.resume, { sessionId, cwd: fixture.cwd, replayFrom: REPLAY_FROM_START })
      await vi.waitFor(() => expect(entriesReads).toBe(2))
      fixture.fake.emit(textDelta('Live'))
      fixture.fake.emit(assistantEnd('stop'))
      fixture.fake.emit(settled(false))
      await vi.waitFor(() => expect(sendState).toHaveBeenCalledWith(sessionId, expect.objectContaining({ state: 'idle' })))
      expect(fixture.frames.length).toBe(start)
      releaseHistory()
      await fixture.waitForFrame(isResponseTo(id))

      expect(withoutAnnouncement(fixture.kinds(start))).toEqual([
        'update:user_message',
        'update:replay_complete',
        'update:state_update:running',
        'update:agent_message_chunk',
        'update:usage_update',
        'update:state_update:idle',
        'response:session/resume',
      ])
      expect(updateOf(fixture.frames[start] ?? {})).toEqual({ sessionUpdate: 'user_message', messageId: USER_ENTRY_ID, content: PROMPT })
    })

    it('replays a tool call still running as an in-progress upsert that its live completion then ends', async () => {
      const call = { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: '/a.txt' } }
      fixture = await createAcpV2TestFixture({
        messages: [USER_ENTRY.message, { role: 'assistant', content: [call], timestamp: 2 }],
        entries: [USER_ENTRY],
        onPrompt: startTurn,
      })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      fixture.fake.emit(toolStart('tc1', 'read', { path: '/a.txt' }))
      await fixture.waitForFrame(isUpdate('tool_call_update'))
      const start = fixture.frames.length

      await fixture.request(METHOD.resume, { sessionId, cwd: fixture.cwd, replayFrom: REPLAY_FROM_START })
      fixture.fake.emit({ type: 'tool_execution_end', toolCallId: 'tc1', toolName: 'read', result: { content: [] }, isError: false } as never)
      await vi.waitFor(() => expect(fixture?.frames.slice(start).filter(isUpdate('tool_call_update'))).toHaveLength(2))

      expect(fixture.frames.slice(start).filter(isUpdate('tool_call_update')).map(updateOf)).toEqual([
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc1',
          title: 'read /a.txt',
          name: 'read',
          kind: 'read',
          status: 'in_progress',
          locations: [{ path: '/a.txt' }],
          rawInput: { path: '/a.txt' },
        },
        { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed', rawOutput: { content: [] } },
      ])
      const kinds = fixture.kinds(start)
      expect(kinds.indexOf('update:replay_complete')).toBeGreaterThan(kinds.indexOf('update:tool_call_update'))
    })

    it('holds a permission request Pi raises during the replay until after the running snapshot', async () => {
      let entriesReads = 0
      let releaseHistory = (): void => undefined
      const historyHeld = new Promise<void>((resolve) => {
        releaseHistory = resolve
      })
      fixture = await createAcpV2TestFixture({
        messages: [USER_ENTRY.message],
        entries: [USER_ENTRY],
        onPrompt: startTurn,
        onEntries: () => (entriesReads++ === 0 ? Promise.resolve() : historyHeld),
      })
      fixture.answerRequests(() => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } }))
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const start = fixture.frames.length

      fixture.send(METHOD.resume, { sessionId, cwd: fixture.cwd, replayFrom: REPLAY_FROM_START })
      await vi.waitFor(() => expect(entriesReads).toBe(2))
      fixture.fake.emit(toolStart('tc1', 'bash', { command: 'ls' }))
      const gate = fixture.fake.requestUi(sentinelSelect('tc1', 'bash'))
      await new Promise((resolve) => setImmediate(resolve))
      expect(fixture.frames.length).toBe(start)
      releaseHistory()
      await expect(gate).resolves.toMatchObject({ value: 'allow_once' })
      await vi.waitFor(() => expect(fixture?.kinds(start).filter((kind) => kind === 'update:state_update:running')).toHaveLength(2))

      // The response goes out once the gate opens, on either side of the request.
      expect(withoutAnnouncement(fixture.kinds(start)).filter((kind) => kind !== 'response:session/resume')).toEqual([
        'update:user_message',
        'update:replay_complete',
        'update:state_update:running',
        'update:terminal_update',
        'update:tool_call_update',
        'update:state_update:requires_action',
        'request:session/request_permission',
        'update:state_update:running',
      ])
    })

    it('holds a permission request until after a resume that begins while its requires_action goes out', async () => {
      let entriesReads = 0
      let releaseHistory = (): void => undefined
      const historyHeld = new Promise<void>((resolve) => {
        releaseHistory = resolve
      })
      const opened = await createAcpV2TestFixture({
        messages: [USER_ENTRY.message],
        entries: [USER_ENTRY],
        onPrompt: startTurn,
        onEntries: () => (entriesReads++ === 0 ? Promise.resolve() : historyHeld),
      })
      fixture = opened
      opened.answerRequests(() => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } }))
      const sessionId = await opened.newSession()
      await opened.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const sendState = V2ClientSink.prototype.sendState
      vi.spyOn(V2ClientSink.prototype, 'sendState').mockImplementation(async function (this: V2ClientSink, id, state) {
        const sent = sendState.call(this, id, state)
        if (state.state === 'requires_action') {
          opened.send(METHOD.resume, { sessionId, cwd: opened.cwd, replayFrom: REPLAY_FROM_START })
          await vi.waitFor(() => expect(entriesReads).toBe(2))
        }
        await sent
      })
      const start = opened.frames.length

      opened.fake.emit(toolStart('tc1', 'bash', { command: 'ls' }))
      const gate = opened.fake.requestUi(sentinelSelect('tc1', 'bash'))
      await vi.waitFor(() => expect(entriesReads).toBe(2))
      await new Promise((resolve) => setImmediate(resolve))
      expect(opened.kinds(start)).not.toContain('request:session/request_permission')
      releaseHistory()
      await expect(gate).resolves.toMatchObject({ value: 'allow_once' })
      await vi.waitFor(() => expect(opened.kinds(start)).toContain('update:state_update:running'))

      expect(withoutAnnouncement(opened.kinds(start)).filter((kind) => kind !== 'response:session/resume')).toEqual([
        'update:terminal_update',
        'update:tool_call_update',
        'update:state_update:requires_action',
        'update:user_message',
        'update:replay_complete',
        'update:state_update:requires_action',
        'request:session/request_permission',
        'update:state_update:running',
      ])
    })

    describe('of a live session with MCP servers', () => {
      const LOCAL = { type: 'stdio', name: 'local', command: '/usr/bin/mcp-server' }
      const REMOTE = { type: 'http', name: 'remote', url: 'https://mcp.example.test/mcp' }

      /** The names of the MCP servers the `index`th spawn handed Pi. */
      const launchedServers = (index: number): string[] => {
        const env = fixture?.fake.spawns[index]?.env?.[ENV_MCP_SERVERS]
        return env === undefined ? [] : (JSON.parse(env) as { name: string }[]).map((server) => server.name)
      }
      const openWith = async (mcpServers: unknown[], spec: Partial<FakePiSpec> = {}): Promise<string> => {
        fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], ...spec })
        const created = await fixture.request(METHOD.new, { cwd: fixture.cwd, mcpServers })
        await fixture.waitForFrame(isUpdate('available_commands_update'))
        return (created['result'] as { sessionId: string }).sessionId
      }
      const resume = (sessionId: string, mcpServers: unknown[], replayFrom: unknown = REPLAY_FROM_START): Promise<Frame> => {
        if (fixture === undefined) throw new Error('acp v2 test: no fixture')
        return fixture.request(METHOD.resume, { sessionId, cwd: fixture.cwd, mcpServers, replayFrom })
      }

      it('restarts an idle session once on the servers the resume brings, ahead of its replay', async () => {
        const sessionId = await openWith([LOCAL])

        const response = await resume(sessionId, [LOCAL, REMOTE])

        expect(response['result']).toBeDefined()
        expect(fixture?.fake.spawns).toHaveLength(2)
        expect(launchedServers(1)).toEqual(['local', 'remote'])
      })

      it('keeps the subprocess when the resume brings the same servers', async () => {
        const sessionId = await openWith([LOCAL, REMOTE])

        await resume(sessionId, [LOCAL, REMOTE])

        expect(fixture?.fake.spawns).toHaveLength(1)
        expect(fixture?.fake.wasStopped()).toBe(false)
      })

      it('restarts the session without servers when the resume brings none', async () => {
        const sessionId = await openWith([LOCAL])

        await resume(sessionId, [])

        expect(fixture?.fake.spawns).toHaveLength(2)
        expect(fixture?.fake.spawns[1]?.env?.[ENV_MCP_SERVERS]).toBeUndefined()
      })

      it('restarts a session resumed during a run on the new servers once the run settles', async () => {
        const sessionId = await openWith([LOCAL], { onPrompt: startTurn })
        const opened = fixture
        if (opened === undefined) throw new Error('acp v2 test: no fixture')
        await opened.request(METHOD.prompt, { sessionId, prompt: PROMPT })

        await resume(sessionId, [REMOTE], null)
        expect(opened.fake.wasStopped()).toBe(false)
        opened.fake.emit(assistantEnd('stop'))
        opened.fake.emit(settled(false))
        await opened.waitForFrame(isState('idle'))
        await vi.waitFor(() => expect(opened.fake.wasStopped()).toBe(true))
        await opened.request(METHOD.prompt, { sessionId, prompt: PROMPT })

        expect(opened.fake.spawns).toHaveLength(2)
        expect(launchedServers(1)).toEqual(['remote'])
      })

      it('leaves a live session on its servers when a v1 resume brings others', async () => {
        fixture = await createAcpV2TestFixture({}, { withV1: true, protocolVersion: 1 })
        const created = await fixture.request(METHOD.new, {
          cwd: fixture.cwd,
          mcpServers: [{ name: 'local', command: '/usr/bin/mcp-server', args: [], env: [] }],
        })
        const sessionId = (created['result'] as { sessionId: string }).sessionId

        const resumed = await fixture.request(METHOD.resume, { sessionId, cwd: fixture.cwd, mcpServers: [] })

        expect(resumed['result']).toBeDefined()
        expect(fixture.fake.spawns).toHaveLength(1)
        expect(fixture.fake.wasStopped()).toBe(false)
      })
    })

    it('answers a resume whose history read fails with an error and no replay_complete, then lets held output out', async () => {
      let entriesReads = 0
      let failHistory = (_error: Error): void => undefined
      const historyFails = new Promise<void>((_resolve, reject) => {
        failHistory = reject
      })
      fixture = await createAcpV2TestFixture({
        entries: [USER_ENTRY],
        onPrompt: startTurn,
        onEntries: () => (entriesReads++ === 0 ? Promise.resolve() : historyFails),
      })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const start = fixture.frames.length

      const id = fixture.send(METHOD.resume, { sessionId, cwd: fixture.cwd, replayFrom: REPLAY_FROM_START })
      await vi.waitFor(() => expect(entriesReads).toBe(2))
      fixture.fake.emit(textDelta('Held'))
      failHistory(new Error('fake pi: get_entries failed'))
      const response = await fixture.waitForFrame(isResponseTo(id))
      fixture.fake.emit(textDelta(' and live'))
      await vi.waitFor(() => expect(fixture?.kinds(start).filter((kind) => kind === 'update:agent_message_chunk')).toHaveLength(2))

      expect(response['error']).toMatchObject({
        code: -32_603,
        message: 'session/resume: replaying the history failed: fake pi: get_entries failed',
      })
      expect(withoutAnnouncement(fixture.kinds(start))).toEqual([
        'update:agent_message_chunk',
        'error:session/resume',
        'update:agent_message_chunk',
      ])
    })
  })

  describe('prompts during active work', () => {
    /** Pi's session tree: each stored entry is the child of the one before. */
    let tree: ({ type: 'message'; id: string; parentId: string | null; message: unknown } | FakeCustomEntry)[] = []

    const requireFixture = (): AcpV2TestFixture => {
      if (fixture === undefined) throw new Error('acp v2 test: no fixture')
      return fixture
    }
    const textPrompt = (text: string): unknown[] => [{ type: 'text', text }]
    const callTypes = (): unknown[] => requireFixture().fake.calls.map((call) => call['type'])
    const storeAndReport = (emit: Emit, text: string): void => {
      tree.push({ type: 'message', id: `entry-u${tree.length + 1}`, parentId: tree.at(-1)?.id ?? null, message: { role: 'user', content: text } })
      emit({ type: 'message_start', message: { role: 'user', content: text } } as never)
      emit({ type: 'message_end', message: { role: 'user', content: text } } as never)
    }
    /** Pi starts a run for each prompt, then stores and reports its user message. */
    const runEachPrompt = (emit: Emit): void => {
      const message = String(requireFixture().fake.calls.at(-1)?.['message'])
      emit({ type: 'agent_start' } as never)
      storeAndReport(emit, message)
    }
    /** Pi lands its oldest steered message at a turn boundary. */
    const landSteer = (): void => {
      const { fake } = requireFixture()
      const message = fake.steering[0]
      if (message === undefined) throw new Error('acp v2 test: nothing is steered')
      storeAndReport(fake.emit, message)
    }
    const endTurn = (text: string): void => {
      const { fake } = requireFixture()
      fake.emit({ type: 'message_start', message: { role: 'assistant' } } as never)
      fake.emit(textDelta(text))
      fake.emit(assistantEnd('stop'))
      fake.emit(settled(false))
    }
    /** Waits until Pi queued `count` steers and the adapter has read the acks. */
    const steersAcked = async (count: number): Promise<void> => {
      await vi.waitFor(() => expect(requireFixture().fake.steering).toHaveLength(count))
      await new Promise((resolve) => setImmediate(resolve))
    }
    /** Opens a session whose first prompt is inserted and running a read tool. */
    const openWithToolCall = async (spec: Partial<FakePiSpec> = {}): Promise<string> => {
      fixture = await createAcpV2TestFixture({ entries: () => tree, onPrompt: runEachPrompt, ...spec })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      fixture.fake.emit(toolStart('tc1', 'read', { path: '/a.txt' }))
      await fixture.waitForFrame(isUpdate('tool_call_update'))
      return sessionId
    }
    const finishTool = (): void => {
      requireFixture().fake.emit({ type: 'tool_execution_end', toolCallId: 'tc1', toolName: 'read', result: { content: [] }, isError: false } as never)
    }

    beforeEach(() => {
      tree = []
    })

    it('steers a prompt sent during a tool call into the turn and answers it with its own entry id', async () => {
      const sessionId = await openWithToolCall()
      const opened = requireFixture()
      const start = opened.frames.length
      const content = [{ type: 'text', text: FOLLOW_UP }, IMAGE]

      const id = opened.send(METHOD.prompt, { sessionId, prompt: content })
      await steersAcked(1)
      finishTool()
      landSteer()
      endTurn('Checked both')
      await opened.waitForFrame(isState('idle'))

      expect(opened.fake.calls.find((call) => call['type'] === 'steer')).toEqual({ type: 'steer', message: FOLLOW_UP, images: [IMAGE] })
      // After the first prompt and its id read: the steer, the second id read, then the end-of-turn title and usage.
      expect(callTypes().slice(callTypes().indexOf('steer'))).toEqual(['steer', 'get_entries', 'set_session_name', 'get_session_stats'])
      expect(opened.frames.find(isResponseTo(id))?.['result']).toEqual({ messageId: 'entry-u2' })
      // The response may go out anywhere after its user message.
      expect(updatesOf(transcript(opened, start))).toEqual([
        { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed', rawOutput: { content: [] } },
        { sessionUpdate: 'user_message', messageId: 'entry-u2', content },
        { sessionUpdate: 'agent_message_chunk', messageId: '<uuid-1>', content: { type: 'text', text: 'Checked both' } },
        { sessionUpdate: 'usage_update', used: 1234, size: 200_000, cost: { amount: 0.05, currency: 'USD' } },
        { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage: DEFAULT_TURN_USAGE },
      ])
      const kinds = opened.kinds(start)
      expect(kinds.indexOf('response:session/prompt')).toBeGreaterThan(kinds.indexOf('update:user_message'))
      expect(callTypes()).not.toContain('clear_queue')
    })

    it('answers two steered prompts with their own entry ids when both land before the first id read returns', async () => {
      let entriesHeld = false
      let releaseEntries = (): void => undefined
      const heldEntries = new Promise<void>((resolve) => {
        releaseEntries = resolve
      })
      let landOnSteer = false
      const sessionId = await openWithToolCall({
        onEntries: () => (entriesHeld ? heldEntries : Promise.resolve()),
        // Pi can report a steered message in the same stdout chunk as the steer's ack.
        onSteer: () => {
          if (landOnSteer) landSteer()
        },
      })
      const opened = requireFixture()
      const start = opened.frames.length
      entriesHeld = true
      finishTool()

      landOnSteer = true
      const first = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt('first follow-up') })
      await vi.waitFor(() => expect(callTypes()).toContain('steer'))
      await new Promise((resolve) => setImmediate(resolve))
      landOnSteer = false
      const second = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt('second follow-up') })
      await steersAcked(1)
      landSteer()
      endTurn('Done')
      releaseEntries()
      await opened.waitForFrame(isState('idle'))

      expect(opened.frames.find(isResponseTo(first))?.['result']).toEqual({ messageId: 'entry-u2' })
      expect(opened.frames.find(isResponseTo(second))?.['result']).toEqual({ messageId: 'entry-u3' })
      const messages = opened.frames.slice(start).filter(isUpdate('user_message')).map(updateOf)
      expect(messages.map((message) => message['messageId'])).toEqual(['entry-u2', 'entry-u3'])
      expect(opened.kinds(start).filter((kind) => kind.startsWith('update:'))).toEqual([
        'update:tool_call_update',
        'update:user_message',
        'update:user_message',
        'update:agent_message_chunk',
        'update:usage_update',
        'update:state_update:idle',
      ])
    })

    describe('beside messages an extension queues', () => {
      const EXTENSION_NOTE = 'extension: lint found 2 issues'

      it("answers a steered prompt at its own message, not at an extension's steer that lands first", async () => {
        const sessionId = await openWithToolCall()
        const opened = requireFixture()
        const start = opened.frames.length

        opened.fake.sendUserMessage(EXTENSION_NOTE, 'steer')
        const id = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
        await steersAcked(2)
        finishTool()
        landSteer()
        await new Promise((resolve) => setImmediate(resolve))
        expect(opened.frames.find(isResponseTo(id))).toBeUndefined()
        landSteer()
        endTurn('Done')
        await opened.waitForFrame(isState('idle'))

        expect(opened.frames.find(isResponseTo(id))?.['result']).toEqual({ messageId: 'entry-u3' })
        expect(opened.frames.slice(start).filter(isUpdate('user_message')).map(updateOf)).toEqual([
          { sessionUpdate: 'user_message', messageId: 'entry-u3', content: textPrompt(FOLLOW_UP) },
        ])
        expect(opened.fake.steering).toEqual([])
      })

      it("answers a steered prompt at its own message, not at an extension's follow-up Pi took up as it queued", async () => {
        const sessionId = await openWithToolCall()
        const opened = requireFixture()

        opened.fake.sendUserMessage(EXTENSION_NOTE, 'followUp')
        const id = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
        await steersAcked(1)
        finishTool()
        storeAndReport(opened.fake.emit, EXTENSION_NOTE)
        await new Promise((resolve) => setImmediate(resolve))
        expect(opened.frames.find(isResponseTo(id))).toBeUndefined()
        landSteer()
        endTurn('Done')
        await opened.waitForFrame(isState('idle'))

        expect(opened.frames.find(isResponseTo(id))?.['result']).toEqual({ messageId: 'entry-u3' })
        expect(opened.frames.filter(isUpdate('user_message'))).toHaveLength(2)
      })

      it("takes a steered prompt back from Pi's queue when the run ends after only an extension's steer landed", async () => {
        const sessionId = await openWithToolCall()
        const opened = requireFixture()

        opened.fake.sendUserMessage(EXTENSION_NOTE, 'steer')
        const id = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
        await steersAcked(2)
        finishTool()
        landSteer()
        endTurn('Done')
        await opened.waitForFrame(isState('idle'))
        expect(opened.fake.steering).toEqual([])
        await vi.waitFor(() => expect(opened.fake.calls.filter((call) => call['type'] === 'prompt')).toHaveLength(2))
        endTurn('Checked')
        await vi.waitFor(() => expect(opened.frames.filter(isState('idle'))).toHaveLength(2))

        expect(callTypes()).toContain('clear_queue')
        expect(opened.fake.calls.filter((call) => call['type'] === 'prompt').map((call) => call['message'])).toEqual(['hi', FOLLOW_UP])
        expect(opened.frames.find(isResponseTo(id))?.['result']).toEqual({ messageId: 'entry-u3' })
      })

      it("answers a steered prompt -32800 once when session/cancel clears it with an extension's steer", async () => {
        const sessionId = await openWithToolCall()
        const opened = requireFixture()

        opened.fake.sendUserMessage(EXTENSION_NOTE, 'steer')
        const steered = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
        await steersAcked(2)
        await opened.notify(METHOD.cancel, { sessionId })
        const response = await opened.waitForFrame(isResponseTo(steered))
        opened.fake.emit(settled(true))
        await opened.waitForFrame(isState('idle'))
        await new Promise((resolve) => setImmediate(resolve))

        expect(response['error']).toMatchObject(CANCELLED)
        expect(opened.frames.filter(isResponseTo(steered))).toHaveLength(1)
        expect(opened.fake.steering).toEqual([])
        expect(opened.fake.calls.filter((call) => call['type'] === 'prompt')).toHaveLength(1)
      })
    })

    it('holds a built-in command and every prompt after it, then runs each as its own run in order', async () => {
      const sessionId = await openWithToolCall()
      const opened = requireFixture()
      const start = opened.frames.length

      const command = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt('/session') })
      const after = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
      await new Promise((resolve) => setImmediate(resolve))
      finishTool()
      endTurn('Done')
      await vi.waitFor(() => expect(opened.fake.calls.filter((call) => call['type'] === 'prompt')).toHaveLength(2))
      endTurn('Checked')
      await vi.waitFor(() => expect(opened.frames.filter(isState('idle'))).toHaveLength(3))

      expect(callTypes()).not.toContain('steer')
      expect(opened.fake.calls.filter((call) => call['type'] === 'prompt').map((call) => call['message'])).toEqual(['hi', FOLLOW_UP])
      const kinds = opened.kinds(start)
      expect(kinds.filter((kind) => kind.startsWith('update:'))).toEqual([
        'update:tool_call_update',
        'update:agent_message_chunk',
        'update:usage_update',
        'update:state_update:idle',
        'update:user_message',
        'update:state_update:running',
        'update:agent_message_chunk',
        'update:state_update:idle',
        'update:user_message',
        'update:state_update:running',
        'update:agent_message_chunk',
        'update:usage_update',
        'update:state_update:idle',
      ])
      // Each held prompt is answered within its own run.
      const idles = kinds.flatMap((kind, index) => (kind === 'update:state_update:idle' ? [index] : []))
      const answered = [command, after].map((id) => opened.frames.indexOf(opened.frames.find(isResponseTo(id)) ?? {}) - start)
      expect(answered[0]).toBeGreaterThan(idles[0] ?? Infinity)
      expect(answered[0]).toBeLessThan(idles[1] ?? -1)
      expect(answered[1]).toBeGreaterThan(idles[1] ?? Infinity)
      expect(opened.frames.find(isResponseTo(after))?.['result']).toEqual({ messageId: 'entry-u2' })
      expect(opened.frames.find(isResponseTo(command))?.['result']).toMatchObject({ messageId: expect.any(String) })
    })

    it('holds a prompt Pi refuses to steer and runs it once the turn ends', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const sessionId = await openWithToolCall({
        commands: [...defaultFakePiSpec().commands, { name: 'deploy', source: 'extension', sourceInfo: UNREAD_SOURCE_INFO }],
        promptDisposition: (message) => (message.startsWith('/deploy') ? 'handled' : 'started'),
        onPrompt: (emit) => {
          if (!String(requireFixture().fake.calls.at(-1)?.['message']).startsWith('/deploy')) runEachPrompt(emit)
        },
      })
      const opened = requireFixture()

      const id = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt('/deploy now') })
      await vi.waitFor(() => expect(callTypes()).toContain('steer'))
      finishTool()
      endTurn('Done')
      const response = await opened.waitForFrame(isResponseTo(id))
      await vi.waitFor(() => expect(opened.frames.filter(isState('idle'))).toHaveLength(2))

      expect(response['result']).toMatchObject({ messageId: expect.any(String) })
      expect(opened.fake.calls.filter((call) => call['type'] === 'prompt').map((call) => call['message'])).toEqual(['hi', '/deploy now'])
      expect(opened.fake.steering).toEqual([])
    })

    it('takes a steered prompt back from Pi when the turn ends before it lands, and runs it next', async () => {
      const sessionId = await openWithToolCall()
      const opened = requireFixture()
      const start = opened.frames.length

      const id = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
      await steersAcked(1)
      finishTool()
      endTurn('Done')
      await vi.waitFor(() => expect(opened.fake.calls.filter((call) => call['type'] === 'prompt')).toHaveLength(2))
      endTurn('Checked')
      await vi.waitFor(() => expect(opened.frames.filter(isState('idle'))).toHaveLength(2))

      const types = callTypes()
      expect(types.indexOf('clear_queue')).toBeGreaterThan(types.indexOf('steer'))
      expect(types.lastIndexOf('prompt')).toBeGreaterThan(types.indexOf('clear_queue'))
      expect(opened.frames.find(isResponseTo(id))?.['result']).toEqual({ messageId: 'entry-u2' })
      expect(opened.kinds(start).slice(3)).toEqual([
        'update:state_update:idle',
        'update:user_message',
        'update:state_update:running',
        'response:session/prompt',
        'update:agent_message_chunk',
        'update:usage_update',
        'update:state_update:idle',
      ])
    })

    it('runs a steered prompt next on a relaunched Pi when a launch env request stops the subprocess as the turn ends', async () => {
      const sessionId = await openWithToolCall()
      const opened = requireFixture()

      const id = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
      await steersAcked(1)
      await opened.request(LAUNCH_ENV_METHOD, { env: {}, unset: ['DEEPSEEK_API_KEY'], hideProviders: [] })
      finishTool()
      endTurn('Done')
      await vi.waitFor(() => expect(opened.fake.calls.filter((call) => call['type'] === 'prompt')).toHaveLength(2))
      endTurn('Checked')
      await vi.waitFor(() => expect(opened.frames.filter(isState('idle'))).toHaveLength(2))

      expect(opened.fake.spawns).toHaveLength(2)
      expect(callTypes()).not.toContain('clear_queue')
      expect(opened.frames.find(isResponseTo(id))?.['result']).toEqual({ messageId: 'entry-u2' })
    })

    it("answers -32800 to a cancelled steered prompt that no clear of Pi's queue accounts for", async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const sessionId = await openWithToolCall({ failOn: 'clear_queue' })
      const opened = requireFixture()

      const steered = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
      await steersAcked(1)
      await opened.notify(METHOD.cancel, { sessionId })
      await vi.waitFor(() => expect(callTypes()).toContain('abort'))
      opened.fake.emit(settled(true))

      expect((await opened.waitForFrame(isResponseTo(steered)))['error']).toMatchObject(CANCELLED)
      await opened.waitForFrame(isState('idle'))
    })

    it('cancels a steered and a held prompt with -32800, clearing Pi\'s queue just ahead of the abort', async () => {
      const sessionId = await openWithToolCall()
      const opened = requireFixture()

      const callsBefore = opened.fake.calls.length
      const steered = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
      await steersAcked(1)
      const held = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt('/session') })
      await new Promise((resolve) => setImmediate(resolve))
      await opened.notify(METHOD.cancel, { sessionId })
      const responses = await Promise.all([opened.waitForFrame(isResponseTo(steered)), opened.waitForFrame(isResponseTo(held))])
      opened.fake.emit(settled(true))
      await opened.waitForFrame(isState('idle'))
      await new Promise((resolve) => setImmediate(resolve))

      // The cancelled turn still reads its title and usage; nothing runs after it.
      expect(callTypes().slice(callsBefore)).toEqual(['steer', 'clear_queue', 'abort', 'set_session_name', 'get_session_stats'])
      expect(responses.map((response) => response['error'])).toEqual([
        expect.objectContaining(CANCELLED),
        expect.objectContaining(CANCELLED),
      ])
      expect(updateOf(opened.frames.at(-1) ?? {})).toMatchObject({ state: 'idle', stopReason: 'cancelled' })
      expect(opened.fake.calls.filter((call) => call['type'] === 'prompt')).toHaveLength(1)
    })

    it('answers every pending prompt -32800 on close, with idle cancelled ahead of the close response and nothing after it', async () => {
      const sessionId = await openWithToolCall()
      const opened = requireFixture()

      const steered = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
      await steersAcked(1)
      const held = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt('/session') })
      await new Promise((resolve) => setImmediate(resolve))
      const start = opened.frames.length
      const closed = await opened.request(METHOD.close, { sessionId })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(closed['result']).toEqual({})
      expect(opened.kinds(start)).toEqual([
        'update:tool_call_update',
        'update:state_update:idle',
        'error:session/prompt',
        'error:session/prompt',
        'response:session/close',
      ])
      expect([opened.frames.find(isResponseTo(steered))?.['error'], opened.frames.find(isResponseTo(held))?.['error']]).toEqual([
        expect.objectContaining(CANCELLED),
        expect.objectContaining(CANCELLED),
      ])
      expect(callTypes()).not.toContain('clear_queue')
    })

    it('honours $/cancel_request for a held prompt, and for a steered one neither withdraws it nor aborts the turn', async () => {
      const sessionId = await openWithToolCall()
      const opened = requireFixture()

      const steered = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
      await steersAcked(1)
      const held = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt('/session') })
      await new Promise((resolve) => setImmediate(resolve))
      await opened.notify(acpV2.methods.protocol.cancelRequest, { requestId: held })
      await opened.notify(acpV2.methods.protocol.cancelRequest, { requestId: steered })
      const heldResponse = await opened.waitForFrame(isResponseTo(held))
      finishTool()
      landSteer()
      endTurn('Done')
      await opened.waitForFrame(isState('idle'))
      await new Promise((resolve) => setImmediate(resolve))

      expect(heldResponse['error']).toMatchObject(CANCELLED)
      expect(opened.frames.find(isResponseTo(steered))?.['result']).toEqual({ messageId: 'entry-u2' })
      expect(callTypes()).not.toContain('abort')
      expect(opened.frames.filter(isState('idle'))).toHaveLength(1)
      expect(opened.fake.calls.filter((call) => call['type'] === 'prompt')).toHaveLength(1)
    })

    it('answers every pending prompt with the error when the subprocess dies', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const sessionId = await openWithToolCall()
      const opened = requireFixture()

      const steered = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
      await steersAcked(1)
      const held = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt('/session') })
      await new Promise((resolve) => setImmediate(resolve))
      opened.fake.exit(new Error('fake pi: the subprocess exited'))
      const responses = await Promise.all([opened.waitForFrame(isResponseTo(steered)), opened.waitForFrame(isResponseTo(held))])
      await opened.waitForFrame(isState('idle'))

      const exited = { code: -32_603, message: 'fake pi: the subprocess exited' }
      expect(responses.map((response) => response['error'])).toEqual([expect.objectContaining(exited), expect.objectContaining(exited)])
      expect(updateOf(opened.frames.filter(isState('idle')).at(-1) ?? {})).toMatchObject({ stopReason: 'error' })
      expect(callTypes()).not.toContain('clear_queue')
    })

    describe('prompt keys', () => {
      const KEY = 'key-0b6f3c1e'
      const keyed = (sessionId: string, prompt: unknown[] = PROMPT): Record<string, unknown> => ({ sessionId, prompt, idempotencyKey: KEY })
      const appendEntry = (entry: FakeCustomEntry): void => {
        tree.push(entry)
      }
      const keyCommandMessage = (messageId: string): string =>
        `/${PROMPT_KEY_COMMAND} ${JSON.stringify({ key: KEY, messageId, sessionId: TEST_SESSION_ID })}`
      const keyCommand = (messageId: string): Record<string, unknown> => ({ type: 'prompt', message: keyCommandMessage(messageId) })
      const isKeyCommand = (call: Record<string, unknown>): boolean =>
        call['type'] === 'prompt' && String(call['message']).startsWith(`/${PROMPT_KEY_COMMAND} `)
      const keyCommands = (): Record<string, unknown>[] => requireFixture().fake.calls.filter(isKeyCommand)
      /** The prompts Pi got as user input, not the key command. */
      const userPrompts = (): unknown[] =>
        requireFixture()
          .fake.calls.filter((call) => call['type'] === 'prompt' && !isKeyCommand(call))
          .map((call) => call['message'])
      /** Pi's RPC calls from `from` on, a prompt as its message. */
      const rpcSequence = (from: number): unknown[] =>
        requireFixture()
          .fake.calls.slice(from)
          .map((call) => (call['type'] === 'prompt' ? `prompt ${String(call['message'])}` : call['type']))
      const openKeyed = async (spec: Partial<FakePiSpec> = {}): Promise<string> => {
        fixture = await createAcpV2TestFixture({ entries: () => tree, onPrompt: runEachPrompt, appendEntry, ...spec })
        return await fixture.newSession()
      }

      it('stores the key with the entry id it answers, sends it nowhere else, and answers a retry with that id alone', async () => {
        const sessionId = await openKeyed()
        const opened = requireFixture()
        const callsBefore = opened.fake.calls.length
        const start = opened.frames.length

        const response = await opened.request(METHOD.prompt, keyed(sessionId))
        endTurn('Done')
        await opened.waitForFrame(isState('idle'))
        const retryStart = opened.frames.length
        const callsBeforeRetry = opened.fake.calls.length
        const retry = await opened.request(METHOD.prompt, keyed(sessionId))

        expect(response['result']).toEqual({ messageId: 'entry-u1' })
        expect(rpcSequence(callsBefore)).toEqual([
          'get_entries',
          'get_session_stats',
          'prompt hi',
          'get_entries',
          `prompt ${keyCommandMessage('entry-u1')}`,
          'set_session_name',
          'get_session_stats',
        ])
        expect(tree[1]).toMatchObject({
          type: 'custom',
          customType: PROMPT_KEY_ENTRY_TYPE,
          data: { key: KEY, messageId: 'entry-u1', sessionId: TEST_SESSION_ID },
          parentId: 'entry-u1',
        })
        expect(opened.kinds(start).slice(0, retryStart - start)).toEqual([
          'update:user_message',
          'update:state_update:running',
          'response:session/prompt',
          'update:agent_message_chunk',
          'update:usage_update',
          'update:state_update:idle',
        ])
        expect(retry['result']).toEqual({ messageId: 'entry-u1' })
        expect(opened.fake.calls.length).toBe(callsBeforeRetry)
        expect(opened.kinds(retryStart)).toEqual(['response:session/prompt'])
        expect(JSON.stringify(opened.frames)).not.toContain(KEY)
      })

      it('answers a retry sent before the first is inserted when the first is answered, with one prompt to Pi', async () => {
        const sessionId = await openKeyed({ onPrompt: () => undefined })
        const opened = requireFixture()

        const first = opened.send(METHOD.prompt, keyed(sessionId))
        await vi.waitFor(() => expect(userPrompts()).toHaveLength(1))
        const retry = opened.send(METHOD.prompt, keyed(sessionId))
        await new Promise((resolve) => setImmediate(resolve))
        runEachPrompt(opened.fake.emit)
        const responses = await Promise.all([opened.waitForFrame(isResponseTo(first)), opened.waitForFrame(isResponseTo(retry))])
        endTurn('Done')
        await opened.waitForFrame(isState('idle'))

        expect(responses.map((response) => response['result'])).toEqual([{ messageId: 'entry-u1' }, { messageId: 'entry-u1' }])
        expect(userPrompts()).toEqual(['hi'])
        expect(keyCommands()).toEqual([keyCommand('entry-u1')])
        expect(opened.frames.filter(isUpdate('user_message'))).toHaveLength(1)
      })

      it('answers the first request and a retry of a prompt that fails before insertion with its error, leaving the key unused', async () => {
        let reportPrompts = false
        const sessionId = await openKeyed({ onPrompt: (emit) => (reportPrompts ? runEachPrompt(emit) : undefined) })
        const opened = requireFixture()

        const first = opened.send(METHOD.prompt, keyed(sessionId))
        await vi.waitFor(() => expect(userPrompts()).toHaveLength(1))
        const retry = opened.send(METHOD.prompt, keyed(sessionId))
        await new Promise((resolve) => setImmediate(resolve))
        opened.fake.emit({ type: 'agent_start' } as never)
        opened.fake.emit(assistantEnd('error', 'provider exploded'))
        opened.fake.emit(settled(false))
        const failed = await Promise.all([opened.waitForFrame(isResponseTo(first)), opened.waitForFrame(isResponseTo(retry))])
        reportPrompts = true
        const later = await opened.request(METHOD.prompt, keyed(sessionId))
        endTurn('Done')
        await opened.waitForFrame(isState('idle'))

        const error = { code: -32_603, message: 'provider exploded' }
        expect(failed.map((response) => response['error'])).toEqual([expect.objectContaining(error), expect.objectContaining(error)])
        expect(later['result']).toEqual({ messageId: 'entry-u1' })
        expect(userPrompts()).toEqual(['hi', 'hi'])
        expect(keyCommands()).toEqual([keyCommand('entry-u1')])
      })

      it('fails a keyed prompt whose key read fails, and reads the keys again for the next', async () => {
        const sessionId = await openKeyed({ failOnce: 'get_entries' })
        const opened = requireFixture()

        const failed = await opened.request(METHOD.prompt, keyed(sessionId))
        const next = await opened.request(METHOD.prompt, keyed(sessionId))
        endTurn('Done')
        await opened.waitForFrame(isState('idle'))

        expect(failed['error']).toMatchObject({
          code: -32_603,
          message: "session/prompt: reading the session's prompt keys failed: fake pi: get_entries failed once",
        })
        expect(next['result']).toEqual({ messageId: 'entry-u1' })
        expect(userPrompts()).toEqual(['hi'])
      })

      it('answers -32800 to every prompt waiting on the key read when session/cancel lands', async () => {
        let releaseEntries = (): void => undefined
        const entriesHeld = new Promise<void>((resolve) => {
          releaseEntries = resolve
        })
        const sessionId = await openKeyed({ onEntries: () => entriesHeld })
        const opened = requireFixture()

        const first = opened.send(METHOD.prompt, keyed(sessionId))
        const unkeyed = opened.send(METHOD.prompt, { sessionId, prompt: textPrompt(FOLLOW_UP) })
        await vi.waitFor(() => expect(callTypes()).toContain('get_entries'))
        await opened.notify(METHOD.cancel, { sessionId })
        await new Promise((resolve) => setImmediate(resolve))
        releaseEntries()
        const responses = await Promise.all([opened.waitForFrame(isResponseTo(first)), opened.waitForFrame(isResponseTo(unkeyed))])

        expect(responses.map((response) => response['error'])).toEqual([expect.objectContaining(CANCELLED), expect.objectContaining(CANCELLED)])
        expect(userPrompts()).toEqual([])
      })

      it("keeps the key of a prompt answered with a minted id in memory only, since no replay reports that id", async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        let entriesReads = 0
        const sessionId = await openKeyed({
          // The key read succeeds; the inserted message's id read fails.
          onEntries: () => (entriesReads++ === 1 ? Promise.reject(new Error('fake pi: get_entries failed')) : Promise.resolve()),
        })
        const opened = requireFixture()

        const response = await opened.request(METHOD.prompt, keyed(sessionId))
        endTurn('Done')
        await opened.waitForFrame(isState('idle'))
        const retry = await opened.request(METHOD.prompt, keyed(sessionId))

        expect(response['result']).toMatchObject({ messageId: expect.stringMatching(/^[0-9a-f-]{36}$/) })
        expect(retry['result']).toEqual(response['result'])
        expect(keyCommands()).toEqual([])
      })

      it.each([
        { failure: 'Pi does not list the key command', keyExtension: {}, sent: [], logLine: 'Pi did not list the key command' },
        {
          failure: "the key command's handler throws, which Pi still acks handled",
          keyExtension: { appendEntry, keyCommandThrows: true },
          sent: [keyCommand('entry-u1')],
          logLine: 'Pi ran the key command without storing its entry',
        },
      ])('answers a keyed prompt with its entry id and recognizes a retry on the same connection when $failure', async ({ keyExtension, sent, logLine }) => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        fixture = await createAcpV2TestFixture({ entries: () => tree, onPrompt: runEachPrompt, ...keyExtension })
        const sessionId = await fixture.newSession()

        const response = await fixture.request(METHOD.prompt, keyed(sessionId))
        endTurn('Done')
        await fixture.waitForFrame(isState('idle'))
        const callsBeforeRetry = fixture.fake.calls.length
        const retry = await fixture.request(METHOD.prompt, keyed(sessionId))

        expect(response['result']).toEqual({ messageId: 'entry-u1' })
        expect(keyCommands()).toEqual(sent)
        expect(userPrompts()).toEqual(['hi'])
        expect(retry['result']).toEqual({ messageId: 'entry-u1' })
        expect(fixture.fake.calls.length).toBe(callsBeforeRetry)
        expect(JSON.stringify(logged.mock.calls)).toContain(logLine)
        expect(JSON.stringify(logged.mock.calls)).not.toContain(KEY)
      })

      it("stores a steered prompt's key mid-turn with the steered message's entry id", async () => {
        const sessionId = await openWithToolCall({ appendEntry })
        const opened = requireFixture()
        const callsBefore = opened.fake.calls.length

        const id = opened.send(METHOD.prompt, keyed(sessionId, textPrompt(FOLLOW_UP)))
        await steersAcked(1)
        finishTool()
        landSteer()
        const response = await opened.waitForFrame(isResponseTo(id))
        expect(keyCommands()).toEqual([keyCommand('entry-u2')])
        endTurn('Checked both')
        await opened.waitForFrame(isState('idle'))

        expect(response['result']).toEqual({ messageId: 'entry-u2' })
        expect(rpcSequence(callsBefore).slice(0, 4)).toEqual([
          'get_entries',
          'steer',
          'get_entries',
          `prompt ${keyCommandMessage('entry-u2')}`,
        ])
        expect(tree.map((entry) => entry.id)).toEqual(['entry-u1', 'entry-u2', 'entry-k3'])
      })

      it('recognizes the key of a built-in command on the same connection without storing it in Pi', async () => {
        const sessionId = await openKeyed()
        const opened = requireFixture()

        const first = await opened.request(METHOD.prompt, keyed(sessionId, textPrompt('/session')))
        await opened.waitForFrame(isState('idle'))
        const start = opened.frames.length
        const retry = await opened.request(METHOD.prompt, keyed(sessionId, textPrompt('/session')))

        expect(first['result']).toMatchObject({ messageId: expect.any(String) })
        expect(retry['result']).toEqual(first['result'])
        expect(opened.kinds(start)).toEqual(['response:session/prompt'])
        expect(keyCommands()).toEqual([])
      })

      it("answers a retry on a resumed session from the keys in Pi's store, without prompting Pi or echoing the key", async () => {
        const data = { key: KEY, messageId: USER_ENTRY_ID, sessionId: 'sess-1' }
        const keyEntry = { type: 'custom', customType: PROMPT_KEY_ENTRY_TYPE, data, id: 'entry-k2', parentId: USER_ENTRY_ID }
        fixture = await createAcpV2TestFixture({ messages: [USER_ENTRY.message], entries: [USER_ENTRY, keyEntry] })
        fixture.storeSession('sess-1')
        await fixture.request(METHOD.resume, { sessionId: 'sess-1', cwd: fixture.cwd, mcpServers: [], replayFrom: { type: 'start' } })
        await fixture.waitForFrame(isUpdate('available_commands_update'))
        const start = fixture.frames.length

        const retry = await fixture.request(METHOD.prompt, keyed('sess-1'))

        expect(retry['result']).toEqual({ messageId: USER_ENTRY_ID })
        expect(fixture.kinds(start)).toEqual(['response:session/prompt'])
        expect(fixture.fake.calls.filter((call) => call['type'] === 'prompt')).toEqual([])
        expect(fixture.frames.filter(isUpdate('user_message'))).toHaveLength(1)
        expect(JSON.stringify(fixture.frames)).not.toContain(KEY)
      })

      it('answers a held keyed prompt and its retry -32800 on session/cancel, leaving the key unused', async () => {
        const sessionId = await openWithToolCall({ appendEntry })
        const opened = requireFixture()

        const held = opened.send(METHOD.prompt, keyed(sessionId, textPrompt('/session')))
        const retry = opened.send(METHOD.prompt, keyed(sessionId, textPrompt('/session')))
        await new Promise((resolve) => setImmediate(resolve))
        await opened.notify(METHOD.cancel, { sessionId })
        const cancelled = await Promise.all([opened.waitForFrame(isResponseTo(held)), opened.waitForFrame(isResponseTo(retry))])
        opened.fake.emit(settled(true))
        await opened.waitForFrame(isState('idle'))
        const start = opened.frames.length
        const again = await opened.request(METHOD.prompt, keyed(sessionId, textPrompt('/session')))

        expect(cancelled.map((response) => response['error'])).toEqual([expect.objectContaining(CANCELLED), expect.objectContaining(CANCELLED)])
        expect(again['result']).toMatchObject({ messageId: expect.any(String) })
        expect(opened.kinds(start).slice(0, 2)).toEqual(['update:user_message', 'update:state_update:running'])
      })

      it('withdraws a held keyed prompt on $/cancel_request for its retry, answering both -32800', async () => {
        const sessionId = await openWithToolCall({ appendEntry })
        const opened = requireFixture()

        const held = opened.send(METHOD.prompt, keyed(sessionId, textPrompt('/session')))
        const retry = opened.send(METHOD.prompt, keyed(sessionId, textPrompt('/session')))
        await new Promise((resolve) => setImmediate(resolve))
        await opened.notify(acpV2.methods.protocol.cancelRequest, { requestId: retry })
        const cancelled = await Promise.all([opened.waitForFrame(isResponseTo(held)), opened.waitForFrame(isResponseTo(retry))])
        finishTool()
        endTurn('Done')
        await opened.waitForFrame(isState('idle'))
        await new Promise((resolve) => setImmediate(resolve))

        expect(cancelled.map((response) => response['error'])).toEqual([expect.objectContaining(CANCELLED), expect.objectContaining(CANCELLED)])
        expect(opened.frames.filter(isState('idle'))).toHaveLength(1)
        expect(userPrompts()).toEqual(['hi'])
      })

      it("never advertises the adapter's own prompt key and kill commands", async () => {
        const adapterCommands = [PROMPT_KEY_COMMAND, BASH_KILL_COMMAND].map((name) => ({ name, source: 'extension', sourceInfo: UNREAD_SOURCE_INFO }))
        fixture = await createAcpV2TestFixture({ commands: [...defaultFakePiSpec().commands, ...adapterCommands] })

        const created = await fixture.request(METHOD.new, { cwd: ABS_CWD })

        const commands = (created['result'] as { availableCommands: { name: string }[] }).availableCommands
        expect(commands.map((command) => command.name)).toEqual(['name', 'session', 'compact', 'review'])
      })
    })
  })

  describe('shell terminals', () => {
    const endTurn = async (opened: AcpV2TestFixture): Promise<void> => {
      const idle = opened.frames.filter(isState('idle')).length
      opened.fake.emit(assistantEnd('stop'))
      opened.fake.emit(settled(false))
      await vi.waitFor(() => expect(opened.frames.filter(isState('idle')).length).toBe(idle + 1))
    }

    it('streams a foreground call from its log into a terminal announced ahead of its tool call', async () => {
      fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const start = fixture.frames.length
      const call = shellCall(fixture.cwd, 'tc1', false)

      runShell(fixture.fake, call, 'one\ntwo\n')
      await endTurn(fixture)

      expect(updatesOf(transcript(fixture, start))).toEqual([
        ...terminalAnnounced(fixture.cwd, 'tc1'),
        { sessionUpdate: 'terminal_output_chunk', terminalId: 'tc1', data: base64('one\ntwo\n') },
        { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed', rawOutput: call.result },
        { sessionUpdate: 'terminal_update', terminalId: 'tc1', exitStatus: { exitCode: 0 }, capabilities: null },
        expect.objectContaining({ sessionUpdate: 'usage_update' }),
        { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage: DEFAULT_TURN_USAGE },
      ])
    })

    it('lists a backgrounded terminal as background work from its backgrounded end until its exit, reported while idle', async () => {
      fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
      const sessionId = await fixture.newSession()
      const start = fixture.frames.length
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const call = shellCall(fixture.cwd, 'tc1', true)

      runShell(fixture.fake, call, 'ready\n')
      await endTurn(fixture)
      appendFileSync(call.result.details.logPath, 'stopped\n')
      fixture.fake.emit({ type: 'entry_appended', entry: exitEntry(call, 0) } as never)
      await fixture.waitForFrame((frame) => isState('idle')(frame) && updateOf(frame)['usage'] === undefined)

      expect(transcript(fixture, start)).toEqual([
        { sessionUpdate: 'user_message', messageId: USER_ENTRY_ID, content: PROMPT },
        { sessionUpdate: 'state_update', state: 'running' },
        { result: { messageId: USER_ENTRY_ID } },
        ...terminalAnnounced(fixture.cwd, 'tc1'),
        { sessionUpdate: 'terminal_output_chunk', terminalId: 'tc1', data: base64('ready\n') },
        ...terminalBackgrounded(call),
        { sessionUpdate: 'state_update', state: 'running', background: listedTerminals('tc1') },
        expect.objectContaining({ sessionUpdate: 'usage_update' }),
        { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage: DEFAULT_TURN_USAGE, background: listedTerminals('tc1') },
        { sessionUpdate: 'terminal_output_chunk', terminalId: 'tc1', data: base64('stopped\n') },
        { sessionUpdate: 'terminal_update', terminalId: 'tc1', exitStatus: { exitCode: 0 }, capabilities: null },
        { sessionUpdate: 'state_update', state: 'idle', background: [] },
      ])
    })

    it('cancels a background terminal through the kill command, and refuses one not running in the background', async () => {
      const killed: string[] = []
      fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn, bashKill: (toolCallId) => killed.push(toolCallId) })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const background = shellCall(fixture.cwd, 'tc2', true)
      runShell(fixture.fake, shellCall(fixture.cwd, 'tc1', false), 'built\n')
      runShell(fixture.fake, background, 'serving\n')
      await endTurn(fixture)
      const start = fixture.frames.length

      const cancelled = await fixture.request(METHOD.cancelTerminal, { sessionId, terminalId: 'tc2' })
      fixture.fake.emit({ type: 'entry_appended', entry: exitEntry(background, null) } as never)
      await vi.waitFor(() => expect(fixture?.kinds(start)).toContain('update:state_update:idle'))
      const refused = await Promise.all(
        ['tc1', 'tc2', 'tc-unknown'].map((terminalId) => fixture?.request(METHOD.cancelTerminal, { sessionId, terminalId })),
      )

      expect(cancelled['result']).toEqual({})
      expect(killed).toEqual(['tc2'])
      expect(transcript(fixture, start)).toEqual([
        { result: {} },
        { sessionUpdate: 'terminal_update', terminalId: 'tc2', exitStatus: {}, capabilities: null },
        { sessionUpdate: 'state_update', state: 'idle', background: [] },
        ...refused.map(() => ({ error: expect.objectContaining({ code: -32_602 }) })),
      ])
    })

    it('refuses a cancel of a terminal whose exit frame is still held behind a prompt, without prompting Pi', async () => {
      const killed: string[] = []
      let entriesReads = 0
      let releaseEntries = (): void => undefined
      const entriesHeld = new Promise<void>((resolve) => {
        releaseEntries = resolve
      })
      fixture = await createAcpV2TestFixture({
        entries: [USER_ENTRY],
        onPrompt: startTurn,
        // The second prompt's user message id read is held, and with it every frame after its insertion.
        onEntries: () => (entriesReads++ === 0 ? Promise.resolve() : entriesHeld),
        bashKill: (toolCallId) => killed.push(toolCallId),
      })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const call = shellCall(fixture.cwd, 'tc1', true)
      runShell(fixture.fake, call, 'serving\n')
      await endTurn(fixture)
      fixture.send(METHOD.prompt, { sessionId, prompt: PROMPT })
      await vi.waitFor(() => expect(entriesReads).toBe(2))
      fixture.fake.emit({ type: 'entry_appended', entry: exitEntry(call, 0) } as never)

      const refused = await fixture.request(METHOD.cancelTerminal, { sessionId, terminalId: 'tc1' })
      releaseEntries()
      await endTurn(fixture)

      expect(refused['error']).toMatchObject({ code: -32_602 })
      expect(killed).toEqual([])
    })

    it('fails a cancel without prompting Pi when Pi did not list the kill command', async () => {
      fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      runShell(fixture.fake, shellCall(fixture.cwd, 'tc1', true), 'serving\n')
      await endTurn(fixture)
      const prompts = fixture.fake.calls.filter((call) => call['type'] === 'prompt').length

      const failed = await fixture.request(METHOD.cancelTerminal, { sessionId, terminalId: 'tc1' })

      expect(failed['error']).toMatchObject({ code: -32_603, message: expect.stringContaining('Pi did not list the kill command') })
      expect(fixture.fake.calls.filter((call) => call['type'] === 'prompt')).toHaveLength(prompts)
    })

    it('replays an ended and a still-running background terminal, listing only the running one in the state snapshot', async () => {
      const entries: unknown[] = [USER_ENTRY]
      const messages: unknown[] = [USER_ENTRY.message]
      fixture = await createAcpV2TestFixture({ entries: () => entries, messages, onPrompt: startTurn })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const running = shellCall(fixture.cwd, 'tc1', true)
      const ended = shellCall(fixture.cwd, 'tc2', true)
      runShell(fixture.fake, running, 'up\n')
      runShell(fixture.fake, ended, 'build\n')
      await endTurn(fixture)
      entries.push(exitEntry(ended, 3))
      fixture.fake.emit({ type: 'entry_appended', entry: exitEntry(ended, 3) } as never)
      messages.push(
        { role: 'assistant', content: [running, ended].map((call) => ({ type: 'toolCall', id: call.toolCallId, name: 'bash', arguments: { command: SHELL_COMMAND } })), timestamp: 2 },
        ...[running, ended].map((call) => ({ role: 'toolResult', toolCallId: call.toolCallId, toolName: 'bash', ...call.result, isError: false, timestamp: 3 })),
      )
      await fixture.waitForFrame((frame) => isUpdate('terminal_update')(frame) && updateOf(frame)['exitStatus'] !== undefined)
      const start = fixture.frames.length

      await fixture.request(METHOD.resume, { sessionId, cwd: fixture.cwd, replayFrom: { type: 'start' } })

      const frames = transcript(fixture, start) as Record<string, unknown>[]
      expect(frames.filter((frame) => frame['sessionUpdate'] !== 'available_commands_update').slice(0, -1)).toEqual([
        { sessionUpdate: 'user_message', messageId: USER_ENTRY_ID, content: PROMPT },
        ...terminalAnnounced(fixture.cwd, 'tc1'),
        ...terminalAnnounced(fixture.cwd, 'tc2'),
        { sessionUpdate: 'terminal_update', terminalId: 'tc1', output: { data: base64('up\n') } },
        ...terminalBackgrounded(running),
        { sessionUpdate: 'terminal_update', terminalId: 'tc2', output: { data: base64('build\n') } },
        ...terminalBackgrounded(ended),
        { sessionUpdate: 'terminal_update', terminalId: 'tc2', exitStatus: { exitCode: 3 }, capabilities: null },
        { sessionUpdate: 'replay_complete' },
        { sessionUpdate: 'state_update', state: 'idle', background: listedTerminals('tc1') },
      ])
    })

    it('announces from the store a running terminal whose call a compaction cut from the replayed history', async () => {
      const entries: unknown[] = [USER_ENTRY]
      fixture = await createAcpV2TestFixture({
        entries: () => entries,
        messages: [{ role: 'compactionSummary', summary: 'Started the dev server.', tokensBefore: 50_000, timestamp: 4 }],
        onPrompt: startTurn,
      })
      const sessionId = await fixture.newSession()
      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      const running = shellCall(fixture.cwd, 'tc1', true)
      runShell(fixture.fake, running, 'up\n')
      await endTurn(fixture)
      entries.push(
        { type: 'message', id: 'entry-a1', parentId: USER_ENTRY_ID, message: { role: 'assistant', content: [{ type: 'text', text: 'Starting it.' }, { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: SHELL_COMMAND } }], timestamp: 2 } },
        { type: 'message', id: 'entry-r1', parentId: 'entry-a1', message: { role: 'toolResult', toolCallId: 'tc1', toolName: 'bash', ...running.result, isError: false, timestamp: 3 } },
      )
      const start = fixture.frames.length

      await fixture.request(METHOD.resume, { sessionId, cwd: fixture.cwd, replayFrom: { type: 'start' } })

      const frames = transcript(fixture, start) as Record<string, unknown>[]
      expect(frames.filter((frame) => frame['sessionUpdate'] !== 'available_commands_update').slice(0, -1)).toEqual([
        ...terminalAnnounced(fixture.cwd, 'tc1'),
        { sessionUpdate: 'terminal_update', terminalId: 'tc1', output: { data: base64('up\n') } },
        ...terminalBackgrounded(running),
        { sessionUpdate: 'replay_complete' },
        { sessionUpdate: 'state_update', state: 'idle', background: listedTerminals('tc1') },
      ])
    })
  })

  describe('a run Pi starts with no prompt', () => {
    const CUSTOM_MESSAGE = { role: 'custom', customType: 'subagent-result', content: 'The subagent finished', display: true }
    const SYSTEM_MESSAGE = { role: 'system', content: 'You are Pi.', timestamp: 0 }

    /** The opening frames Pi sends for a run an extension triggers with a custom message. */
    const selfStart = (emit: Emit): void => {
      emit({ type: 'agent_start' } as never)
      emit({ type: 'turn_start' } as never)
      for (const message of [SYSTEM_MESSAGE, CUSTOM_MESSAGE]) {
        emit({ type: 'message_start', message } as never)
        emit({ type: 'message_end', message } as never)
      }
    }
    const reply = (emit: Emit, text: string): void => {
      emit({ type: 'message_start', message: { role: 'assistant' } } as never)
      emit(textDelta(text))
    }
    const end = (emit: Emit): void => {
      emit(assistantEnd('stop'))
      emit(settled(false))
    }

    const finishRead = (emit: Emit): void =>
      emit({ type: 'tool_execution_end', toolCallId: 'tc1', toolName: 'read', result: { content: [] }, isError: false } as never)
    const callTypes = (): unknown[] => fixture?.fake.calls.map((call) => call['type']) ?? []

    it('reports running, its output, then idle with its usage', async () => {
      // Read 0 is the run's baseline, read 1 its end-of-turn read.
      fixture = await createAcpV2TestFixture({ stats: (read) => ({ tokens: read === 0 ? NO_TOKENS : DEFAULT_TURN_TOKENS }) })
      await fixture.newSession()
      const start = fixture.frames.length
      const { emit } = fixture.fake

      selfStart(emit)
      emit(toolStart('tc1', 'read', { path: '/a.txt' }))
      finishRead(emit)
      reply(emit, 'Two call sites')
      end(emit)
      await fixture.waitForFrame(isState('idle'))

      expect(transcript(fixture, start)).toEqual([
        { sessionUpdate: 'state_update', state: 'running' },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc1',
          title: 'read /a.txt',
          name: 'read',
          kind: 'read',
          status: 'in_progress',
          locations: [{ path: '/a.txt' }],
          rawInput: { path: '/a.txt' },
        },
        { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed', rawOutput: { content: [] } },
        { sessionUpdate: 'agent_message_chunk', messageId: '<uuid-1>', content: { type: 'text', text: 'Two call sites' } },
        { sessionUpdate: 'usage_update', used: 1234, size: 200_000, cost: { amount: 0.05, currency: 'USD' } },
        { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage: DEFAULT_TURN_USAGE },
      ])
      expect(callTypes()).not.toContain('prompt')
      expect(callTypes()).not.toContain('set_session_name')
    })

    it('steers a prompt sent during it into the run and answers it at insertion with its entry id', async () => {
      const followUpEntry = { type: 'message', id: 'entry-u1', parentId: null, message: { role: 'user', content: FOLLOW_UP } }
      fixture = await createAcpV2TestFixture({ entries: [followUpEntry] })
      const sessionId = await fixture.newSession()
      const start = fixture.frames.length
      const { emit } = fixture.fake

      selfStart(emit)
      emit(toolStart('tc1', 'read', { path: '/a.txt' }))
      await fixture.waitForFrame(isUpdate('tool_call_update'))
      const id = fixture.send(METHOD.prompt, { sessionId, prompt: [{ type: 'text', text: FOLLOW_UP }] })
      await vi.waitFor(() => expect(fixture?.fake.steering).toEqual([FOLLOW_UP]))
      finishRead(emit)
      emit({ type: 'message_start', message: { role: 'user', content: FOLLOW_UP } } as never)
      emit({ type: 'message_end', message: { role: 'user', content: FOLLOW_UP } } as never)
      reply(emit, 'Checked')
      end(emit)
      await fixture.waitForFrame(isState('idle'))

      expect(fixture.frames.find(isResponseTo(id))?.['result']).toEqual({ messageId: 'entry-u1' })
      const kinds = fixture.kinds(start)
      // The response may go out anywhere after its user message.
      expect(kinds.filter((kind) => kind.startsWith('update:'))).toEqual([
        'update:state_update:running',
        'update:tool_call_update',
        'update:tool_call_update',
        'update:user_message',
        'update:agent_message_chunk',
        'update:usage_update',
        'update:state_update:idle',
      ])
      expect(kinds.indexOf('response:session/prompt')).toBeGreaterThan(kinds.indexOf('update:user_message'))
      expect(callTypes()).toContain('steer')
      expect(callTypes()).not.toContain('prompt')
    })

    it('ends idle cancelled on session/cancel', async () => {
      fixture = await createAcpV2TestFixture()
      const sessionId = await fixture.newSession()
      const start = fixture.frames.length
      const { emit } = fixture.fake

      selfStart(emit)
      emit(toolStart('tc1', 'bash', { command: 'sleep 30' }))
      await fixture.waitForFrame(isUpdate('tool_call_update'))
      await fixture.notify(METHOD.cancel, { sessionId })
      await vi.waitFor(() => expect(callTypes()).toContain('abort'))
      emit(settled(true))
      await fixture.waitForFrame(isState('idle'))

      expect(fixture.kinds(start)).toEqual([
        'update:state_update:running',
        'update:terminal_update',
        'update:tool_call_update',
        'update:usage_update',
        'update:tool_call_update',
        'update:state_update:idle',
      ])
      const updates = fixture.frames.slice(start).filter((frame) => frame['method'] === METHOD.update).map(updateOf)
      expect(updates.at(-2)).toEqual({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'cancelled' })
      expect(updates.at(-1)).toMatchObject({ state: 'idle', stopReason: 'cancelled' })
    })

    it("reports its running only after the idle of a run still settling when it begins", async () => {
      let releaseUsageRead = (): void => undefined
      const usageRead = new Promise<void>((resolve) => {
        releaseUsageRead = resolve
      })
      // Read 0 is the prompt's baseline, read 1 its end-of-turn read.
      fixture = await createAcpV2TestFixture({
        entries: [USER_ENTRY],
        onPrompt: startTurn,
        onSessionStats: (read) => (read === 1 ? usageRead : Promise.resolve()),
      })
      const sessionId = await fixture.newSession()
      const start = fixture.frames.length
      const { emit } = fixture.fake

      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      reply(emit, 'Hello')
      end(emit)
      await vi.waitFor(() => expect(callTypes().filter((type) => type === 'get_session_stats')).toHaveLength(2))
      selfStart(emit)
      emit(toolStart('tc1', 'read', { path: '/a.txt' }))
      releaseUsageRead()
      await fixture.waitForFrame(isState('running'))
      await vi.waitFor(() => expect(fixture?.frames.filter(isState('running'))).toHaveLength(2))
      finishRead(emit)
      reply(emit, 'Two call sites')
      end(emit)
      await vi.waitFor(() => expect(fixture?.frames.filter(isState('idle'))).toHaveLength(2))

      // The prompt's usage_update, sent once its read returns, keeps its place among the new run's output.
      expect(fixture.kinds(start)).toEqual([
        'update:user_message',
        'update:state_update:running',
        'response:session/prompt',
        'update:agent_message_chunk',
        'update:state_update:idle',
        'update:state_update:running',
        'update:tool_call_update',
        'update:usage_update',
        'update:tool_call_update',
        'update:agent_message_chunk',
        'update:usage_update',
        'update:state_update:idle',
      ])
    })

    it('reports a failed one as idle with the error', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      fixture = await createAcpV2TestFixture()
      await fixture.newSession()
      const start = fixture.frames.length
      const { emit } = fixture.fake

      selfStart(emit)
      emit(toolStart('tc1', 'read', { path: '/a.txt' }))
      emit(assistantEnd('error', 'provider overloaded'))
      emit(settled(false))
      await fixture.waitForFrame(isState('idle'))

      expect(fixture.kinds(start)).toEqual([
        'update:state_update:running',
        'update:tool_call_update',
        'update:notice',
        'update:tool_call_update',
        'update:state_update:idle',
      ])
      expect(updatesOf(transcript(fixture, start)).slice(-3)).toEqual([
        { sessionUpdate: 'notice', severity: 'error', title: 'provider overloaded' },
        { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'failed' },
        { sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: { code: -32_603, message: 'provider overloaded' } },
      ])
    })

    it('leaves its tool calls and permission requests to it when a failed run before it is still finishing', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
      fixture.answerRequests(() => ({ outcome: { outcome: 'selected', optionId: 'allow_once' } }))
      const sessionId = await fixture.newSession()
      const start = fixture.frames.length
      const { emit } = fixture.fake

      await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
      // Pi starts the next run before the failed one's end is reported.
      emit(assistantEnd('error', 'provider overloaded'))
      emit(settled(false))
      selfStart(emit)
      emit(toolStart('tc1', 'read', { path: '/a.txt' }))
      await expect(fixture.fake.requestUi(sentinelSelect('tc1', 'read'))).resolves.toMatchObject({ value: 'allow_once' })
      finishRead(emit)
      end(emit)
      await vi.waitFor(() => expect(fixture?.frames.filter(isState('idle'))).toHaveLength(2))

      expect(fixture.kinds(start).filter((kind) => !kind.startsWith('response:'))).toEqual([
        'update:user_message',
        'update:state_update:running',
        'update:state_update:idle',
        'update:state_update:running',
        'update:tool_call_update',
        'update:state_update:requires_action',
        'request:session/request_permission',
        'update:state_update:running',
        'update:tool_call_update',
        'update:usage_update',
        'update:state_update:idle',
      ])
      const statuses = updatesOf(transcript(fixture, start)).flatMap((update) => {
        const { toolCallId, status } = update as { toolCallId?: string; status?: string }
        return toolCallId === 'tc1' ? [status] : []
      })
      expect(statuses).toEqual(['in_progress', 'completed'])
    })

    it("leaves the tool calls of a run an extension command started ahead of the prompt's handled ack to that run", async () => {
      fixture = await createAcpV2TestFixture({
        promptDisposition: 'handled',
        onPrompt: (emit) => {
          selfStart(emit)
          emit(toolStart('tc1', 'read', { path: '/a.txt' }))
        },
      })
      const sessionId = await fixture.newSession()
      const start = fixture.frames.length
      const { emit } = fixture.fake

      await fixture.request(METHOD.prompt, { sessionId, prompt: [{ type: 'text', text: '/review' }] })
      await fixture.waitForFrame(isState('idle'))
      finishRead(emit)
      end(emit)
      await vi.waitFor(() => expect(fixture?.frames.filter(isState('idle'))).toHaveLength(2))

      expect(fixture.kinds(start).filter((kind) => !kind.startsWith('response:'))).toEqual([
        'update:user_message',
        'update:state_update:running',
        'update:state_update:idle',
        // What the run sent before the ack goes out in its own span.
        'update:state_update:running',
        'update:tool_call_update',
        'update:tool_call_update',
        'update:usage_update',
        'update:state_update:idle',
      ])
      const statuses = updatesOf(transcript(fixture, start)).flatMap((update) => {
        const { toolCallId, status } = update as { toolCallId?: string; status?: string }
        return toolCallId === 'tc1' ? [status] : []
      })
      expect(statuses).toEqual(['in_progress', 'completed'])
      expect(updateOf(fixture.frames.at(-1) ?? {})).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
    })
  })

  describe('subagents', () => {
    const AGENT_DIR = '/pi-acp-fixture/agent'
    const TASK = 'Find every call site of parseConfig'
    const TITLE = 'Call sites'
    const FINAL_TEXT = 'Found two call sites'
    const STARTED_TEXT = `Started subagent "${TITLE}" (id sub-1). Its result arrives as a message when it finishes.`
    const EVENTS_TITLE = encodeSubagentTitle({ operation: 'events' })
    const RESULT_MESSAGE = { role: 'custom', customType: SUBAGENT_RESULT_MESSAGE_TYPE, content: 'Subagent "Call sites" ended with end_turn.', display: true }
    const RUNNING = { state: 'running' }
    const STARTED_DETAILS = { subagentId: 'sub-1', title: TITLE }
    let subagents: FakePiClient[] = []
    let dialogs = 0
    const tempDirs: string[] = []

    afterEach(() => {
      for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    /** A v2 fixture whose subagent launches each get a fresh fake Pi, `sub-1` first. */
    async function startWithSubagents(spec: Partial<FakePiSpec> = {}, agentDir = AGENT_DIR, subagentSpec: Partial<FakePiSpec> = {}): Promise<AcpV2TestFixture> {
      subagents = []
      const started = await createAcpV2TestFixture(spec, {
        createPiClient: (main) => (clientOptions) => {
          if (!(clientOptions.args ?? []).includes(PI_SESSION_DIR_ARG)) return main(clientOptions)
          const subagent = makeFakePiClient({ ...defaultFakePiSpec(), ...subagentSpec, state: { ...defaultFakePiSpec().state, sessionId: `sub-${subagents.length + 1}` } })
          subagents.push(subagent)
          return subagent.createPiClient(clientOptions)
        },
        subagents: { subagentRuntime: { extensionPath: '/tmp/pi-acp-test-subagents.mjs', agentDir } },
      })
      fixture = started
      return started
    }

    function dialog(fake: FakePiClient, title: string): Promise<RpcExtensionUIResponse> {
      dialogs += 1
      return fake.requestUi({ type: 'extension_ui_request', id: `dialog-${dialogs}`, method: 'input', title })
    }

    /** The main session's run calls `start_subagent`, which Pi announces before its `execute` asks the adapter. */
    async function startSubagent(main: FakePiClient, toolCallId: string, title = TITLE): Promise<FakePiClient> {
      main.emit(toolStart(toolCallId, SUBAGENT_TOOL_START, { task: TASK, title }))
      const count = subagents.length
      await dialog(main, encodeSubagentTitle({ operation: 'start', toolCallId }))
      const subagent = subagents[count]
      if (subagent === undefined) throw new Error('acp v2 test: no subagent was launched')
      await vi.waitFor(() => expect(subagent.calls.map((call) => call['type'])).toContain('prompt'))
      return subagent
    }

    function endStart(main: FakePiClient, toolCallId: string, subagentId: string): void {
      const result = { content: [{ type: 'text', text: STARTED_TEXT }], details: { subagentId, title: TITLE } }
      main.emit({ type: 'tool_execution_end', toolCallId, toolName: SUBAGENT_TOOL_START, result, isError: false } as never)
    }

    function reply(fake: FakePiClient, text: string): void {
      fake.emit({ type: 'message_start', message: { role: 'assistant' } } as never)
      fake.emit(textDelta(text))
      fake.emit(assistantEnd('stop'))
      fake.emit(settled(false))
    }

    /** Lets a finished turn's usage reads land, so its end is reported. */
    async function finished(fake: FakePiClient): Promise<void> {
      await vi.waitFor(() => expect(fake.calls.filter((call) => call['type'] === 'get_session_stats')).toHaveLength(2))
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    /** Each frame from `from` on with the session it names: `[sessionId, update]`, a response's result, or `[sessionId, method]` for an agent request. */
    function sessionTranscript(from: number): unknown {
      return anonymizeIds(
        fixture?.frames.slice(from).map((frame) => {
          const params = frame['params'] as { sessionId?: unknown } | undefined
          if (frame['method'] === METHOD.update) return [params?.sessionId, updateOf(frame)]
          if (typeof frame['method'] === 'string') return [params?.sessionId, frame['method']]
          return 'error' in frame ? { error: frame['error'] } : { result: frame['result'] }
        }),
      )
    }

    it('reports a subagent from its announce to its idle on its own id, mirrored on the main session and listed in its background', async () => {
      const started = await startWithSubagents()
      const sessionId = await started.newSession()
      const main = started.fake
      const channel = dialog(main, EVENTS_TITLE)
      const start = started.frames.length

      main.emit({ type: 'agent_start' } as never)
      const subagent = await startSubagent(main, 'tc-1')
      endStart(main, 'tc-1', 'sub-1')
      reply(main, 'Delegated')
      await started.waitForFrame(isState('idle'))
      subagent.emit({ type: 'agent_start' } as never)
      subagent.emit(toolStart('tc-read', 'read', { path: '/a.txt' }))
      subagent.emit({ type: 'tool_execution_end', toolCallId: 'tc-read', toolName: 'read', result: { content: [] }, isError: false } as never)
      reply(subagent, FINAL_TEXT)
      await channel
      // The extension reopens its channel, then Pi starts the result's turn.
      void dialog(main, EVENTS_TITLE)
      main.emit({ type: 'agent_start' } as never)
      main.emit({ type: 'message_start', message: RESULT_MESSAGE } as never)
      main.emit({ type: 'message_end', message: RESULT_MESSAGE } as never)
      reply(main, 'The subagent found two call sites')
      await vi.waitFor(() => expect(started.frames.slice(start).filter((frame) => isState('idle')(frame) && (frame['params'] as { sessionId: string }).sessionId === sessionId)).toHaveLength(3))

      const background = (...ids: string[]) => ids.map((id) => ({ type: 'subagent', sessionId: id }))
      const usage = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 }
      const usageUpdate = { sessionUpdate: 'usage_update', used: 1234, size: 200_000, cost: { amount: 0.05, currency: 'USD' } }
      const task = [{ type: 'text', text: TASK }]
      expect(sessionTranscript(start)).toEqual([
        [sessionId, { sessionUpdate: 'state_update', state: 'running' }],
        [sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: SUBAGENT_TOOL_START, name: SUBAGENT_TOOL_START, kind: 'other', status: 'in_progress', rawInput: { task: TASK, title: TITLE } }],
        [sessionId, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', title: TITLE, state: RUNNING, capabilities: { cancel: {} } }],
        ['sub-1', { sessionUpdate: 'state_update', state: 'running' }],
        [sessionId, { sessionUpdate: 'state_update', state: 'running', background: background('sub-1') }],
        [sessionId, { sessionUpdate: 'session_message', messageId: '<uuid-1>', senderSessionId: sessionId, recipientSessionId: 'sub-1', recipientMessageId: '<uuid-2>', content: task }],
        ['sub-1', { sessionUpdate: 'session_message', messageId: '<uuid-2>', senderSessionId: sessionId, recipientSessionId: 'sub-1', senderMessageId: '<uuid-1>', content: task }],
        [
          sessionId,
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-1',
            status: 'completed',
            rawOutput: { content: [{ type: 'text', text: STARTED_TEXT }], details: STARTED_DETAILS },
            content: [{ type: 'content', content: { type: 'text', text: STARTED_TEXT } }, { type: 'session', sessionId: 'sub-1' }],
          },
        ],
        [sessionId, { sessionUpdate: 'agent_message_chunk', messageId: '<uuid-3>', content: { type: 'text', text: 'Delegated' } }],
        [sessionId, usageUpdate],
        [sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage, background: background('sub-1') }],
        ['sub-1', { sessionUpdate: 'tool_call_update', toolCallId: 'tc-read', title: 'read /a.txt', name: 'read', kind: 'read', status: 'in_progress', locations: [{ path: '/a.txt' }], rawInput: { path: '/a.txt' } }],
        ['sub-1', { sessionUpdate: 'tool_call_update', toolCallId: 'tc-read', status: 'completed', rawOutput: { content: [] } }],
        ['sub-1', { sessionUpdate: 'agent_message_chunk', messageId: '<uuid-4>', content: { type: 'text', text: FINAL_TEXT } }],
        ['sub-1', usageUpdate],
        [sessionId, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: { state: 'idle', stopReason: 'end_turn' }, capabilities: { cancel: null } }],
        ['sub-1', { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' }],
        // The main session stays idle while its background empties.
        [sessionId, { sessionUpdate: 'state_update', state: 'idle', background: [] }],
        [sessionId, { sessionUpdate: 'session_message', messageId: '<uuid-5>', senderSessionId: 'sub-1', recipientSessionId: sessionId, content: [{ type: 'text', text: FINAL_TEXT }] }],
        // The result's turn runs as a run Pi started.
        [sessionId, { sessionUpdate: 'state_update', state: 'running', background: [] }],
        [sessionId, { sessionUpdate: 'agent_message_chunk', messageId: '<uuid-6>', content: { type: 'text', text: 'The subagent found two call sites' } }],
        [sessionId, usageUpdate],
        [sessionId, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage, background: [] }],
      ])
    })

    it("lists a subagent's background terminal on its own state, and cancels it on the subagent's id", async () => {
      const killed: string[] = []
      const started = await startWithSubagents({}, AGENT_DIR, { bashKill: (toolCallId) => killed.push(toolCallId) })
      await started.newSession()
      const main = started.fake
      void dialog(main, EVENTS_TITLE)
      main.emit({ type: 'agent_start' } as never)
      const subagent = await startSubagent(main, 'tc-1')
      endStart(main, 'tc-1', 'sub-1')
      reply(main, 'Delegated')
      await started.waitForFrame(isState('idle'))
      const call = shellCall(started.cwd, 'tc-dev', true)
      const start = started.frames.length

      subagent.emit({ type: 'agent_start' } as never)
      runShell(subagent, call, 'listening\n')
      await vi.waitFor(() => expect(started.kinds(start)).toContain('update:state_update:running'))
      const cancelled = await started.request(METHOD.cancelTerminal, { sessionId: 'sub-1', terminalId: 'tc-dev' })
      subagent.emit({ type: 'entry_appended', entry: exitEntry(call, null) } as never)
      await started.waitForFrame((frame) => isUpdate('terminal_update')(frame) && updateOf(frame)['exitStatus'] !== undefined)

      expect(cancelled['result']).toEqual({})
      expect(killed).toEqual(['tc-dev'])
      const onSubagent = (sessionTranscript(start) as unknown[]).filter((frame) => Array.isArray(frame) && frame[0] === 'sub-1').map((frame) => (frame as unknown[])[1])
      expect(onSubagent).toEqual([
        ...terminalAnnounced(started.cwd, 'tc-dev'),
        { sessionUpdate: 'terminal_output_chunk', terminalId: 'tc-dev', data: base64('listening\n') },
        ...terminalBackgrounded(call),
        { sessionUpdate: 'state_update', state: 'running', background: listedTerminals('tc-dev') },
        { sessionUpdate: 'terminal_update', terminalId: 'tc-dev', exitStatus: {}, capabilities: null },
        { sessionUpdate: 'state_update', state: 'running', background: [] },
      ])
    })

    it("reports the turn a subagent's background exit starts as running then idle, and hands its reply to the main agent", async () => {
      const started = await startWithSubagents()
      const sessionId = await started.newSession()
      const main = started.fake
      const firstResult = dialog(main, EVENTS_TITLE)
      main.emit({ type: 'agent_start' } as never)
      const subagent = await startSubagent(main, 'tc-1')
      endStart(main, 'tc-1', 'sub-1')
      reply(main, 'Delegated')
      const call = shellCall(started.cwd, 'tc-dev', true)
      subagent.emit({ type: 'agent_start' } as never)
      runShell(subagent, call, 'listening\n')
      reply(subagent, 'Server started')
      await firstResult
      const exitResult = dialog(main, EVENTS_TITLE)
      main.emit({ type: 'agent_start' } as never)
      main.emit({ type: 'message_start', message: RESULT_MESSAGE } as never)
      main.emit({ type: 'message_end', message: RESULT_MESSAGE } as never)
      reply(main, 'Noted')
      await started.waitForFrame((frame) => isState('idle')(frame) && (frame['params'] as { sessionId: string }).sessionId === sessionId && updateOf(frame)['stopReason'] !== undefined)
      const start = started.frames.length

      subagent.emit({ type: 'entry_appended', entry: exitEntry(call, 1) } as never)
      subagent.emit({ type: 'agent_start' } as never)
      reply(subagent, 'The server exited with code 1')

      const answer = await exitResult
      expect('value' in answer ? JSON.parse(answer.value) : answer).toMatchObject({ subagentId: 'sub-1', text: 'The server exited with code 1', triggerTurn: true })
      await vi.waitFor(() => expect(started.kinds(start)).toContain('update:subagent_update'))
      const states = (sessionTranscript(start) as unknown[]).flatMap((frame) => {
        const [frameSession, update] = frame as [string, Record<string, unknown>]
        if (update['sessionUpdate'] === 'subagent_update') return [[frameSession, update['state']]]
        return frameSession === 'sub-1' && update['sessionUpdate'] === 'state_update' ? [[frameSession, update['state']]] : []
      })
      expect(states).toEqual([
        // The exit empties the subagent's background list.
        ['sub-1', 'idle'],
        [sessionId, RUNNING],
        ['sub-1', 'running'],
        [sessionId, { state: 'idle', stopReason: 'end_turn' }],
        ['sub-1', 'idle'],
      ])
    })

    it("asks permission on the subagent's id, reporting it requires_action there and on the main session", async () => {
      const started = await startWithSubagents()
      await started.newSession()
      started.answerRequests(() => ({ outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } }))
      started.fake.emit({ type: 'agent_start' } as never)
      const subagent = await startSubagent(started.fake, 'tc-1')
      subagent.emit({ type: 'agent_start' } as never)
      subagent.emit(toolStart('tc-bash', 'bash', { command: 'ls' }))
      await started.waitForFrame((frame) => updateKind(frame) === 'tool_call_update' && (frame['params'] as { sessionId: string }).sessionId === 'sub-1')
      const start = started.frames.length

      const answer = await subagent.requestUi({ ...sentinelSelect('tc-bash', 'bash'), id: 'gate-1' })

      expect(answer).toEqual({ type: 'extension_ui_response', id: 'gate-1', value: PERMISSION_OPTION_ALLOW_ONCE })
      await vi.waitFor(() => expect(started.frames.length - start).toBe(5))
      const frames = sessionTranscript(start) as unknown[]
      expect(frames.slice(0, 2)).toEqual([
        [TEST_SESSION_ID, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: { state: 'requires_action' } }],
        ['sub-1', { sessionUpdate: 'state_update', state: 'requires_action' }],
      ])
      expect(started.frames[start + 2]).toMatchObject({
        method: METHOD.requestPermission,
        params: { sessionId: 'sub-1', subject: { type: 'tool_call', toolCall: { toolCallId: 'tc-bash' } } },
      })
      expect(frames.slice(3)).toEqual([
        [TEST_SESSION_ID, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: RUNNING }],
        ['sub-1', { sessionUpdate: 'state_update', state: 'running' }],
      ])

      // A request still open when the subagent's Pi exits is cancelled ahead of its idle.
      started.answerRequests(() => undefined)
      subagent.emit(toolStart('tc-bash-2', 'bash', { command: 'rm -rf build' }))
      void subagent.requestUi({ ...sentinelSelect('tc-bash-2', 'bash'), id: 'gate-2' })
      await started.waitForFrame((frame) => frame['method'] === METHOD.requestPermission && frame['id'] !== started.frames[start + 2]?.['id'])
      const beforeExit = started.frames.length
      subagent.exit(new Error('Pi exited with code 1'))
      await started.waitForFrame((frame) => isState('idle')(frame) && (frame['params'] as { sessionId: string }).sessionId === 'sub-1')
      // Both bash calls are still open, and each ends failed.
      expect(started.kinds(beforeExit).slice(0, 5)).toEqual([
        `notify:${acpV2.methods.protocol.cancelRequest}`,
        'update:tool_call_update',
        'update:tool_call_update',
        'update:subagent_update',
        'update:state_update:idle',
      ])
    })

    it('stops one running subagent on session/cancel naming it, and every one on session/cancel of the main session', async () => {
      const started = await startWithSubagents()
      const sessionId = await started.newSession()
      const main = started.fake
      main.emit({ type: 'agent_start' } as never)
      const first = await startSubagent(main, 'tc-1')
      const second = await startSubagent(main, 'tc-2', 'Tests')
      reply(main, 'Delegated')
      await started.waitForFrame(isState('idle'))
      second.emit({ type: 'agent_start' } as never)
      first.emit({ type: 'agent_start' } as never)
      first.emit(toolStart('tc-bash', 'bash', { command: 'sleep 30' }))
      await started.waitForFrame((frame) => updateKind(frame) === 'tool_call_update' && (frame['params'] as { sessionId: string }).sessionId === 'sub-1')
      const callTypes = (fake: FakePiClient): unknown[] => fake.calls.map((call) => call['type'])
      const start = started.frames.length

      await started.notify(METHOD.cancel, { sessionId: 'sub-1' })
      await vi.waitFor(() => expect(callTypes(first)).toContain('abort'))
      first.emit(settled(true))
      await finished(first)
      expect(callTypes(second)).not.toContain('abort')
      await started.notify(METHOD.cancel, { sessionId })
      await vi.waitFor(() => expect(callTypes(second)).toContain('abort'))
      second.emit(settled(true))
      await finished(second)

      const cancelled = { state: 'idle', stopReason: 'cancelled' }
      expect((sessionTranscript(start) as [string, Record<string, unknown>][]).filter(([, update]) => update['sessionUpdate'] !== 'usage_update')).toEqual([
        // Its open tool call ends ahead of its idle.
        ['sub-1', { sessionUpdate: 'tool_call_update', toolCallId: 'tc-bash', status: 'cancelled' }],
        [sessionId, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: cancelled, capabilities: { cancel: null } }],
        ['sub-1', { sessionUpdate: 'state_update', ...cancelled }],
        [sessionId, { sessionUpdate: 'state_update', state: 'idle', background: [{ type: 'subagent', sessionId: 'sub-2' }] }],
        [sessionId, { sessionUpdate: 'subagent_update', sessionId: 'sub-2', state: cancelled, capabilities: { cancel: null } }],
        ['sub-2', { sessionUpdate: 'state_update', ...cancelled }],
        [sessionId, { sessionUpdate: 'state_update', state: 'idle', background: [] }],
      ])
      expect(callTypes(main)).not.toContain('abort')
    })

    it('refuses session/prompt, session/close and session/set_config_option naming a subagent with -32602', async () => {
      const started = await startWithSubagents()
      await started.newSession()
      started.fake.emit({ type: 'agent_start' } as never)
      const subagent = await startSubagent(started.fake, 'tc-1')
      const sessionId = 'sub-1'

      const responses = [
        await started.request(METHOD.prompt, { sessionId, prompt: [{ type: 'text', text: 'Also check the tests' }] }),
        await started.request(METHOD.close, { sessionId }),
        await started.request(METHOD.setConfigOption, { sessionId, configId: 'thought_level', type: 'id', value: 'low' }),
      ]

      for (const response of responses) {
        expect(response['error']).toMatchObject({ code: -32_602, message: `session "${sessionId}" is a subagent session run by its parent session; a client may only cancel it` })
      }
      expect(subagent.calls.filter((call) => call['type'] === 'prompt')).toHaveLength(1)
      expect(subagent.wasStopped()).toBe(false)
    })

    it('replays a subagent on its own id with its own replay_complete on session/resume with replayFrom', async () => {
      const agentDir = mkdtempSync(join(tmpdir(), 'pi-acp-v2-subagents-'))
      tempDirs.push(agentDir)
      const subagentDir = join(agentDir, ...SUBAGENT_SESSION_DIR_SEGMENTS, TEST_SESSION_ID)
      mkdirSync(subagentDir, { recursive: true })
      const time = '2026-12-01T00:00:00.000Z'
      const subagentFile = [
        { type: 'session', version: 3, id: 'sub-stored', timestamp: time, cwd: '/' },
        { type: 'message', id: 'e1', parentId: null, timestamp: time, message: { role: 'user', content: TASK, timestamp: 1 } },
        { type: 'message', id: 'e2', parentId: 'e1', timestamp: time, message: { role: 'assistant', content: [{ type: 'text', text: FINAL_TEXT }], stopReason: 'stop', timestamp: 2 } },
        { type: 'session_info', id: 'e3', parentId: 'e2', timestamp: time, name: TITLE },
      ]
      writeFileSync(join(subagentDir, `2026-12-01T00-00-00-000Z_sub-stored.jsonl`), subagentFile.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
      const details = { subagentId: 'sub-stored', title: TITLE }
      const messages = [
        { role: 'user', content: 'Delegate the search' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: SUBAGENT_TOOL_START, arguments: { task: TASK, title: TITLE } }] },
        { role: 'toolResult', toolCallId: 'tc-1', toolName: SUBAGENT_TOOL_START, content: [{ type: 'text', text: 'Started' }], details, isError: false },
        { role: 'custom', customType: SUBAGENT_RESULT_MESSAGE_TYPE, content: 'ended', display: true, details: { ...details, outcome: 'end_turn', text: FINAL_TEXT } },
      ]
      const started = await startWithSubagents({ messages }, agentDir)
      started.storeSession(TEST_SESSION_ID)
      const start = started.frames.length

      await started.request(METHOD.resume, { sessionId: TEST_SESSION_ID, cwd: started.cwd, replayFrom: { type: 'start' } })

      const frames = (sessionTranscript(start) as unknown[]).filter((frame) => !JSON.stringify(frame).includes('available_commands_update'))
      const task = [{ type: 'text', text: TASK }]
      expect(frames.slice(0, -1)).toEqual([
        [TEST_SESSION_ID, { sessionUpdate: 'user_message', messageId: '<uuid-1>', content: [{ type: 'text', text: 'Delegate the search' }] }],
        [TEST_SESSION_ID, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: SUBAGENT_TOOL_START, name: SUBAGENT_TOOL_START, kind: 'other', status: 'in_progress', rawInput: { task: TASK, title: TITLE } }],
        [TEST_SESSION_ID, { sessionUpdate: 'subagent_update', sessionId: 'sub-stored', title: TITLE }],
        [TEST_SESSION_ID, { sessionUpdate: 'session_message', messageId: '<uuid-2>', senderSessionId: TEST_SESSION_ID, recipientSessionId: 'sub-stored', recipientMessageId: '<uuid-3>', content: task }],
        ['sub-stored', { sessionUpdate: 'session_message', messageId: '<uuid-3>', senderSessionId: TEST_SESSION_ID, recipientSessionId: 'sub-stored', senderMessageId: '<uuid-2>', content: task }],
        ['sub-stored', { sessionUpdate: 'agent_message', messageId: '<uuid-4>', content: [{ type: 'text', text: FINAL_TEXT }] }],
        [
          TEST_SESSION_ID,
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-1',
            status: 'completed',
            rawOutput: { content: [{ type: 'text', text: 'Started' }], details },
            content: [{ type: 'content', content: { type: 'text', text: 'Started' } }, { type: 'session', sessionId: 'sub-stored' }],
          },
        ],
        [TEST_SESSION_ID, { sessionUpdate: 'session_message', messageId: '<uuid-5>', senderSessionId: 'sub-stored', recipientSessionId: TEST_SESSION_ID, content: [{ type: 'text', text: FINAL_TEXT }] }],
        ['sub-stored', { sessionUpdate: 'replay_complete' }],
        [TEST_SESSION_ID, { sessionUpdate: 'replay_complete' }],
        [TEST_SESSION_ID, { sessionUpdate: 'state_update', state: 'idle' }],
      ])
      expect(frames.at(-1)).toMatchObject({ result: { configOptions: expect.any(Array) } })
    })

    it("holds a live subagent's frames during a replay until after its replay_complete and current state", async () => {
      let holdEntries = false
      let entriesRead = false
      let releaseEntries = (): void => undefined
      const entriesHeld = new Promise<void>((resolve) => {
        releaseEntries = resolve
      })
      const messages = [
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: SUBAGENT_TOOL_START, arguments: { task: TASK, title: TITLE } }] },
        { role: 'toolResult', toolCallId: 'tc-1', toolName: SUBAGENT_TOOL_START, content: [{ type: 'text', text: STARTED_TEXT }], details: STARTED_DETAILS, isError: false },
      ]
      const started = await startWithSubagents({
        messages,
        onEntries: () => {
          if (!holdEntries) return Promise.resolve()
          entriesRead = true
          return entriesHeld
        },
      })
      const sessionId = await started.newSession()
      const main = started.fake
      main.emit({ type: 'agent_start' } as never)
      const subagent = await startSubagent(main, 'tc-1')
      endStart(main, 'tc-1', 'sub-1')
      reply(main, 'Delegated')
      await started.waitForFrame(isState('idle'))
      holdEntries = true
      const start = started.frames.length

      const id = started.send(METHOD.resume, { sessionId, cwd: started.cwd, replayFrom: { type: 'start' } })
      await vi.waitFor(() => expect(entriesRead).toBe(true))
      subagent.emit({ type: 'agent_start' } as never)
      reply(subagent, FINAL_TEXT)
      await finished(subagent)
      expect(started.frames.length).toBe(start)
      releaseEntries()
      await started.waitForFrame(isResponseTo(id))
      await vi.waitFor(() => expect(started.frames.slice(start).filter(isState('idle')).length).toBeGreaterThanOrEqual(3))

      const frames = sessionTranscript(start) as unknown[]
      const subagentFrames = frames.flatMap((frame) => (Array.isArray(frame) && frame[0] === 'sub-1' ? [frame[1] as Record<string, unknown>] : []))
      // The runtime's current state, read after the replay, goes ahead of the live frames that waited.
      expect(subagentFrames.map((update) => [update['sessionUpdate'], update['state'] ?? null])).toEqual([
        ['replay_complete', null],
        ['state_update', 'idle'],
        ['agent_message_chunk', null],
        ['usage_update', null],
        ['state_update', 'idle'],
      ])
      const replayComplete = frames.findIndex((frame) => JSON.stringify(frame) === JSON.stringify([sessionId, { sessionUpdate: 'replay_complete' }]))
      const liveChunk = frames.findIndex((frame) => JSON.stringify(frame).includes('agent_message_chunk'))
      expect(replayComplete).toBeGreaterThan(-1)
      expect(liveChunk).toBeGreaterThan(replayComplete)
    })

    it('sends each live subagent with its current state ahead of the snapshot on session/resume without replay', async () => {
      const started = await startWithSubagents()
      const sessionId = await started.newSession()
      const main = started.fake
      main.emit({ type: 'agent_start' } as never)
      await startSubagent(main, 'tc-1')
      const second = await startSubagent(main, 'tc-2', 'Tests')
      reply(main, 'Delegated')
      await started.waitForFrame(isState('idle'))
      second.emit({ type: 'agent_start' } as never)
      reply(second, 'No tests call it')
      await finished(second)
      const start = started.frames.length

      await started.request(METHOD.resume, { sessionId, cwd: started.cwd, replayFrom: null })

      expect((sessionTranscript(start) as unknown[]).filter((frame) => !JSON.stringify(frame).includes('available_commands_update'))).toEqual([
        [sessionId, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', title: TITLE, state: RUNNING, capabilities: { cancel: {} } }],
        ['sub-1', { sessionUpdate: 'state_update', state: 'running' }],
        [sessionId, { sessionUpdate: 'subagent_update', sessionId: 'sub-2', title: 'Tests', state: { state: 'idle', stopReason: 'end_turn' }, capabilities: { cancel: null } }],
        ['sub-2', { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' }],
        [sessionId, { sessionUpdate: 'state_update', state: 'idle', background: [{ type: 'subagent', sessionId: 'sub-1' }] }],
        { result: expect.objectContaining({ configOptions: expect.any(Array) }) },
      ])
    })
  })
})

describe('protocol selection', () => {
  it('resolves PI_ACP_PROTOCOL to v1 by default and refuses an unknown value', () => {
    expect(resolveProtocol({})).toBe('v1')
    expect(resolveProtocol({ PI_ACP_PROTOCOL: '' })).toBe('v1')
    expect(resolveProtocol({ PI_ACP_PROTOCOL: 'auto' })).toBe('auto')
    expect(resolveProtocol({ PI_ACP_PROTOCOL: 'v2' })).toBe('v2')
    expect(() => resolveProtocol({ PI_ACP_PROTOCOL: '2' })).toThrow('PI_ACP_PROTOCOL="2" must be one of auto, v1, v2')
  })

  it('routes a client asking for protocol version 1 to the v1 agent when both are served', async () => {
    const fixture = await createAcpV2TestFixture({}, { withV1: true, protocolVersion: 1 })
    expect(fixture.frames[0]?.['result']).toMatchObject({ protocolVersion: 1, agentInfo: { name: AGENT_NAME } })
    await fixture.close()
  })
})
