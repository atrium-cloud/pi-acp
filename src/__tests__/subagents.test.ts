import { join } from 'node:path'

import * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CONFIG_ID_THOUGHT_LEVEL,
  ENV_SUBAGENT_LIMIT,
  ENV_SUBAGENTS,
  JSONRPC_INVALID_PARAMS,
  LAUNCH_ENV_METHOD,
  PERMISSION_OPTION_ALLOW_ONCE,
  PI_SESSION_DIR_ARG,
  PI_SESSION_ID_ARG,
  PROTOCOL_VERSION,
  SUBAGENT_SESSION_DIR_SEGMENTS,
  SUBAGENT_TOOL_START,
} from '../constants.js'
import { encodeSentinelTitle } from '../permissions/gate.js'
import type { RpcExtensionUIResponse } from '../pi/types.js'
import type { CreatePiClient } from '../session/SessionConnection.js'
import { encodeSubagentTitle, type StartParams } from '../subagents/extension.js'
import { type AcpTestFixture, createAcpTestFixture, defaultFakePiSpec, TEST_MODEL, TEST_SESSION_ID, TEST_THINKING_LEVEL } from './acpTestFixture.js'
import { type FakePiClient, type FakePiSpec, makeFakePiClient } from './fixtures/fakePiClient.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const CWD = '/workspace/project'
const EXTENSION_PATH = '/tmp/pi-acp-test-subagents.mjs'
const AGENT_DIR = '/pi-acp-fixture/agent'
const SUBAGENT_DIR = join(AGENT_DIR, ...SUBAGENT_SESSION_DIR_SEGMENTS, TEST_SESSION_ID)
const OTHER_MODEL = { provider: 'openai', id: 'gpt-6', name: 'GPT 6' }
const OTHER_MODEL_VALUE = 'openai/gpt-6'
const HIGH_LEVEL = 'high'
const TASK = 'Find every call site of parseConfig'
const TITLE = 'Call sites'
const FINAL_TEXT = 'Found two call sites'
const BASH_CALL_ID = 'tc-bash'
const DEFAULT_LIMIT_PLUS_ONE = 6
const CHANGED_ENV_NAME = 'PI_ACP_TEST_PROVIDER_KEY'
const CHANGED_ENV_VALUE = 'test-key-not-real'

const EVENTS_TITLE = encodeSubagentTitle({ operation: 'events' })

// ── Scenario ──────────────────────────────────────────────────────────────────

interface Scenario {
  readonly fixture: AcpTestFixture
  readonly main: FakePiClient
  /** One fake Pi per subagent launch, in launch order. */
  readonly subagents: FakePiClient[]
}

interface ScenarioOptions {
  readonly subagentSpec?: Partial<FakePiSpec>
  readonly subagents?: boolean
  readonly subagentLimit?: number
}

let scenario: Scenario | null = null
let dialogs = 0

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  await scenario?.fixture.close()
  scenario = null
  vi.restoreAllMocks()
})

