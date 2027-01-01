import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as acp from '@agentclientprotocol/sdk/unstable'
import type { AgentContext } from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import {
  BUILTIN_COMMANDS,
  PROTOCOL_VERSION,
  SELF_STARTED_TURN_NOTICE_SEVERITY,
  selfStartedTurnFailedLogLine,
  USAGE_COST_CURRENCY,
} from '../constants.js'
import { encodeSentinelTitle } from '../permissions/gate.js'
import { PiRpcError } from '../pi/errors.js'
import type { RpcExtensionUIRequest } from '../pi/types.js'
import { v1ClientSink } from '../server/clientSink.js'
import type { CreatePiClient, PiClientLike, SelfStartedTurn } from '../session/SessionConnection.js'
import { establishSession } from '../session/sessionSetup.js'
import { extensionMeta } from '../turn/mappers.js'
import { type AcpTestFixture, createAcpTestFixture, defaultFakePiSpec, TEST_SESSION_ID } from './acpTestFixture.js'
import { type FakePiClient, type FakePiSpec, makeFakePiClient } from './fixtures/fakePiClient.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const CWD = '/workspace/project'
const LAUNCH = { command: 'pi', args: ['--mode', 'rpc'], source: 'test' }
const MCP_EXTENSION_PATH = '/tmp/pi-acp-test-mcp-extension.mjs'
const NOTICES_CAPABILITIES: acp.ClientCapabilities = { session: { notices: {} } }
const HELLO_PROMPT = [{ type: 'text' as const, text: 'hi' }]

const SYSTEM_MESSAGE = { role: 'system', content: 'You are Pi.', timestamp: 0 }
const CUSTOM_MESSAGE = { role: 'custom', customType: 'subagent-result', content: 'The subagent finished', display: true }
const REPORT_TEXT = 'The subagent found two call sites'
const PROMPTED_TEXT = 'Hello'
const READ_TOOL_CALL_ID = 'tc-read'
const READ_PATH = '/workspace/project/readme.md'
const READ_ARGS = { path: READ_PATH }
const READ_RESULT = { content: [{ type: 'text', text: '# Readme' }] }
const PROVIDER_ERROR = 'provider overloaded'
const PI_EXIT_ERROR = 'Pi exited with code 1'
/** Pi's refusal of a prompt sent with no streaming behavior while a run is active. */
const PI_BUSY_REFUSAL = "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."
const EDIT_CALL = { toolCallId: 'tc-edit', toolName: 'edit', args: { path: '/workspace/project/app.ts', edits: [] } }
/** The literal a parent process sends; unsetting a credential makes the running Pi stale. */
const LAUNCH_ENV_METHOD = '_runtime/launch_env'
const STALE_LAUNCH_ENV = { env: {}, unset: ['DEEPSEEK_API_KEY'], hideProviders: [] }

const USAGE_UPDATE = { sessionUpdate: 'usage_update', used: 1234, size: 200_000, cost: { amount: 0.05, currency: USAGE_COST_CURRENCY } }
const TURN_RUNNING = { sessionUpdate: 'session_info_update', _meta: extensionMeta({ agentTurn: { state: 'running' } }) }
const TURN_ENDED = { sessionUpdate: 'session_info_update', _meta: extensionMeta({ agentTurn: { state: 'ended' } }) }

// ── Helpers ───────────────────────────────────────────────────────────────────

let fixture: AcpTestFixture | null = null
let errorLog: MockInstance<typeof console.error>

beforeEach(() => {
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await fixture?.close()
  fixture = null
  vi.restoreAllMocks()
})

async function startSession(
  spec: Partial<FakePiSpec> = {},
  clientCapabilities: acp.ClientCapabilities = {},
  createPiClient?: CreatePiClient,
): Promise<AcpTestFixture> {
  fixture = createAcpTestFixture(spec, createPiClient === undefined ? {} : { createPiClient })
  await fixture.client.request(acp.methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities })
  await fixture.client.request(acp.methods.agent.session.new, { cwd: CWD, mcpServers: [] })
  await fixture.flushAnnouncements()
  return fixture
}

