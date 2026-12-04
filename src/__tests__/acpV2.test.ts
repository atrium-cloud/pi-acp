import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AGENT_NAME, AGENT_TITLE, AGENT_VERSION, ENV_MCP_SERVERS, MCP_EXPOSURE, resolveProtocol } from '../constants.js'
import { encodeSentinelTitle } from '../permissions/gate.js'
import type { RpcExtensionUIRequest } from '../pi/types.js'
import { V2ClientSink } from '../server/V2ClientSink.js'
import { toV2Commands, toV2ConfigOptions } from '../turn/v2Mappers.js'
import { defaultFakePiSpec } from './acpTestFixture.js'
import {
  type AcpV2TestFixture,
  anonymizeIds,
  createAcpV2TestFixture,
  type Frame,
  updateKind,
  updateOf,
} from './acpV2TestFixture.js'
import { DEFAULT_TURN_USAGE, type FakePiSpec } from './fixtures/fakePiClient.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const ABS_CWD = '/tmp/pi-acp-session'
const PROMPT = [{ type: 'text', text: 'hi' }]
const USER_ENTRY_ID = 'entry-u1'
const USER_ENTRY = { type: 'message', id: USER_ENTRY_ID, parentId: null, message: { role: 'user', content: 'hi' } }
const METHOD = {
  new: acpV2.methods.agent.session.new,
  prompt: acpV2.methods.agent.session.prompt,
  cancel: acpV2.methods.agent.session.cancel,
  close: acpV2.methods.agent.session.close,
  delete: acpV2.methods.agent.session.delete,
  setConfigOption: acpV2.methods.agent.session.setConfigOption,
  list: acpV2.methods.agent.session.list,
  resume: acpV2.methods.agent.session.resume,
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
        _meta: { acpStack: { launchEnv: {} } },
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
      'update:tool_call_update',
      'update:state_update:requires_action',
      'request:session/request_permission',
      'update:state_update:running',
      'update:tool_call_update',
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
        'update:tool_call_update',
        'update:state_update:requires_action',
        'request:session/request_permission',
        'update:state_update:running',
      ])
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

  it('refuses a second prompt while a turn is active', async () => {
    fixture = await createAcpV2TestFixture({ entries: [USER_ENTRY], onPrompt: startTurn })
    const sessionId = await fixture.newSession()

    await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    const second = await fixture.request(METHOD.prompt, { sessionId, prompt: PROMPT })
    fixture.fake.emit(assistantEnd('stop'))
    fixture.fake.emit(settled(false))
    await fixture.waitForFrame(isState('idle'))

    expect(second['error']).toMatchObject({ code: -32_600, message: expect.stringContaining('session/prompt: a turn is already in progress') })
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