/** A main fake Pi, and a fresh subagent fake for each launch into the subagent dir. */
async function startScenario(options: ScenarioOptions = {}): Promise<Scenario> {
  const main = makeFakePiClient({ ...defaultFakePiSpec(), models: [TEST_MODEL, OTHER_MODEL], levels: [TEST_THINKING_LEVEL, HIGH_LEVEL] })
  const subagents: FakePiClient[] = []
  const createPiClient: CreatePiClient = (clientOptions) => {
    if (!(clientOptions.args ?? []).includes(PI_SESSION_DIR_ARG)) return main.createPiClient(clientOptions)
    const subagent = makeFakePiClient({
      ...defaultFakePiSpec(),
      models: [TEST_MODEL, OTHER_MODEL],
      ...options.subagentSpec,
      state: { sessionId: `sub-${subagents.length + 1}`, thinkingLevel: TEST_THINKING_LEVEL, model: TEST_MODEL, ...options.subagentSpec?.state },
    })
    subagents.push(subagent)
    return subagent.createPiClient(clientOptions)
  }
  const fixture = createAcpTestFixture({}, {
    createPiClient,
    subagents: {
      subagentRuntime: { extensionPath: EXTENSION_PATH, agentDir: AGENT_DIR },
      subagents: options.subagents,
      subagentLimit: options.subagentLimit,
    },
  })
  scenario = { fixture, main, subagents }
  await fixture.client.request(acp.methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
  await fixture.client.request(acp.methods.agent.session.new, { cwd: CWD, mcpServers: [] })
  await fixture.flushAnnouncements()
  fixture.clearTranscript()
  return scenario
}

function dialog(fake: FakePiClient, title: string): Promise<RpcExtensionUIResponse> {
  dialogs += 1
  return fake.requestUi({ type: 'extension_ui_request', id: `dialog-${dialogs}`, method: 'input', title })
}

function params(overrides: Partial<StartParams> = {}): StartParams {
  return { task: TASK, title: TITLE, model: undefined, thinkingLevel: undefined, ...overrides }
}

/** A self-started main turn that announces `start_subagent` calls, as Pi does before any `execute`. */
function announceStarts(main: FakePiClient, toolCallIds: readonly string[]): void {
  main.emit({ type: 'agent_start' } as never)
  for (const toolCallId of toolCallIds) {
    main.emit({ type: 'tool_execution_start', toolCallId, toolName: SUBAGENT_TOOL_START, args: {} } as never)
  }
}

function settleMainTurn(main: FakePiClient, toolCallIds: readonly string[]): void {
  for (const toolCallId of toolCallIds) {
    main.emit({ type: 'tool_execution_end', toolCallId, toolName: SUBAGENT_TOOL_START, result: {}, isError: false } as never)
  }
  main.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
  main.emit({ type: 'agent_settled', aborted: false } as never)
}

function start(main: FakePiClient, toolCallId: string, startParams: StartParams = params()): Promise<RpcExtensionUIResponse> {
  return dialog(main, encodeSubagentTitle({ operation: 'start', toolCallId, params: startParams }))
}

function valueOf(response: RpcExtensionUIResponse): unknown {
  if (!('value' in response)) throw new Error(`subagents test: dialog ${response.id} was not answered with a value`)
  return JSON.parse(response.value)
}

function commandTypes(fake: FakePiClient): unknown[] {
  return fake.calls.map((call) => call['type'])
}

async function promptSent(fake: FakePiClient | undefined): Promise<FakePiClient> {
  if (fake === undefined) throw new Error('subagents test: no subagent was launched')
  await vi.waitFor(() => expect(commandTypes(fake)).toContain('prompt'))
  return fake
}

function runTurn(fake: FakePiClient, text: string): void {
  fake.emit({ type: 'agent_start' } as never)
  fake.emit({ type: 'message_start', message: { role: 'assistant' } } as never)
  fake.emit({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } } as never)
  fake.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
  fake.emit({ type: 'agent_settled', aborted: false } as never)
}