function notification(update: unknown): { kind: string; method: string; params: unknown } {
  return { kind: 'notification', method: acp.methods.client.session.update, params: { sessionId: TEST_SESSION_ID, update } }
}

function updates(scenario: AcpTestFixture): acp.SessionUpdate[] {
  return scenario
    .transcript()
    .filter((entry) => entry.kind === 'notification')
    .map((entry) => (entry.params as acp.SessionNotification).update)
}

function turnUpdates(scenario: AcpTestFixture): acp.SessionUpdate[] {
  return updates(scenario).filter((update) => update.sessionUpdate !== 'available_commands_update')
}

/** Spawns `pi`, which refuses the first prompt after `beforeRefusal` emits the start of a run of its own. */
function refusingFirstPrompt(pi: FakePiClient, beforeRefusal: () => void): CreatePiClient {
  let refused = false
  return (options) => {
    const client = pi.createPiClient(options)
    const request = (async (command: { type: string }, requestOptions?: unknown) => {
      if (command.type === 'prompt' && !refused) {
        refused = true
        beforeRefusal()
        throw new PiRpcError('prompt', PI_BUSY_REFUSAL)
      }
      return await (client.request as (c: unknown, o?: unknown) => Promise<unknown>)(command, requestOptions)
    }) as unknown as PiClientLike['request']
    return { start: () => client.start(), request, stop: () => client.stop(), startupTiming: client.startupTiming, stderrTail: () => client.stderrTail() }
  }
}

function sentinelSelect(call: { toolCallId: string; toolName: string }): RpcExtensionUIRequest {
  return {
    type: 'extension_ui_request',
    id: `ui-${call.toolCallId}`,
    method: 'select',
    title: encodeSentinelTitle({ toolCallId: call.toolCallId, toolName: call.toolName }),
    options: ['allow_once', 'allow_always', 'reject_once'],
  } as RpcExtensionUIRequest
}

function commandTypes(scenario: AcpTestFixture): unknown[] {
  return scenario.fake.calls.map((call) => call['type'])
}

function textDelta(delta: string): never {
  return { type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } } as never
}

/** The opening frames Pi sends for a run an extension triggers with a custom message. */
function emitSelfStart(emit: (event: never) => void): void {
  emit({ type: 'agent_start' } as never)
  emit({ type: 'turn_start' } as never)
  emit({ type: 'message_start', message: SYSTEM_MESSAGE } as never)
  emit({ type: 'message_end', message: SYSTEM_MESSAGE } as never)
  emit({ type: 'message_start', message: CUSTOM_MESSAGE } as never)
  emit({ type: 'message_end', message: CUSTOM_MESSAGE } as never)
}

function emitSettle(emit: (event: never) => void, stopReason = 'stop', errorMessage?: string): void {
  emit({ type: 'message_end', message: { role: 'assistant', stopReason, errorMessage } } as never)
  emit({ type: 'turn_end' } as never)
  emit({ type: 'agent_end' } as never)
  emit({ type: 'agent_settled', aborted: false } as never)
}