function finishOf(subagentId: string, text: string, outcome = 'end_turn'): Record<string, unknown> {
  return { subagentId, title: TITLE, outcome, text, provider: TEST_MODEL.provider, model: TEST_MODEL.id }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('start_subagent', () => {
  it('launches a subagent in its own dir without the extension, inheriting model and level, and delivers its finish with usage', async () => {
    const { main, subagents } = await startScenario({
      // Starts elsewhere, so inheritance shows; the turn costs 0.5.
      subagentSpec: { state: { sessionId: 'sub-1', model: OTHER_MODEL, thinkingLevel: HIGH_LEVEL }, levels: [TEST_THINKING_LEVEL, HIGH_LEVEL], stats: (read) => ({ cost: read === 0 ? 0.25 : 0.75 }) },
    })
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])

    expect(valueOf(await start(main, 'tc-1'))).toEqual({ subagentId: 'sub-1', title: TITLE })
    const subagent = await promptSent(subagents[0])
    expect(main.spawns.map((spawn) => spawn.args)).toEqual([['-e', EXTENSION_PATH]])
    expect(subagent.spawns).toEqual([{ cwd: CWD, args: [PI_SESSION_DIR_ARG, SUBAGENT_DIR], env: undefined }])

    runTurn(subagent, FINAL_TEXT)
    expect(valueOf(await channel)).toEqual({
      ...finishOf('sub-1', FINAL_TEXT),
      usage: { input: 40, output: 15, cacheRead: 200, cacheWrite: 60, totalTokens: 315, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } },
    })
    expect(subagent.calls.filter((call) => String(call['type']).startsWith('set_') || call['type'] === 'prompt')).toEqual([
      { type: 'set_model', provider: TEST_MODEL.provider, modelId: TEST_MODEL.id },
      { type: 'set_thinking_level', level: TEST_THINKING_LEVEL },
      { type: 'prompt', message: TASK, images: [] },
      { type: 'set_session_name', name: TITLE },
    ])
    // The subagent's own output reaches no client yet.
    expect(scenario?.fixture.transcript().map((entry) => (entry.params as { sessionId: string }).sessionId)).not.toContain('sub-1')
  })

  it('applies a given model and thinking level', async () => {
    const { main, subagents } = await startScenario({ subagentSpec: { levels: [TEST_THINKING_LEVEL, HIGH_LEVEL] } })
    announceStarts(main, ['tc-1'])

    expect(valueOf(await start(main, 'tc-1', params({ model: OTHER_MODEL_VALUE, thinkingLevel: HIGH_LEVEL })))).toEqual({ subagentId: 'sub-1', title: TITLE })
    const subagent = await promptSent(subagents[0])
    expect(subagent.calls.filter((call) => call['type'] === 'set_model' || call['type'] === 'set_thinking_level')).toEqual([
      { type: 'set_model', provider: OTHER_MODEL.provider, modelId: OTHER_MODEL.id },
      { type: 'set_thinking_level', level: HIGH_LEVEL },
    ])
  })

  it('refuses an unknown model and an unsupported level with the valid values, leaving nothing running', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1', 'tc-2'])

    expect(valueOf(await start(main, 'tc-1', params({ model: 'acme/rocket' })))).toEqual({
      error: `${SUBAGENT_TOOL_START}: no model "acme/rocket" in this session; valid models: anthropic/claude-sonnet-5, ${OTHER_MODEL_VALUE}`,
    })
    expect(subagents).toHaveLength(0)

    expect(valueOf(await start(main, 'tc-2', params({ thinkingLevel: HIGH_LEVEL })))).toEqual({
      error: `${SUBAGENT_TOOL_START}: model "anthropic/claude-sonnet-5" has no thinking level "${HIGH_LEVEL}"; valid levels: ${TEST_THINKING_LEVEL}`,
    })
    expect(subagents[0]?.wasStopped()).toBe(true)
    expect(subagents[0]?.calls.map((call) => call['type'])).not.toContain('prompt')
  })

  it('refuses a start past the limit with the running count, and a limit of 0 lifts it', async () => {
    const toolCallIds = Array.from({ length: DEFAULT_LIMIT_PLUS_ONE }, (_, index) => `tc-${index + 1}`)
    const limited = await startScenario()
    announceStarts(limited.main, toolCallIds)
    // Fired together, as Pi runs one message's tool calls concurrently.
    const answers = await Promise.all(toolCallIds.map((toolCallId) => start(limited.main, toolCallId)))
    expect(answers.map(valueOf).filter((answer) => 'error' in (answer as object))).toEqual([
      { error: `${SUBAGENT_TOOL_START}: 5 subagents of this session are already running, as many as ${ENV_SUBAGENT_LIMIT} allows; start this one after one finishes` },
    ])
    expect(limited.subagents).toHaveLength(5)
    await limited.fixture.close()

    const unlimited = await startScenario({ subagentLimit: 0 })
    announceStarts(unlimited.main, toolCallIds)
    const unlimitedAnswers = await Promise.all(toolCallIds.map((toolCallId) => start(unlimited.main, toolCallId)))
    expect(unlimitedAnswers.map(valueOf).every((answer) => 'subagentId' in (answer as object))).toBe(true)
  })

  it('cancels a forged, unannounced or repeated start sentinel', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'])
    main.emit({ type: 'tool_execution_start', toolCallId: 'tc-bash', toolName: 'bash', args: {} } as never)

    await expect(start(main, 'tc-unknown')).resolves.toMatchObject({ cancelled: true })
    await expect(start(main, 'tc-bash')).resolves.toMatchObject({ cancelled: true })
    await expect(dialog(main, 'pi-acp-subagent:{"operation":"start","toolCallId":"tc-1"}')).resolves.toMatchObject({ cancelled: true })
    expect(valueOf(await start(main, 'tc-1'))).toMatchObject({ subagentId: 'sub-1' })
    await expect(start(main, 'tc-1')).resolves.toMatchObject({ cancelled: true })
    expect(subagents).toHaveLength(1)
  })
})