const promptedTurn: FakePiSpec['onPrompt'] = (emit) => {
  emit({ type: 'agent_start' } as never)
  emit({ type: 'message_end', message: { role: 'user', content: 'hi' } } as never)
  emit(textDelta(PROMPTED_TEXT))
  emitSettle(emit)
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('a turn Pi starts with no prompt', () => {
  it('streams its text and tool calls and ends with a usage_update, untitled, bracketed as an agent turn on v1', async () => {
    const scenario = await startSession()
    const emit = scenario.fake.emit
    emitSelfStart(emit)
    emit({ type: 'message_start', message: { role: 'assistant' } } as never)
    emit({ type: 'tool_execution_start', toolCallId: READ_TOOL_CALL_ID, toolName: 'read', args: READ_ARGS } as never)
    emit({ type: 'tool_execution_end', toolCallId: READ_TOOL_CALL_ID, toolName: 'read', result: READ_RESULT, isError: false } as never)
    emit({ type: 'message_start', message: { role: 'assistant' } } as never)
    emit(textDelta(REPORT_TEXT))
    emitSettle(emit)

    await vi.waitFor(() => expect(updates(scenario).at(-1)).toEqual(TURN_ENDED))
    expect(scenario.transcript()).toEqual([
      notification({ sessionUpdate: 'available_commands_update', availableCommands: [...BUILTIN_COMMANDS, { name: 'review', description: 'Review code' }] }),
      notification(TURN_RUNNING),
      notification({
        sessionUpdate: 'tool_call',
        toolCallId: READ_TOOL_CALL_ID,
        title: `read ${READ_PATH}`,
        name: 'read',
        kind: 'read',
        status: 'in_progress',
        rawInput: READ_ARGS,
        locations: [{ path: READ_PATH }],
      }),
      notification({
        sessionUpdate: 'tool_call_update',
        toolCallId: READ_TOOL_CALL_ID,
        status: 'completed',
        rawOutput: READ_RESULT,
        content: [{ type: 'content', content: { type: 'text', text: '# Readme' } }],
      }),
      notification({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: REPORT_TEXT } }),
      notification(USAGE_UPDATE),
      notification(TURN_ENDED),
    ])
    expect(commandTypes(scenario)).not.toContain('set_session_name')
  })

  it('streams a shell call from its output log as a prompted turn does', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'pi-acp-self-started-logs-'))
    const logPath = join(logDir, 'sh-1.log')
    writeFileSync(logPath, '')
    const scenario = await startSession()
    const emit = scenario.fake.emit
    const bash = { toolCallId: 'tc-bash', toolName: 'bash', args: { command: 'make' } }
    const details = { logPath, processId: 'sh-1' }
    emitSelfStart(emit)
    emit({ type: 'tool_execution_start', ...bash } as never)
    emit({ type: 'tool_execution_update', ...bash, partialResult: { content: [], details } } as never)
    appendFileSync(logPath, 'built\n')
    emit({ type: 'tool_execution_end', ...bash, result: { content: [{ type: 'text', text: 'built\n' }], details }, isError: false } as never)
    emitSettle(emit)

    await vi.waitFor(() => expect(updates(scenario).at(-1)).toEqual(TURN_ENDED))
    expect(updates(scenario).slice(3, 5)).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 'tc-bash', _meta: { terminal_output_delta: { terminal_id: 'tc-bash', data: 'built\n' } } },
      expect.objectContaining({ status: 'completed', _meta: { terminal_exit: { terminal_id: 'tc-bash', exit_code: 0, signal: null } } }),
    ])
    rmSync(logDir, { recursive: true, force: true })
  })

  it('hands the outcome to the hook before any of its updates go out', async () => {
    const fake = makeFakePiClient(defaultFakePiSpec())
    const notify = vi.fn(async () => {})
    const seen: Array<{ turn: SelfStartedTurn; updatesBefore: number }> = []
    const established = await establishSession({ cwd: CWD, mcpServers: [] }, {
      launch: LAUNCH,
      rpcTimeoutMs: 1_000,
      sink: v1ClientSink({ notify } as unknown as AgentContext),
      clientSupportsNotices: false,
      clientSupportsCursors: false,
      mcpExtensionPath: MCP_EXTENSION_PATH,
      hiddenCommands: new Set(),
      logStartupTiming: false,
      createPiClient: fake.createPiClient,
      onSelfStartedTurn: (turn) => seen.push({ turn, updatesBefore: notify.mock.calls.length }),
    })
    emitSelfStart(fake.emit)
    fake.emit(textDelta(REPORT_TEXT))
    emitSettle(fake.emit)

    expect(seen).toEqual([{ turn: { sessionId: TEST_SESSION_ID, outcome: expect.any(Promise) }, updatesBefore: 0 }])
    await expect(seen[0]?.turn.outcome).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(notify).toHaveBeenCalledTimes(2)
    await established.connection.stop()
  })

  it('logs a failed one and sends it as an error notice to a client that takes notices', async () => {
    const scenario = await startSession({}, NOTICES_CAPABILITIES)
    scenario.clearTranscript()
    emitSelfStart(scenario.fake.emit)
    emitSettle(scenario.fake.emit, 'error', PROVIDER_ERROR)

    await vi.waitFor(() => expect(updates(scenario)).toHaveLength(3))
    expect(updates(scenario)).toEqual([TURN_RUNNING, TURN_ENDED, { sessionUpdate: 'notice', severity: SELF_STARTED_TURN_NOTICE_SEVERITY, title: PROVIDER_ERROR }])
    expect(errorLog).toHaveBeenCalledWith(selfStartedTurnFailedLogLine(TEST_SESSION_ID, PROVIDER_ERROR))
  })

  it('ends the agent turn and sends the notice of one that fails because Pi exited', async () => {
    const scenario = await startSession({}, NOTICES_CAPABILITIES)
    scenario.clearTranscript()
    emitSelfStart(scenario.fake.emit)
    scenario.fake.exit(new Error(PI_EXIT_ERROR))

    await vi.waitFor(() => expect(updates(scenario)).toHaveLength(3))
    expect(updates(scenario)).toEqual([TURN_RUNNING, TURN_ENDED, { sessionUpdate: 'notice', severity: SELF_STARTED_TURN_NOTICE_SEVERITY, title: PI_EXIT_ERROR }])
  })

  it('holds a v1 prompt until it ends, then runs the prompt', async () => {
    const scenario = await startSession({ onPrompt: promptedTurn })
    emitSelfStart(scenario.fake.emit)
    const response = scenario.client.request(acp.methods.agent.session.prompt, { sessionId: TEST_SESSION_ID, prompt: HELLO_PROMPT })
    await scenario.flushAnnouncements()
    expect(commandTypes(scenario)).not.toContain('prompt')

    scenario.fake.emit(textDelta(REPORT_TEXT))
    emitSettle(scenario.fake.emit)

    await expect(response).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(updates(scenario).filter((update) => update.sessionUpdate !== 'available_commands_update')).toEqual([
      TURN_RUNNING,
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: REPORT_TEXT } },
      USAGE_UPDATE,
      TURN_ENDED,
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: PROMPTED_TEXT } },
      USAGE_UPDATE,
    ])
  })

  it('is aborted by session/cancel, which answers a prompt waiting on it cancelled unsent', async () => {
    const scenario = await startSession({ onPrompt: promptedTurn })
    emitSelfStart(scenario.fake.emit)
    const response = scenario.client.request(acp.methods.agent.session.prompt, { sessionId: TEST_SESSION_ID, prompt: HELLO_PROMPT })
    await scenario.flushAnnouncements()

    await scenario.client.notify(acp.methods.agent.session.cancel, { sessionId: TEST_SESSION_ID })
    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    await vi.waitFor(() => expect(commandTypes(scenario)).toContain('abort'))
    scenario.fake.emit({ type: 'agent_settled', aborted: true } as never)

    await vi.waitFor(() => expect(updates(scenario).at(-1)).toEqual(TURN_ENDED))
    expect(commandTypes(scenario)).not.toContain('prompt')
    expect(errorLog).not.toHaveBeenCalled()
  })

  it("is served when it starts while a settled prompt's usage read is still out", async () => {
    let releaseUsageRead = (): void => {}
    const usageRead = new Promise<void>((resolve) => {
      releaseUsageRead = resolve
    })
    // Read 0 is the prompt's baseline, read 1 its end-of-turn read.
    const scenario = await startSession({ onPrompt: promptedTurn, onSessionStats: (read) => (read === 1 ? usageRead : Promise.resolve()) })
    const response = scenario.client.request(acp.methods.agent.session.prompt, { sessionId: TEST_SESSION_ID, prompt: HELLO_PROMPT })
    await vi.waitFor(() => expect(commandTypes(scenario).filter((type) => type === 'get_session_stats')).toHaveLength(2))

    emitSelfStart(scenario.fake.emit)
    scenario.fake.emit(textDelta(REPORT_TEXT))
    releaseUsageRead()
    await expect(response).resolves.toMatchObject({ stopReason: 'end_turn' })
    // Still served once the prompt that it overlapped has finished.
    scenario.fake.emit({ type: 'tool_execution_start', toolCallId: READ_TOOL_CALL_ID, toolName: 'read', args: READ_ARGS } as never)
    scenario.fake.emit({ type: 'tool_execution_end', toolCallId: READ_TOOL_CALL_ID, toolName: 'read', result: READ_RESULT, isError: false } as never)
    emitSettle(scenario.fake.emit)

    await vi.waitFor(() => expect(updates(scenario).at(-1)).toEqual(TURN_ENDED))
    expect(updates(scenario).map((update) => update.sessionUpdate)).toEqual([
      'available_commands_update',
      'agent_message_chunk',
      'session_info_update',
      'agent_message_chunk',
      'usage_update',
      'tool_call',
      'tool_call_update',
      'usage_update',
      'session_info_update',
    ])
  })

  it("is served to its end when its agent_start beat Pi's refusal of a prompt, which alone fails", async () => {
    const pi = makeFakePiClient({ ...defaultFakePiSpec(), onPrompt: promptedTurn })
    const scenario = await startSession({}, {}, refusingFirstPrompt(pi, () => {
      emitSelfStart(pi.emit)
      pi.emit({ type: 'tool_execution_start', ...EDIT_CALL } as never)
    }))

    const refused = scenario.client.request(acp.methods.agent.session.prompt, { sessionId: TEST_SESSION_ID, prompt: HELLO_PROMPT })
    await expect(refused).rejects.toMatchObject({ code: -32603, message: expect.stringContaining(PI_BUSY_REFUSAL) })
    await scenario.client.request(LAUNCH_ENV_METHOD, STALE_LAUNCH_ENV)
    await pi.requestUi(sentinelSelect(EDIT_CALL))
    const waiting = scenario.client.request(acp.methods.agent.session.prompt, { sessionId: TEST_SESSION_ID, prompt: HELLO_PROMPT })
    pi.emit(textDelta(REPORT_TEXT))
    await scenario.flushAnnouncements()
    expect(pi.wasStopped()).toBe(false)
    expect(pi.calls.map((call) => call['type'])).not.toContain('prompt')
    emitSettle(pi.emit)

    await expect(waiting).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(turnUpdates(scenario).slice(0, 2)).toEqual([TURN_RUNNING, expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: EDIT_CALL.toolCallId })])
    expect(scenario.transcript().filter((entry) => entry.kind === 'request')).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ toolCall: expect.objectContaining({ toolCallId: EDIT_CALL.toolCallId }) }) }),
    ])
    expect(updates(scenario).filter((update) => update.sessionUpdate === 'agent_message_chunk')).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: REPORT_TEXT } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: PROMPTED_TEXT } },
    ])
    await vi.waitFor(() => expect(pi.wasStopped()).toBe(true))
  })

  it('is served past the handled ack of an extension command that triggered it', async () => {
    const onPrompt: FakePiSpec['onPrompt'] = (emit) => {
      emitSelfStart(emit)
      emit(textDelta('triggered'))
    }
    const scenario = await startSession({ promptDisposition: 'handled', onPrompt })

    const response = scenario.client.request(acp.methods.agent.session.prompt, { sessionId: TEST_SESSION_ID, prompt: HELLO_PROMPT })
    await expect(response).resolves.toEqual({ stopReason: 'end_turn' })
    scenario.fake.emit(textDelta(REPORT_TEXT))
    emitSettle(scenario.fake.emit)

    await vi.waitFor(() => expect(updates(scenario).at(-1)).toEqual(TURN_ENDED))
    expect(turnUpdates(scenario)).toEqual([
      TURN_RUNNING,
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'triggered' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: REPORT_TEXT } },
      USAGE_UPDATE,
      TURN_ENDED,
    ])
  })
})