describe('subagent finish events', () => {
  it('are queued while no channel is open and delivered one per dialog in finish order', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1', 'tc-2'])
    await start(main, 'tc-1')
    await start(main, 'tc-2')
    const [first, second] = [await promptSent(subagents[0]), await promptSent(subagents[1])]

    runTurn(second, 'second done')
    runTurn(first, 'first done')
    for (const fake of [first, second]) {
      await vi.waitFor(() => expect(commandTypes(fake).filter((type) => type === 'get_session_stats')).toHaveLength(2))
    }
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(valueOf(await dialog(main, EVENTS_TITLE))).toMatchObject(finishOf('sub-2', 'second done'))
    expect(valueOf(await dialog(main, EVENTS_TITLE))).toMatchObject(finishOf('sub-1', 'first done'))
  })

  it('reports a cancelled subagent after session/cancel on an idle main session', async () => {
    const { fixture, main, subagents } = await startScenario()
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    settleMainTurn(main, ['tc-1'])
    const subagent = await promptSent(subagents[0])

    await fixture.client.notify(acp.methods.agent.session.cancel, { sessionId: TEST_SESSION_ID })
    await vi.waitFor(() => expect(commandTypes(subagent)).toContain('abort'))
    subagent.emit({ type: 'agent_settled', aborted: true } as never)

    expect(valueOf(await channel)).toMatchObject(finishOf('sub-1', '', 'cancelled'))
  })

  it('report the error of a subagent whose Pi exits mid-turn, with no usage', async () => {
    const { main, subagents } = await startScenario()
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])

    subagent.exit(new Error('Pi exited with code 1'))

    expect(valueOf(await channel)).toEqual({ ...finishOf('sub-1', '', 'error'), error: 'Pi exited with code 1', usage: null })
  })
})

describe('a running subagent', () => {
  it("asks the client for permission on the main session's id", async () => {
    const { fixture, main, subagents } = await startScenario()
    fixture.setPermissionResponse({ outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    subagent.emit({ type: 'agent_start' } as never)
    subagent.emit({ type: 'tool_execution_start', toolCallId: BASH_CALL_ID, toolName: 'bash', args: { command: 'ls' } } as never)

    const answer = await subagent.requestUi({
      type: 'extension_ui_request',
      id: 'gate-1',
      method: 'select',
      title: encodeSentinelTitle({ toolCallId: BASH_CALL_ID, toolName: 'bash' }),
      options: [],
    })

    expect(answer).toEqual({ type: 'extension_ui_response', id: 'gate-1', value: PERMISSION_OPTION_ALLOW_ONCE })
    expect(fixture.transcript().filter((entry) => entry.kind === 'request')).toEqual([
      expect.objectContaining({ method: acp.methods.client.session.requestPermission, params: expect.objectContaining({ sessionId: TEST_SESSION_ID }) }),
    ])
  })

  it('holds its main session against a stale relaunch until the extension has taken its finish', async () => {
    const { fixture, main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    settleMainTurn(main, ['tc-1'])
    const subagent = await promptSent(subagents[0])
    const channel = dialog(main, EVENTS_TITLE)

    await fixture.client.request(LAUNCH_ENV_METHOD, { env: { [CHANGED_ENV_NAME]: CHANGED_ENV_VALUE }, unset: [], hideProviders: [] })
    runTurn(subagent, FINAL_TEXT)
    await channel
    expect(main.wasStopped()).toBe(false)

    // The extension reopens the channel once it has handed the finish to Pi.
    void dialog(main, EVENTS_TITLE)
    await vi.waitFor(() => expect(main.wasStopped()).toBe(true))
  })

  it('is stopped when its main session closes', async () => {
    const { fixture, main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])

    await fixture.client.request(acp.methods.agent.session.close, { sessionId: TEST_SESSION_ID })

    await vi.waitFor(() => expect(subagent.wasStopped()).toBe(true))
  })
})

describe('PI_ACP_SUBAGENTS', () => {
  it('at 0 loads no extension, and a launch env request turns subagents on for the next launch', async () => {
    const { fixture, main } = await startScenario({ subagents: false })
    expect(main.spawns.map((spawn) => spawn.args)).toEqual([[]])

    const malformed = { env: { [ENV_SUBAGENTS]: 'yes' }, unset: [], hideProviders: [] }
    await expect(fixture.client.request(LAUNCH_ENV_METHOD, malformed)).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
      message: `${LAUNCH_ENV_METHOD}: env ${ENV_SUBAGENTS} must be 0, 1 or unset`,
    })
    // The idle session's Pi stops on the new launch env, and a config change wakes it.
    await fixture.client.request(LAUNCH_ENV_METHOD, { env: { [ENV_SUBAGENTS]: '1' }, unset: [], hideProviders: [] })
    await fixture.client.request(acp.methods.agent.session.setConfigOption, {
      sessionId: TEST_SESSION_ID,
      configId: CONFIG_ID_THOUGHT_LEVEL,
      value: TEST_THINKING_LEVEL,
    })

    expect(main.spawns.at(-1)?.args).toEqual(['-e', EXTENSION_PATH, PI_SESSION_ID_ARG, TEST_SESSION_ID])
  })
})
