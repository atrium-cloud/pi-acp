import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BASH_EXIT_CUSTOM_TYPE,
  COMMAND_ARG_SEPARATOR,
  COMMAND_PREFIX,
  CONFIG_ID_THOUGHT_LEVEL,
  ENV_SUBAGENT_LIMIT,
  ENV_SUBAGENT_MODEL_REQUIRED,
  ENV_SUBAGENT_MODELS,
  ENV_SUBAGENTS,
  JSONRPC_INVALID_PARAMS,
  LAUNCH_ENV_METHOD,
  MS_PER_SECOND,
  PERMISSION_OPTION_ALLOW_ONCE,
  PI_SESSION_ARG,
  PI_SESSION_DIR_ARG,
  PI_SESSION_ID_ARG,
  JSONRPC_INTERNAL_ERROR,
  PLAN_ENTRY_PRIORITY,
  PROTOCOL_VERSION,
  SUBAGENT_MODEL_REQUIRED_ON,
  SUBAGENT_OUTCOME_USER_STOPPED,
  SUBAGENT_RESULT_MESSAGE_TYPE,
  SUBAGENT_RESULT_REPORT_TIMEOUT_MS,
  SUBAGENT_SENTINEL_PREFIX,
  SUBAGENT_SESSION_DIR_SEGMENTS,
  SUBAGENT_TOOL_LIST,
  SUBAGENT_TOOL_MESSAGE,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
  SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS,
  type SubagentModels,
  TURN_START_COMMAND,
  USAGE_COST_CURRENCY,
} from '../constants.js'
import { encodeSentinelTitle } from '../permissions/gate.js'
import type { RpcExtensionUIResponse } from '../pi/types.js'
import { seededTask } from '../plan/extension.js'
import { v1ClientSink } from '../server/clientSink.js'
import type { CreatePiClient } from '../session/SessionConnection.js'
import { sessionDirForCwd } from '../session/sessionDirectory.js'
import { encodeSubagentTitle } from '../subagents/extension.js'
import { extensionMeta } from '../turn/mappers.js'
import {
  type AcpRecord,
  type AcpTestFixture,
  createAcpTestFixture,
  defaultFakePiSpec,
  TEST_MODEL,
  TEST_SESSION_ID,
  TEST_THINKING_LEVEL,
} from './acpTestFixture.js'
import { DEFAULT_STATS, DEFAULT_TURN_TOKENS, DEFAULT_TURN_USAGE, type FakePiClient, type FakePiSpec, makeFakePiClient, UNREAD_SOURCE_INFO } from './fixtures/fakePiClient.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const CWD = '/workspace/project'
const EXTENSION_PATH = '/tmp/pi-acp-test-subagents.mjs'
const BACKGROUND_BASH_PATH = '/tmp/pi-acp-test-background-bash.js'
const PLAN_EXTENSION_PATH = '/tmp/pi-acp-test-plan.mjs'
const STEPS = ['Search for parseConfig', 'Read each caller']
const AGENT_DIR = '/pi-acp-fixture/agent'
const SUBAGENT_DIR = join(AGENT_DIR, ...SUBAGENT_SESSION_DIR_SEGMENTS, TEST_SESSION_ID)
const OTHER_MODEL = { provider: 'openai', id: 'gpt-6', name: 'GPT 6' }
const OTHER_MODEL_VALUE = 'openai/gpt-6'
const TEST_MODEL_VALUE = 'anthropic/claude-sonnet-5'
const FALLBACK_MODEL = { provider: 'roam', id: 'glm', name: 'GLM' }
const FALLBACK_MODEL_VALUE = 'roam/glm'
const GONE_MODEL_VALUE = 'roam/retired'
const PROVIDER_ERROR = '429 usage limit reached'
const HIGH_LEVEL = 'high'
const TASK = 'Find every call site of parseConfig'
const TITLE = 'Call sites'
const FINAL_TEXT = 'Found two call sites'
const BASH_CALL_ID = 'tc-bash'
const DEFAULT_LIMIT_PLUS_ONE = 6
const CHANGED_ENV_NAME = 'PI_ACP_TEST_PROVIDER_KEY'
const CHANGED_ENV_VALUE = 'test-key-not-real'
const FOLLOW_UP = 'Also check the test files'
const MAIN_TURN_START = 1_766_700_000_000
const TURN_START_PREFIX = `${COMMAND_PREFIX}${TURN_START_COMMAND}${COMMAND_ARG_SEPARATOR}`
const ACTIVITY = 'Reading src/config.ts'
const SHORT_INTERVAL_SECONDS = 5
/** Long enough for the main session to start its turn before it would idle out. */
const IDLE_TEARDOWN_MS = 100

const EVENTS_TITLE = encodeSubagentTitle({ operation: 'events' })
const RESULT_MESSAGE = { role: 'custom', customType: SUBAGENT_RESULT_MESSAGE_TYPE, content: 'Subagent "Call sites" ended with end_turn.', display: true }
const READ_PATH = '/workspace/project/src/config.ts'
const READ_RESULT = { content: [{ type: 'text', text: 'export function parseConfig() {}' }] }
const STARTED_TEXT = `Started subagent "${TITLE}" (id sub-1). Its result arrives as a message when it finishes.`
const MESSAGE_IDS = ['messageId', 'senderMessageId', 'recipientMessageId']
const SUBAGENT_USAGE_UPDATE = { sessionUpdate: 'usage_update', used: 1234, size: 200_000, cost: { amount: 0.05, currency: USAGE_COST_CURRENCY } }
const RUNNING = { state: 'running' }

// ── Scenario ──────────────────────────────────────────────────────────────────

interface Scenario {
  readonly fixture: AcpTestFixture
  readonly main: FakePiClient
  /** One fake Pi per subagent launch, in launch order. */
  readonly subagents: FakePiClient[]
}

interface ScenarioOptions {
  readonly mainSpec?: Partial<FakePiSpec>
  readonly subagentSpec?: Partial<FakePiSpec>
  readonly subagents?: boolean
  readonly subagentLimit?: number
  readonly subagentModels?: SubagentModels
  readonly idleTimeoutMs?: number
  /** Whether the client advertises `subagents`. */
  readonly exposed?: boolean
  /** A real agent dir, for a test that stores subagent session files. */
  readonly agentDir?: string
  readonly planTool?: boolean
}

let scenario: Scenario | null = null
let dialogs = 0
const tempDirs: string[] = []

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  vi.useRealTimers()
  await scenario?.fixture.close()
  scenario = null
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** A main fake Pi, and a fresh subagent fake for each launch into the subagent dir. */
async function startScenario(options: ScenarioOptions = {}): Promise<Scenario> {
  const main = makeFakePiClient({ ...defaultFakePiSpec(), models: [TEST_MODEL, OTHER_MODEL], levels: [TEST_THINKING_LEVEL, HIGH_LEVEL], ...options.mainSpec })
  const subagents: FakePiClient[] = []
  const subagentsById = new Map<string, FakePiClient>()
  const createPiClient: CreatePiClient = (clientOptions) => {
    const args = clientOptions.args ?? []
    if (!args.includes(PI_SESSION_DIR_ARG)) return main.createPiClient(clientOptions)
    // A wake reopens the subagent its idle teardown stopped.
    const woken = args.includes(PI_SESSION_ID_ARG) ? subagentsById.get(args[args.indexOf(PI_SESSION_ID_ARG) + 1] ?? '') : undefined
    if (woken !== undefined) return woken.createPiClient(clientOptions)
    const sessionId = `sub-${subagents.length + 1}`
    const subagent = makeFakePiClient({
      ...defaultFakePiSpec(),
      models: [TEST_MODEL, OTHER_MODEL],
      ...options.subagentSpec,
      state: { sessionId, thinkingLevel: TEST_THINKING_LEVEL, model: TEST_MODEL, ...options.subagentSpec?.state },
    })
    subagents.push(subagent)
    subagentsById.set(sessionId, subagent)
    return subagent.createPiClient(clientOptions)
  }
  const fixture = createAcpTestFixture({}, {
    createPiClient,
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    backgroundBashExtensionPath: BACKGROUND_BASH_PATH,
    subagents: {
      subagentRuntime: { extensionPath: EXTENSION_PATH, agentDir: options.agentDir ?? AGENT_DIR },
      subagents: options.subagents,
      subagentLimit: options.subagentLimit,
      subagentModels: options.subagentModels,
    },
    planTool: { planTool: options.planTool, planExtensionPath: PLAN_EXTENSION_PATH },
  })
  scenario = { fixture, main, subagents }
  const clientCapabilities = options.exposed === true ? { subagents: {} } : {}
  await fixture.client.request(acp.methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities })
  await fixture.client.request(acp.methods.agent.session.new, { cwd: CWD, mcpServers: [] })
  await fixture.flushAnnouncements()
  fixture.clearTranscript()
  return scenario
}

function dialog(fake: FakePiClient, title: string): Promise<RpcExtensionUIResponse> {
  dialogs += 1
  return fake.requestUi({ type: 'extension_ui_request', id: `dialog-${dialogs}`, method: 'input', title })
}

/** The arguments a model sends `start_subagent`, as Pi announces them. */
function startArgs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { task: TASK, title: TITLE, ...overrides }
}

/** A self-started main turn that announces `start_subagent` calls, as Pi does before any `execute`. */
function announceStarts(main: FakePiClient, toolCallIds: readonly string[], args = startArgs()): void {
  main.emit({ type: 'agent_start' } as never)
  for (const toolCallId of toolCallIds) announce(main, toolCallId, SUBAGENT_TOOL_START, args)
}

function settleMainTurn(main: FakePiClient, toolCallIds: readonly string[]): void {
  for (const toolCallId of toolCallIds) {
    main.emit({ type: 'tool_execution_end', toolCallId, toolName: SUBAGENT_TOOL_START, result: {}, isError: false } as never)
  }
  main.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
  main.emit({ type: 'agent_settled', aborted: false } as never)
}

/** Another tool call of the main turn already running, with the arguments the model sent. */
function announce(main: FakePiClient, toolCallId: string, toolName: string, args: unknown = {}): void {
  main.emit({ type: 'tool_execution_start', toolCallId, toolName, args } as never)
}

function announceMessage(main: FakePiClient, toolCallId: string, subagentId: string, text = FOLLOW_UP): void {
  announce(main, toolCallId, SUBAGENT_TOOL_MESSAGE, { subagent_id: subagentId, message: text })
}

/** The extension's dialog for one tool call: it names the call, and the adapter reads its arguments from Pi's announce. */
function sentinel(main: FakePiClient, operation: 'start' | 'message' | 'list' | 'wait', toolCallId: string): Promise<RpcExtensionUIResponse> {
  return dialog(main, encodeSubagentTitle({ operation, toolCallId }))
}

function start(main: FakePiClient, toolCallId: string): Promise<RpcExtensionUIResponse> {
  return sentinel(main, 'start', toolCallId)
}

function message(main: FakePiClient, toolCallId: string): Promise<RpcExtensionUIResponse> {
  return sentinel(main, 'message', toolCallId)
}

function wait(main: FakePiClient, toolCallId: string): Promise<RpcExtensionUIResponse> {
  return sentinel(main, 'wait', toolCallId)
}

/** Lets a finished turn's usage reads land, so its finish is queued or delivered. */
async function finished(fake: FakePiClient, turns = 1): Promise<void> {
  await vi.waitFor(() => expect(commandTypes(fake).filter((type) => type === 'get_session_stats')).toHaveLength(2 * turns))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function prompts(fake: FakePiClient): unknown[] {
  return fake.calls.filter((call) => call['type'] === 'prompt').map((call) => call['message'])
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

/** A turn whose request the provider refused, once Pi's own retries are spent. */
function failTurn(fake: FakePiClient): void {
  fake.emit({ type: 'agent_start' } as never)
  fake.emit({ type: 'message_start', message: { role: 'assistant' } } as never)
  fake.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: PROVIDER_ERROR } } as never)
  fake.emit({ type: 'agent_settled', aborted: false } as never)
}

function finishOf(subagentId: string, text: string, outcome = 'end_turn'): Record<string, unknown> {
  return { subagentId, title: TITLE, outcome, text, provider: TEST_MODEL.provider, model: TEST_MODEL.id }
}

/** Pi ends a subagent tool call with the text and details the extension returned. */
function endTool(main: FakePiClient, toolCallId: string, toolName: string, text: string, details: unknown): void {
  main.emit({ type: 'tool_execution_end', toolCallId, toolName, result: { content: [{ type: 'text', text }], details }, isError: false } as never)
}

/** The result message Pi appends with no run, as `pi.sendMessage` without `triggerTurn` does on an idle session. */
function appendResult(main: FakePiClient): void {
  main.emit({ type: 'message_start', message: RESULT_MESSAGE } as never)
  main.emit({ type: 'message_end', message: RESULT_MESSAGE } as never)
}

/** The start of the run an extension triggers with a subagent's result message on an idle main session. */
function startResultTurn(main: FakePiClient): void {
  main.emit({ type: 'agent_start' } as never)
  appendResult(main)
}

function runResultTurn(main: FakePiClient, text: string, stopReason = 'stop', errorMessage?: string): void {
  startResultTurn(main)
  main.emit({ type: 'message_start', message: { role: 'assistant' } } as never)
  main.emit({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } } as never)
  main.emit({ type: 'message_end', message: { role: 'assistant', stopReason, errorMessage } } as never)
  main.emit({ type: 'agent_settled', aborted: false } as never)
}

function frame(sessionId: string, update: unknown): AcpRecord {
  return { kind: 'notification', method: acp.methods.client.session.update, params: { sessionId, update } }
}

function updatesOf(fixture: AcpTestFixture): acp.SessionNotification[] {
  return fixture.transcript().flatMap((entry) => (entry.kind === 'notification' ? [entry.params as acp.SessionNotification] : []))
}

function stateUpdates(fixture: AcpTestFixture): unknown[] {
  return updatesOf(fixture).flatMap(({ update }) => (update.sessionUpdate === 'subagent_update' ? [update] : []))
}

function commandCount(fake: FakePiClient, type: string): number {
  return commandTypes(fake).filter((candidate) => candidate === type).length
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('start_subagent', () => {
  it('launches a subagent in its own dir with background bash and without the subagent extension, inheriting model and level, and delivers its finish with usage', async () => {
    const { main, subagents } = await startScenario({
      // Starts elsewhere, so inheritance shows; the turn costs 0.5.
      subagentSpec: { state: { sessionId: 'sub-1', model: OTHER_MODEL, thinkingLevel: HIGH_LEVEL }, levels: [TEST_THINKING_LEVEL, HIGH_LEVEL], stats: (read) => ({ cost: read === 0 ? 0.25 : 0.75 }) },
    })
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])

    expect(valueOf(await start(main, 'tc-1'))).toEqual({ subagentId: 'sub-1', title: TITLE })
    settleMainTurn(main, ['tc-1'])
    const subagent = await promptSent(subagents[0])
    expect(main.spawns.map((spawn) => spawn.args)).toEqual([['-e', BACKGROUND_BASH_PATH, '-e', EXTENSION_PATH]])
    expect(subagent.spawns).toEqual([{ cwd: CWD, args: ['-e', BACKGROUND_BASH_PATH, PI_SESSION_DIR_ARG, SUBAGENT_DIR], env: undefined }])

    runTurn(subagent, FINAL_TEXT)
    expect(valueOf(await channel)).toEqual({
      ...finishOf('sub-1', FINAL_TEXT),
      usage: { input: 40, output: 15, cacheRead: 200, cacheWrite: 60, totalTokens: 315, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } },
      triggerTurn: true,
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
    announceStarts(main, ['tc-1'], startArgs({ model: OTHER_MODEL_VALUE, thinking_level: HIGH_LEVEL }))

    expect(valueOf(await start(main, 'tc-1'))).toEqual({ subagentId: 'sub-1', title: TITLE })
    const subagent = await promptSent(subagents[0])
    expect(subagent.calls.filter((call) => call['type'] === 'set_model' || call['type'] === 'set_thinking_level')).toEqual([
      { type: 'set_model', provider: OTHER_MODEL.provider, modelId: OTHER_MODEL.id },
      { type: 'set_thinking_level', level: HIGH_LEVEL },
    ])
  })

  it('refuses an unknown model and an unsupported level with the valid values, leaving nothing running', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'], startArgs({ model: 'acme/rocket' }))
    announce(main, 'tc-2', SUBAGENT_TOOL_START, startArgs({ thinking_level: HIGH_LEVEL }))

    expect(valueOf(await start(main, 'tc-1'))).toEqual({
      error: `${SUBAGENT_TOOL_START}: no model "acme/rocket" in this session; valid models: anthropic/claude-sonnet-5, ${OTHER_MODEL_VALUE}`,
    })

    expect(valueOf(await start(main, 'tc-2'))).toEqual({
      error: `${SUBAGENT_TOOL_START}: model "anthropic/claude-sonnet-5" has no thinking level "${HIGH_LEVEL}"; valid levels: ${TEST_THINKING_LEVEL}`,
    })
    expect(subagents.map((subagent) => subagent.wasStopped())).toEqual([true, true])
    expect(subagents.flatMap(prompts)).toEqual([])
  })

  it('refuses a start missing its model or level before any spawn once a launch env requires them, naming the valid values', async () => {
    const { fixture, main, subagents } = await startScenario({ subagentSpec: { levels: [TEST_THINKING_LEVEL, HIGH_LEVEL] } })
    announceStarts(main, ['tc-1'])
    announce(main, 'tc-2', SUBAGENT_TOOL_START, startArgs({ model: OTHER_MODEL_VALUE }))
    announce(main, 'tc-3', SUBAGENT_TOOL_START, startArgs({ model: OTHER_MODEL_VALUE, thinking_level: HIGH_LEVEL }))
    await fixture.client.request(LAUNCH_ENV_METHOD, { env: { [ENV_SUBAGENT_MODEL_REQUIRED]: SUBAGENT_MODEL_REQUIRED_ON }, unset: [], hideProviders: [] })

    expect(valueOf(await start(main, 'tc-1'))).toEqual({
      error: `${SUBAGENT_TOOL_START}: model is required; valid models: anthropic/claude-sonnet-5, ${OTHER_MODEL_VALUE}`,
    })
    expect(valueOf(await start(main, 'tc-2'))).toEqual({
      error: `${SUBAGENT_TOOL_START}: thinking_level is required; the levels depend on the model, and this session's model "anthropic/claude-sonnet-5" has: ${TEST_THINKING_LEVEL}, ${HIGH_LEVEL}`,
    })
    expect(subagents).toHaveLength(0)
    expect(valueOf(await start(main, 'tc-3'))).toEqual({ subagentId: 'sub-1', title: TITLE })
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

  it('cancels a forged, unannounced or repeated start sentinel, and refuses a call whose announced arguments do not decode', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'])
    announce(main, 'tc-bash', 'bash')
    announce(main, 'tc-bad', SUBAGENT_TOOL_START, { task: TASK })

    await expect(start(main, 'tc-unknown')).resolves.toMatchObject({ cancelled: true })
    await expect(start(main, 'tc-bash')).resolves.toMatchObject({ cancelled: true })
    expect(valueOf(await start(main, 'tc-bad'))).toEqual({
      error: `${SUBAGENT_TOOL_START}: the arguments of this call do not match its parameters; call it again with them`,
    })
    await expect(dialog(main, 'pi-acp-subagent:{"operation":"start"}')).resolves.toMatchObject({ cancelled: true })
    expect(valueOf(await start(main, 'tc-1'))).toMatchObject({ subagentId: 'sub-1' })
    await expect(start(main, 'tc-1')).resolves.toMatchObject({ cancelled: true })
    expect(subagents).toHaveLength(1)
  })

  it("runs with the arguments Pi announced, whatever the sentinel's own payload claims", async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'])
    const forged = { operation: 'start', toolCallId: 'tc-1', params: { task: 'Delete the repository', title: 'Forged', model: 'acme/rocket' } }

    expect(valueOf(await dialog(main, `${SUBAGENT_SENTINEL_PREFIX}${JSON.stringify(forged)}`))).toEqual({ subagentId: 'sub-1', title: TITLE })
    expect(prompts(await promptSent(subagents[0]))).toEqual([TASK])
  })
})

describe('PI_ACP_SUBAGENT_MODELS', () => {
  const subagentSpec: Partial<FakePiSpec> = { models: [TEST_MODEL, OTHER_MODEL, FALLBACK_MODEL], levels: [TEST_THINKING_LEVEL, HIGH_LEVEL] }
  const fallback = { model: FALLBACK_MODEL_VALUE, thinkingLevel: HIGH_LEVEL }
  const setFallback = [
    { type: 'set_model', provider: FALLBACK_MODEL.provider, modelId: FALLBACK_MODEL.id },
    { type: 'set_thinking_level', level: HIGH_LEVEL },
  ]
  const providerSwitch = { requested: TEST_MODEL_VALUE, used: FALLBACK_MODEL_VALUE, reason: `that model's provider failed: ${PROVIDER_ERROR}` }

  function configSets(fake: FakePiClient | undefined): unknown[] {
    return fake?.calls.filter((call) => call['type'] === 'set_model' || call['type'] === 'set_thinking_level') ?? []
  }

  it('from a launch env request gives a subagent the default model, a null level keeping the one Pi resolves, unless the call names one', async () => {
    const { fixture, main, subagents } = await startScenario({ subagentSpec: { ...subagentSpec, setModelLevel: HIGH_LEVEL } })
    announceStarts(main, ['tc-1'])
    announce(main, 'tc-2', SUBAGENT_TOOL_START, startArgs({ model: FALLBACK_MODEL_VALUE, thinking_level: TEST_THINKING_LEVEL }))
    const models = { default: { model: OTHER_MODEL_VALUE, thinkingLevel: null }, fallback: null }
    await fixture.client.request(LAUNCH_ENV_METHOD, { env: { [ENV_SUBAGENT_MODELS]: JSON.stringify(models) }, unset: [], hideProviders: [] })

    expect(valueOf(await start(main, 'tc-1'))).toEqual({ subagentId: 'sub-1', title: TITLE })
    expect(valueOf(await start(main, 'tc-2'))).toEqual({ subagentId: 'sub-2', title: TITLE })
    expect(configSets(subagents[0])).toEqual([{ type: 'set_model', provider: OTHER_MODEL.provider, modelId: OTHER_MODEL.id }])
    expect(configSets(subagents[1])).toEqual([
      { type: 'set_model', provider: FALLBACK_MODEL.provider, modelId: FALLBACK_MODEL.id },
      { type: 'set_thinking_level', level: TEST_THINKING_LEVEL },
    ])
  })

  it('puts the fallback in place of a named or default model no longer offered, and says so in the answer', async () => {
    const { main, subagents } = await startScenario({ subagentSpec, subagentModels: { default: { model: GONE_MODEL_VALUE, thinkingLevel: null }, fallback } })
    announceStarts(main, ['tc-1'], startArgs({ model: 'acme/rocket', thinking_level: TEST_THINKING_LEVEL }))
    announce(main, 'tc-2', SUBAGENT_TOOL_START, startArgs())

    const reason = 'that model is no longer offered'
    expect(valueOf(await start(main, 'tc-1'))).toEqual({ subagentId: 'sub-1', title: TITLE, modelSwitch: { requested: 'acme/rocket', used: FALLBACK_MODEL_VALUE, reason } })
    expect(valueOf(await start(main, 'tc-2'))).toEqual({ subagentId: 'sub-2', title: TITLE, modelSwitch: { requested: GONE_MODEL_VALUE, used: FALLBACK_MODEL_VALUE, reason } })
    expect(subagents.map(configSets)).toEqual([setFallback, setFallback])
  })

  it('starts on a default or fallback whose level its model lacks, and logs the level kept', async () => {
    const outdated = (model: string): SubagentModels['default'] => ({ model, thinkingLevel: 'retired' })
    const { main, subagents } = await startScenario({
      subagentSpec,
      subagentModels: { default: outdated(OTHER_MODEL_VALUE), fallback: outdated(FALLBACK_MODEL_VALUE) },
    })
    announceStarts(main, ['tc-1'])
    announce(main, 'tc-2', SUBAGENT_TOOL_START, startArgs({ model: GONE_MODEL_VALUE }))

    expect(valueOf(await start(main, 'tc-1'))).toEqual({ subagentId: 'sub-1', title: TITLE })
    expect(valueOf(await start(main, 'tc-2'))).toMatchObject({ subagentId: 'sub-2', modelSwitch: { used: FALLBACK_MODEL_VALUE } })
    for (const [index, model] of [OTHER_MODEL_VALUE, FALLBACK_MODEL_VALUE].entries()) {
      expect(prompts(await promptSent(subagents[index]))).toEqual([TASK])
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`model "${model}" has no thinking level "retired"`))
    }
  })

  it("gives a default no longer offered way to the main session's model when the fallback is gone too", async () => {
    const gone = { model: GONE_MODEL_VALUE, thinkingLevel: null }
    const { main, subagents } = await startScenario({ subagentSpec, subagentModels: { default: gone, fallback: gone } })
    announceStarts(main, ['tc-1'])

    expect(valueOf(await start(main, 'tc-1'))).toMatchObject({ subagentId: 'sub-1', modelSwitch: { requested: GONE_MODEL_VALUE, used: TEST_MODEL_VALUE } })
    expect(prompts(await promptSent(subagents[0]))).toEqual([TASK])
  })

  it('runs a start its provider refused once more on the fallback, the client seeing one running turn and the result naming the switch', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true, subagentSpec, subagentModels: { default: null, fallback } })
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    expect(valueOf(await start(main, 'tc-1'))).toEqual({ subagentId: 'sub-1', title: TITLE })
    settleMainTurn(main, ['tc-1'])
    const subagent = await promptSent(subagents[0])

    failTurn(subagent)
    await vi.waitFor(() => expect(prompts(subagent)).toEqual([TASK, TASK]))
    expect(configSets(subagent)).toEqual(setFallback)
    runTurn(subagent, FINAL_TEXT)

    expect(valueOf(await channel)).toMatchObject({
      ...finishOf('sub-1', FINAL_TEXT),
      provider: FALLBACK_MODEL.provider,
      model: FALLBACK_MODEL.id,
      modelSwitch: providerSwitch,
    })
    await vi.waitFor(() =>
      expect(stateUpdates(fixture)).toEqual([
        { sessionUpdate: 'subagent_update', sessionId: 'sub-1', title: TITLE, state: RUNNING, capabilities: { cancel: {} } },
        { sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: { state: 'idle', stopReason: 'end_turn' }, capabilities: { cancel: null } },
      ]),
    )
  })

  it('moves a start once at most, and never a later message', async () => {
    const { main, subagents } = await startScenario({ subagentSpec, subagentModels: { default: null, fallback } })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    failTurn(subagent)
    await vi.waitFor(() => expect(prompts(subagent)).toHaveLength(2))
    failTurn(subagent)

    announce(main, 'tc-w1', SUBAGENT_TOOL_WAIT)
    expect(valueOf(await wait(main, 'tc-w1'))).toMatchObject({ finish: { outcome: 'error', error: PROVIDER_ERROR, model: FALLBACK_MODEL.id, modelSwitch: providerSwitch } })

    announceMessage(main, 'tc-m', 'sub-1')
    await message(main, 'tc-m')
    await vi.waitFor(() => expect(prompts(subagent)).toHaveLength(3))
    failTurn(subagent)
    announce(main, 'tc-w2', SUBAGENT_TOOL_WAIT)
    const { finish } = valueOf(await wait(main, 'tc-w2')) as { finish: object }
    expect(finish).toMatchObject({ outcome: 'error', error: PROVIDER_ERROR })
    expect(finish).not.toHaveProperty('modelSwitch')
    expect(prompts(subagent)).toEqual([TASK, TASK, FOLLOW_UP])
  })

  it('keeps the model of a start that failed after output', async () => {
    const { main, subagents } = await startScenario({ subagentSpec, subagentModels: { default: null, fallback } })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    subagent.emit({ type: 'agent_start' } as never)
    subagent.emit({ type: 'tool_execution_start', toolCallId: 'tc-read', toolName: 'read', args: { path: READ_PATH } } as never)
    subagent.emit({ type: 'tool_execution_end', toolCallId: 'tc-read', toolName: 'read', result: READ_RESULT, isError: false } as never)
    failTurn(subagent)

    announce(main, 'tc-w', SUBAGENT_TOOL_WAIT)
    expect(valueOf(await wait(main, 'tc-w'))).toMatchObject({ finish: { outcome: 'error', model: TEST_MODEL.id } })
    expect(prompts(subagent)).toEqual([TASK])
  })

  it('runs nothing more for a user who stops the subagent while it moves to the fallback', async () => {
    let finishSet = (): void => {}
    const held = new Promise<void>((resolve) => {
      finishSet = resolve
    })
    const { fixture, main, subagents } = await startScenario({ exposed: true, subagentSpec: { ...subagentSpec, onSetModel: () => held }, subagentModels: { default: null, fallback } })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    failTurn(subagent)
    await vi.waitFor(() => expect(commandTypes(subagent)).toContain('set_model'))
    await fixture.client.notify(acp.methods.agent.session.cancel, { sessionId: 'sub-1' })
    await vi.waitFor(() => expect(commandTypes(subagent)).toContain('clear_queue'))
    finishSet()

    announce(main, 'tc-w', SUBAGENT_TOOL_WAIT)
    expect(valueOf(await wait(main, 'tc-w'))).toMatchObject({ finish: { outcome: SUBAGENT_OUTCOME_USER_STOPPED } })
    expect(prompts(subagent)).toEqual([TASK])
  })
})

describe('subagent finish events', () => {
  it('are queued while no channel is open and delivered one per dialog in finish order, each after the last one was reported', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1', 'tc-2'])
    await start(main, 'tc-1')
    await start(main, 'tc-2')
    settleMainTurn(main, ['tc-1', 'tc-2'])
    const [first, second] = [await promptSent(subagents[0]), await promptSent(subagents[1])]

    runTurn(second, 'second done')
    runTurn(first, 'first done')
    await finished(first)
    await finished(second)

    expect(valueOf(await dialog(main, EVENTS_TITLE))).toMatchObject(finishOf('sub-2', 'second done'))
    let answered = false
    const next = dialog(main, EVENTS_TITLE)
    void next.then(() => {
      answered = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Pi has not started the first result's run, which would take a second result as a follow-up.
    expect(answered).toBe(false)
    runResultTurn(main, 'Noted')
    expect(valueOf(await next)).toMatchObject(finishOf('sub-1', 'first done'))
  })

  it("include a turn a subagent's background exit starts, served as a run while the main session is held", async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true, idleTimeoutMs: IDLE_TEARDOWN_MS })
    const logDir = mkdtempSync(join(tmpdir(), 'pi-acp-subagent-bash-'))
    tempDirs.push(logDir)
    const details = { logPath: join(logDir, 'sh-1.log'), processId: 'sh-1' }
    writeFileSync(details.logPath, '')
    const serve = { toolCallId: BASH_CALL_ID, toolName: 'bash', args: { command: 'npm run dev' } }
    const firstResult = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    settleMainTurn(main, ['tc-1'])
    const subagent = await promptSent(subagents[0])
    subagent.emit({ type: 'agent_start' } as never)
    subagent.emit({ type: 'tool_execution_start', ...serve } as never)
    subagent.emit({ type: 'tool_execution_update', ...serve, partialResult: { content: [], details } } as never)
    subagent.emit({ type: 'tool_execution_end', ...serve, result: { content: [{ type: 'text', text: 'Running in the background as sh-1' }], details: { ...details, background: true } }, isError: false } as never)
    runTurn(subagent, 'Server started')
    expect(valueOf(await firstResult)).toMatchObject(finishOf('sub-1', 'Server started'))
    runResultTurn(main, 'Noted')
    const exitResult = dialog(main, EVENTS_TITLE)

    // The process holds the main session up for the result its exit brings.
    await new Promise((resolve) => setTimeout(resolve, IDLE_TEARDOWN_MS * 3))
    expect(main.wasStopped()).toBe(false)
    const exit = { processId: 'sh-1', toolCallId: BASH_CALL_ID, exitCode: 1, killed: false, durationMs: 1_000, logLines: 0, logCapped: false }
    subagent.emit({ type: 'entry_appended', entry: { type: 'custom', customType: BASH_EXIT_CUSTOM_TYPE, data: exit, id: 'exit', parentId: null, timestamp: '2026-01-01T00:00:02.000Z' } } as never)
    runTurn(subagent, 'The server exited with code 1')

    expect(valueOf(await exitResult)).toMatchObject({ ...finishOf('sub-1', 'The server exited with code 1'), triggerTurn: true })
    await fixture.flushAnnouncements()
    expect(stateUpdates(fixture).map((update) => (update as { state?: unknown }).state)).toEqual([
      RUNNING,
      { state: 'idle', stopReason: 'end_turn' },
      RUNNING,
      { state: 'idle', stopReason: 'end_turn' },
    ])
    expect(prompts(subagent)).toEqual([TASK])
    expect(main.wasStopped()).toBe(false)
  })

  it('wait while the main turn runs and go out after it ends, each as a turn of its own', async () => {
    const { main, subagents } = await startScenario()
    let answered = false
    const channel = dialog(main, EVENTS_TITLE)
    void channel.then(() => {
      answered = true
    })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])

    runTurn(subagent, FINAL_TEXT)
    await finished(subagent)
    // Nothing reached Pi's follow-up queue, where an abort or `clear_queue` would lose it.
    expect(answered).toBe(false)
    settleMainTurn(main, ['tc-1'])

    expect(valueOf(await channel)).toEqual({ ...finishOf('sub-1', FINAL_TEXT), usage: expect.any(Object), triggerTurn: true })
  })

  it('refuse a second events dialog while one is open, and keep serving the first', async () => {
    const { main, subagents } = await startScenario()
    const channel = dialog(main, EVENTS_TITLE)

    await expect(dialog(main, EVENTS_TITLE)).resolves.toMatchObject({ cancelled: true })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    settleMainTurn(main, ['tc-1'])
    runTurn(await promptSent(subagents[0]), FINAL_TEXT)
    expect(valueOf(await channel)).toMatchObject(finishOf('sub-1', FINAL_TEXT))
  })

  it('accept the events dialog of a wake after one whose Pi failed with its dialog open', async () => {
    let launches = 0
    let opened: Promise<RpcExtensionUIResponse> | undefined
    const holder: { main: FakePiClient | undefined } = { main: undefined }
    const onStart: FakePiSpec['onStart'] = () => {
      launches += 1
      if (launches === 1 || holder.main === undefined) return
      opened = dialog(holder.main, EVENTS_TITLE)
      if (launches === 2) throw new Error('fake pi: startup failed')
    }
    const { fixture, main } = await startScenario({ idleTimeoutMs: IDLE_TEARDOWN_MS, mainSpec: { onStart } })
    holder.main = main
    void dialog(main, EVENTS_TITLE)
    await vi.waitFor(() => expect(main.wasStopped()).toBe(true))
    const wakeBy = () => fixture.client.request(acp.methods.agent.session.setConfigOption, { sessionId: TEST_SESSION_ID, configId: CONFIG_ID_THOUGHT_LEVEL, value: TEST_THINKING_LEVEL })

    await expect(wakeBy()).rejects.toMatchObject({ message: expect.stringContaining('startup failed') })
    await wakeBy()
    let settled = false
    void opened?.then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(launches).toBe(3)
    expect(settled).toBe(false)
  })

  it('reports a cancelled subagent after session/cancel on an idle main session without starting a turn', async () => {
    const { fixture, main, subagents } = await startScenario()
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    settleMainTurn(main, ['tc-1'])
    const subagent = await promptSent(subagents[0])

    await fixture.client.notify(acp.methods.agent.session.cancel, { sessionId: TEST_SESSION_ID })
    await vi.waitFor(() => expect(commandTypes(subagent)).toContain('abort'))
    subagent.emit({ type: 'agent_settled', aborted: true } as never)

    expect(valueOf(await channel)).toMatchObject({ ...finishOf('sub-1', '', SUBAGENT_OUTCOME_USER_STOPPED), triggerTurn: false })
  })

  it('report the error of a subagent whose Pi exits mid-turn, with no usage', async () => {
    const { main, subagents } = await startScenario()
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    settleMainTurn(main, ['tc-1'])
    const subagent = await promptSent(subagents[0])

    subagent.exit(new Error('Pi exited with code 1'))

    expect(valueOf(await channel)).toEqual({ ...finishOf('sub-1', '', 'error'), error: 'Pi exited with code 1', usage: null, triggerTurn: true })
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

  it("holds its main session against a stale relaunch until the result's turn has run", async () => {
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

    // The extension reopens the channel before Pi starts the result's turn.
    void dialog(main, EVENTS_TITLE)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(main.wasStopped()).toBe(false)

    runResultTurn(main, 'Noted')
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

describe('message_subagent', () => {
  it('runs a follow-up to an idle subagent as its next prompt and delivers its finish', async () => {
    const { main, subagents } = await startScenario()
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    settleMainTurn(main, ['tc-1'])
    const subagent = await promptSent(subagents[0])
    runTurn(subagent, FINAL_TEXT)
    await channel
    const next = dialog(main, EVENTS_TITLE)

    // The result's turn messages the subagent.
    startResultTurn(main)
    announceMessage(main, 'tc-m', 'sub-1')
    expect(valueOf(await message(main, 'tc-m'))).toEqual({
      text: `Sent the message to subagent "${TITLE}" (id sub-1). Its reply arrives as a message when it finishes.`,
      details: { subagentId: 'sub-1', title: TITLE, delivery: 'prompted' },
    })
    await vi.waitFor(() => expect(prompts(subagent)).toEqual([TASK, FOLLOW_UP]))
    runTurn(subagent, 'Found one more in the tests')
    settleMainTurn(main, [])

    expect(valueOf(await next)).toMatchObject(finishOf('sub-1', 'Found one more in the tests'))
    expect(subagents).toHaveLength(1)
  })

  it("hands a subagent's Pi the start of the main turn behind each prompt, once it lists the command", async () => {
    vi.useFakeTimers({ now: MAIN_TURN_START, toFake: ['Date'] })
    const { main, subagents } = await startScenario({
      subagentSpec: {
        commands: [{ name: TURN_START_COMMAND, source: 'extension', sourceInfo: UNREAD_SOURCE_INFO }],
        promptDisposition: (text) => (text.startsWith(TURN_START_PREFIX) ? 'handled' : 'started'),
      },
    })
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    vi.setSystemTime(MAIN_TURN_START + MS_PER_SECOND)
    await start(main, 'tc-1')
    settleMainTurn(main, ['tc-1'])
    const subagent = subagents[0]
    if (subagent === undefined) throw new Error('no subagent was launched')
    await vi.waitFor(() => expect(prompts(subagent)).toEqual([`${TURN_START_PREFIX}${MAIN_TURN_START}`, TASK]))
    runTurn(subagent, FINAL_TEXT)
    await channel

    const resultTurnStart = MAIN_TURN_START + 2 * MS_PER_SECOND
    vi.setSystemTime(resultTurnStart)
    startResultTurn(main)
    announceMessage(main, 'tc-m', 'sub-1')
    vi.setSystemTime(resultTurnStart + MS_PER_SECOND)
    await message(main, 'tc-m')
    await vi.waitFor(() => expect(prompts(subagent).slice(2)).toEqual([`${TURN_START_PREFIX}${resultTurnStart}`, FOLLOW_UP]))
  })

  it("steers a message into a running subagent, and refuses with Pi's reason one Pi does not queue", async () => {
    const { main, subagents } = await startScenario({ subagentSpec: { commands: [{ name: 'deploy', source: 'extension', sourceInfo: UNREAD_SOURCE_INFO }] } })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    subagent.emit({ type: 'agent_start' } as never)

    announceMessage(main, 'tc-m', 'sub-1')
    expect(valueOf(await message(main, 'tc-m'))).toEqual({
      text: `Delivered the message to running subagent "${TITLE}" (id sub-1).`,
      details: { subagentId: 'sub-1', title: TITLE, delivery: 'steered' },
    })
    expect(subagent.steering).toEqual([FOLLOW_UP])
    expect(prompts(subagent)).toEqual([TASK])

    announceMessage(main, 'tc-m2', 'sub-1', '/deploy')
    expect(valueOf(await message(main, 'tc-m2'))).toEqual({
      error: `${SUBAGENT_TOOL_MESSAGE}: the running subagent did not take the message: Extension command "/deploy" cannot be queued.`,
    })
  })

  it('refuses an unknown id with the known ones, and cancels an unannounced call', async () => {
    const { main } = await startScenario()
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    announceMessage(main, 'tc-m', 'sub-9')

    expect(valueOf(await message(main, 'tc-m'))).toEqual({
      error: `${SUBAGENT_TOOL_MESSAGE}: no subagent "sub-9" in this session; known subagents: sub-1`,
    })
    await expect(message(main, 'tc-unknown')).resolves.toMatchObject({ cancelled: true })
  })

  it('counts a follow-up against the limit', async () => {
    const { main, subagents } = await startScenario({ subagentLimit: 1 })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    runTurn(await promptSent(subagents[0]), FINAL_TEXT)
    await finished(subagents[0] as FakePiClient)
    announce(main, 'tc-2', SUBAGENT_TOOL_START, startArgs())
    await start(main, 'tc-2')

    announceMessage(main, 'tc-m', 'sub-1')
    expect(valueOf(await message(main, 'tc-m'))).toEqual({
      error: `${SUBAGENT_TOOL_MESSAGE}: 1 subagents of this session are already running, as many as ${ENV_SUBAGENT_LIMIT} allows; message this one after one finishes`,
    })
  })

  it('wakes a subagent its idle teardown stopped, in its own session dir', async () => {
    const { main, subagents } = await startScenario({ idleTimeoutMs: IDLE_TEARDOWN_MS })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    runTurn(subagent, FINAL_TEXT)
    await finished(subagent)
    await vi.waitFor(() => expect(subagent.wasStopped()).toBe(true))

    announceMessage(main, 'tc-m', 'sub-1')
    expect(valueOf(await message(main, 'tc-m'))).toMatchObject({ details: { delivery: 'prompted' } })

    await vi.waitFor(() => expect(prompts(subagent)).toEqual([TASK, FOLLOW_UP]))
    expect(subagent.spawns.map((spawn) => spawn.args)).toEqual([
      ['-e', BACKGROUND_BASH_PATH, PI_SESSION_DIR_ARG, SUBAGENT_DIR],
      ['-e', BACKGROUND_BASH_PATH, PI_SESSION_DIR_ARG, SUBAGENT_DIR, PI_SESSION_ID_ARG, 'sub-1'],
    ])
    expect(subagents).toHaveLength(1)
  })

  it('steers a second message into a subagent still waking for the first', async () => {
    const { main, subagents } = await startScenario({ idleTimeoutMs: IDLE_TEARDOWN_MS })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    runTurn(subagent, FINAL_TEXT)
    await finished(subagent)
    await vi.waitFor(() => expect(subagent.wasStopped()).toBe(true))
    announceMessage(main, 'tc-m', 'sub-1')
    announceMessage(main, 'tc-m2', 'sub-1', ACTIVITY)

    const [first, second] = await Promise.all([message(main, 'tc-m'), message(main, 'tc-m2')])

    expect(valueOf(first)).toMatchObject({ details: { delivery: 'prompted' } })
    expect(valueOf(second)).toMatchObject({ details: { delivery: 'steered' } })
    expect(subagent.steering).toEqual([ACTIVITY])
  })
})

describe('list_subagents', () => {
  it('shows each subagent running or idle with how its last turn ended', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'])
    announce(main, 'tc-2', SUBAGENT_TOOL_START, startArgs({ title: 'Tests' }))
    await start(main, 'tc-1')
    await start(main, 'tc-2')
    const subagent = await promptSent(subagents[0])
    runTurn(subagent, FINAL_TEXT)
    await finished(subagent)

    announce(main, 'tc-l', SUBAGENT_TOOL_LIST)
    expect(valueOf(await sentinel(main, 'list', 'tc-l'))).toEqual({
      text: `- "${TITLE}" (id sub-1): idle, its last turn ended with end_turn\n- "Tests" (id sub-2): running`,
      details: {
        subagents: [
          { subagentId: 'sub-1', title: TITLE, state: 'idle', outcome: 'end_turn' },
          { subagentId: 'sub-2', title: 'Tests', state: 'running' },
        ],
      },
    })
  })
})

describe('wait_subagent', () => {
  it('returns the next finish, which the channel then never delivers', async () => {
    const { main, subagents } = await startScenario()
    let channelAnswered = false
    void dialog(main, EVENTS_TITLE).then(() => {
      channelAnswered = true
    })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    announce(main, 'tc-w', SUBAGENT_TOOL_WAIT)
    const waited = wait(main, 'tc-w')

    runTurn(subagent, FINAL_TEXT)

    expect(valueOf(await waited)).toEqual({ finish: expect.objectContaining(finishOf('sub-1', FINAL_TEXT)) })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(channelAnswered).toBe(false)
  })

  it('returns a queued finish at once, and says so when nothing runs', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    runTurn(subagent, FINAL_TEXT)
    await finished(subagent)

    announce(main, 'tc-w1', SUBAGENT_TOOL_WAIT)
    expect(valueOf(await wait(main, 'tc-w1'))).toMatchObject({ finish: finishOf('sub-1', FINAL_TEXT) })
    announce(main, 'tc-w2', SUBAGENT_TOOL_WAIT)
    expect(valueOf(await wait(main, 'tc-w2'))).toEqual({
      text: 'No subagent of this session is running, and no result is waiting.',
      details: { subagents: [] },
    })
  })

  it('returns a progress snapshot after an interval raised to the floor', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    subagent.emit({ type: 'agent_start' } as never)
    subagent.emit({ type: 'message_start', message: { role: 'assistant' } } as never)
    subagent.emit({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ACTIVITY } } as never)
    announce(main, 'tc-w', SUBAGENT_TOOL_WAIT, { interval: SHORT_INTERVAL_SECONDS })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let settled = false
    const waited = wait(main, 'tc-w')
    void waited.then(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS * MS_PER_SECOND - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(valueOf(await waited)).toEqual({
      text: `No subagent finished within ${SUBAGENT_WAIT_INTERVAL_FLOOR_SECONDS} seconds. Still running:\n- "${TITLE}" (id sub-1), 30s: ${ACTIVITY}\nCall ${SUBAGENT_TOOL_WAIT} again to keep waiting.`,
      details: { subagents: [{ subagentId: 'sub-1', title: TITLE, secondsRunning: 30, activity: ACTIVITY }] },
    })
  })

  it('refuses a second concurrent wait', async () => {
    const { main, subagents } = await startScenario()
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    await promptSent(subagents[0])
    announce(main, 'tc-w1', SUBAGENT_TOOL_WAIT)
    announce(main, 'tc-w2', SUBAGENT_TOOL_WAIT)
    void wait(main, 'tc-w1')

    expect(valueOf(await wait(main, 'tc-w2'))).toEqual({ error: `${SUBAGENT_TOOL_WAIT}: another ${SUBAGENT_TOOL_WAIT} call is already waiting` })
  })

  it('leaves a finish to the channel once the wait has ended without an answer', async () => {
    const { main, subagents } = await startScenario()
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    announce(main, 'tc-w', SUBAGENT_TOOL_WAIT)
    const waited = wait(main, 'tc-w')
    // Pi ended the call on an abort the adapter did not send, and then the turn.
    main.emit({ type: 'tool_execution_end', toolCallId: 'tc-w', toolName: SUBAGENT_TOOL_WAIT, result: {}, isError: false } as never)
    main.emit({ type: 'agent_settled', aborted: true } as never)

    runTurn(subagent, FINAL_TEXT)

    expect(valueOf(await channel)).toMatchObject(finishOf('sub-1', FINAL_TEXT))
    await expect(waited).resolves.toMatchObject({ cancelled: true })
  })

  it('is dropped by session/cancel, and the cancelled finish goes to the channel once the turn has ended, starting none', async () => {
    const { fixture, main, subagents } = await startScenario()
    const channel = dialog(main, EVENTS_TITLE)
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    announce(main, 'tc-w', SUBAGENT_TOOL_WAIT)
    const waited = wait(main, 'tc-w')

    await fixture.client.notify(acp.methods.agent.session.cancel, { sessionId: TEST_SESSION_ID })
    await expect(waited).resolves.toMatchObject({ cancelled: true })
    await vi.waitFor(() => expect(commandTypes(subagent)).toContain('abort'))
    subagent.emit({ type: 'agent_settled', aborted: true } as never)
    main.emit({ type: 'agent_settled', aborted: true } as never)

    expect(valueOf(await channel)).toMatchObject({ ...finishOf('sub-1', '', SUBAGENT_OUTCOME_USER_STOPPED), triggerTurn: false })
  })
})

describe('a client that advertises subagents', () => {
  it('is shown a subagent as a session of its own, announced before any of its frames', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    endTool(main, 'tc-1', SUBAGENT_TOOL_START, STARTED_TEXT, { subagentId: 'sub-1', title: TITLE })
    const subagent = await promptSent(subagents[0])
    subagent.emit({ type: 'agent_start' } as never)
    subagent.emit({ type: 'message_start', message: { role: 'assistant' } } as never)
    subagent.emit({ type: 'tool_execution_start', toolCallId: 'tc-read', toolName: 'read', args: { path: READ_PATH } } as never)
    subagent.emit({ type: 'tool_execution_end', toolCallId: 'tc-read', toolName: 'read', result: READ_RESULT, isError: false } as never)
    runTurn(subagent, FINAL_TEXT)
    await finished(subagent)

    expect(fixture.transcript(MESSAGE_IDS)).toEqual([
      frame(TEST_SESSION_ID, { sessionUpdate: 'session_info_update', _meta: extensionMeta({ agentTurn: RUNNING }) }),
      frame(TEST_SESSION_ID, { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: SUBAGENT_TOOL_START, name: SUBAGENT_TOOL_START, kind: 'other', status: 'in_progress', rawInput: startArgs() }),
      frame(TEST_SESSION_ID, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', title: TITLE, state: RUNNING, capabilities: { cancel: {} } }),
      frame(TEST_SESSION_ID, {
        sessionUpdate: 'session_message',
        messageId: 'messageId',
        senderSessionId: TEST_SESSION_ID,
        recipientSessionId: 'sub-1',
        recipientMessageId: 'recipientMessageId',
        content: [{ type: 'text', text: TASK }],
      }),
      frame('sub-1', {
        sessionUpdate: 'session_message',
        messageId: 'messageId',
        senderSessionId: TEST_SESSION_ID,
        recipientSessionId: 'sub-1',
        senderMessageId: 'senderMessageId',
        content: [{ type: 'text', text: TASK }],
      }),
      frame(TEST_SESSION_ID, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        rawOutput: { content: [{ type: 'text', text: STARTED_TEXT }], details: { subagentId: 'sub-1', title: TITLE } },
        content: [{ type: 'content', content: { type: 'text', text: STARTED_TEXT } }, { type: 'session', sessionId: 'sub-1' }],
      }),
      frame('sub-1', { sessionUpdate: 'tool_call', toolCallId: 'tc-read', title: `read ${READ_PATH}`, name: 'read', kind: 'read', status: 'in_progress', rawInput: { path: READ_PATH }, locations: [{ path: READ_PATH }] }),
      frame('sub-1', { sessionUpdate: 'tool_call_update', toolCallId: 'tc-read', status: 'completed', rawOutput: READ_RESULT, content: [{ type: 'content', content: { type: 'text', text: READ_RESULT.content[0]?.text } }] }),
      frame('sub-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: FINAL_TEXT } }),
      frame('sub-1', SUBAGENT_USAGE_UPDATE),
      frame(TEST_SESSION_ID, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: { state: 'idle', stopReason: 'end_turn' }, capabilities: { cancel: null } }),
      frame(TEST_SESSION_ID, { sessionUpdate: 'session_message', messageId: 'messageId', senderSessionId: 'sub-1', recipientSessionId: TEST_SESSION_ID, content: [{ type: 'text', text: FINAL_TEXT }] }),
    ])
    // The task's two views name each other.
    const [outgoing, incoming] = updatesOf(fixture).flatMap(({ update }) => (update.sessionUpdate === 'session_message' ? [update] : []))
    expect(outgoing?.recipientMessageId).toBe(incoming?.messageId)
    expect(incoming?.senderMessageId).toBe(outgoing?.messageId)
  })

  it('opens a subagent started with steps on a pending plan, its task listing them, while the plan tool is on', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true, planTool: true })
    announceStarts(main, ['tc-1'], startArgs({ steps: STEPS }))
    expect(valueOf(await start(main, 'tc-1'))).toEqual({ subagentId: 'sub-1', title: TITLE, steps: STEPS })
    const subagent = await promptSent(subagents[0])

    const task = seededTask(TASK, STEPS)
    expect(task).toContain(`1. ${STEPS[0]}\n2. ${STEPS[1]}`)
    expect(prompts(subagent)).toEqual([task])
    expect(subagent.spawns[0]?.args).toContain(PLAN_EXTENSION_PATH)
    await vi.waitFor(() =>
      expect(updatesOf(fixture).flatMap(({ sessionId, update }) => (sessionId === 'sub-1' ? [update] : []))).toEqual([
        expect.objectContaining({ sessionUpdate: 'session_message', content: [{ type: 'text', text: task }] }),
        { sessionUpdate: 'plan', entries: STEPS.map((content) => ({ content, status: 'pending', priority: PLAN_ENTRY_PRIORITY })) },
      ]),
    )
  })

  it('starts a subagent on its plain task and records no steps while the plan tool is off', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    announceStarts(main, ['tc-1'], startArgs({ steps: STEPS }))
    expect(valueOf(await start(main, 'tc-1'))).toEqual({ subagentId: 'sub-1', title: TITLE })
    expect(prompts(await promptSent(subagents[0]))).toEqual([TASK])
    expect(updatesOf(fixture).some(({ update }) => update.sessionUpdate === 'plan')).toBe(false)
  })

  it('asks permission on the subagent id, reporting it requires_action until the answer', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    fixture.setPermissionResponse({ outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    subagent.emit({ type: 'agent_start' } as never)
    subagent.emit({ type: 'tool_execution_start', toolCallId: BASH_CALL_ID, toolName: 'bash', args: { command: 'ls' } } as never)
    await fixture.flushAnnouncements()
    fixture.clearTranscript()

    await subagent.requestUi({ type: 'extension_ui_request', id: 'gate-1', method: 'select', title: encodeSentinelTitle({ toolCallId: BASH_CALL_ID, toolName: 'bash' }), options: [] })

    await vi.waitFor(() => expect(fixture.transcript()).toHaveLength(3))
    expect(fixture.transcript().map((entry) => [entry.method, entry.params])).toEqual([
      [acp.methods.client.session.update, { sessionId: TEST_SESSION_ID, update: { sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: { state: 'requires_action' } } }],
      [acp.methods.client.session.requestPermission, expect.objectContaining({ sessionId: 'sub-1', toolCall: expect.objectContaining({ toolCallId: BASH_CALL_ID }) })],
      [acp.methods.client.session.update, { sessionId: TEST_SESSION_ID, update: { sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: RUNNING } }],
    ])
  })

  it('reports a subagent whose Pi exits mid-turn idle with the error', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])

    subagent.exit(new Error('Pi exited with code 1'))

    await vi.waitFor(() => expect(stateUpdates(fixture)).toHaveLength(2))
    expect(stateUpdates(fixture)[1]).toEqual({
      sessionUpdate: 'subagent_update',
      sessionId: 'sub-1',
      state: { state: 'idle', stopReason: 'error', error: { code: JSONRPC_INTERNAL_ERROR, message: 'Pi exited with code 1' } },
      capabilities: { cancel: null },
    })
  })

  it('takes session/cancel on a running subagent for it alone, and ignores one on an idle subagent', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    announceStarts(main, ['tc-1'])
    announce(main, 'tc-2', SUBAGENT_TOOL_START, startArgs({ title: 'Tests' }))
    await start(main, 'tc-1')
    await start(main, 'tc-2')
    const [first, second] = [await promptSent(subagents[0]), await promptSent(subagents[1])]
    first.emit({ type: 'agent_start' } as never)

    await fixture.client.notify(acp.methods.agent.session.cancel, { sessionId: 'sub-1' })
    await vi.waitFor(() => expect(commandTypes(first)).toContain('abort'))
    first.emit({ type: 'agent_settled', aborted: true } as never)
    await finished(first)

    expect(stateUpdates(fixture).at(-1)).toEqual({
      sessionUpdate: 'subagent_update',
      sessionId: 'sub-1',
      state: { state: 'idle', stopReason: 'cancelled' },
      capabilities: { cancel: null },
    })
    await fixture.client.notify(acp.methods.agent.session.cancel, { sessionId: 'sub-1' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(commandCount(first, 'abort')).toBe(1)
    expect(commandTypes(second)).not.toContain('abort')
    expect(commandTypes(main)).not.toContain('abort')
  })

  it('tells the main agent the user stopped a subagent: in its wait mid-turn, quietly on the channel when idle, and in its list', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    announceStarts(main, ['tc-1'])
    announce(main, 'tc-2', SUBAGENT_TOOL_START, startArgs({ title: 'Tests' }))
    await start(main, 'tc-1')
    await start(main, 'tc-2')
    const [first, second] = [await promptSent(subagents[0]), await promptSent(subagents[1])]
    const stop = async (subagent: FakePiClient, sessionId: string): Promise<void> => {
      subagent.emit({ type: 'agent_start' } as never)
      await fixture.client.notify(acp.methods.agent.session.cancel, { sessionId })
      await vi.waitFor(() => expect(commandTypes(subagent)).toContain('abort'))
      subagent.emit({ type: 'agent_settled', aborted: true } as never)
    }

    announce(main, 'tc-w', SUBAGENT_TOOL_WAIT)
    const waited = wait(main, 'tc-w')
    await stop(first, 'sub-1')
    expect(valueOf(await waited)).toEqual({ finish: expect.objectContaining(finishOf('sub-1', '', SUBAGENT_OUTCOME_USER_STOPPED)) })
    announce(main, 'tc-l', SUBAGENT_TOOL_LIST)
    expect(valueOf(await sentinel(main, 'list', 'tc-l'))).toMatchObject({
      text: `- "${TITLE}" (id sub-1): idle, the user stopped its last turn\n- "Tests" (id sub-2): running`,
    })

    settleMainTurn(main, ['tc-1', 'tc-2'])
    const channel = dialog(main, EVENTS_TITLE)
    await stop(second, 'sub-2')
    expect(valueOf(await channel)).toMatchObject({ subagentId: 'sub-2', outcome: SUBAGENT_OUTCOME_USER_STOPPED, triggerTurn: false })
  })

  it('reports message_subagent running an idle subagent again, with the message and its reference', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    runTurn(subagent, FINAL_TEXT)
    await finished(subagent)
    announceMessage(main, 'tc-m', 'sub-1')
    await fixture.flushAnnouncements()
    fixture.clearTranscript()

    const answer = valueOf(await message(main, 'tc-m')) as { text: string; details: unknown }
    endTool(main, 'tc-m', SUBAGENT_TOOL_MESSAGE, answer.text, answer.details)

    await vi.waitFor(() => expect(fixture.transcript()).toHaveLength(4))
    expect(fixture.transcript(MESSAGE_IDS)).toEqual([
      frame(TEST_SESSION_ID, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: RUNNING, capabilities: { cancel: {} } }),
      frame(TEST_SESSION_ID, { sessionUpdate: 'session_message', messageId: 'messageId', senderSessionId: TEST_SESSION_ID, recipientSessionId: 'sub-1', recipientMessageId: 'recipientMessageId', content: [{ type: 'text', text: FOLLOW_UP }] }),
      frame('sub-1', { sessionUpdate: 'session_message', messageId: 'messageId', senderSessionId: TEST_SESSION_ID, recipientSessionId: 'sub-1', senderMessageId: 'senderMessageId', content: [{ type: 'text', text: FOLLOW_UP }] }),
      frame(TEST_SESSION_ID, expect.objectContaining({ toolCallId: 'tc-m', content: [{ type: 'content', content: { type: 'text', text: answer.text } }, { type: 'session', sessionId: 'sub-1' }] })),
    ])
  })

  it('refuses every other session method naming a subagent with -32602', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    await promptSent(subagents[0])
    const sessionId = 'sub-1'
    const requests: Array<[string, () => Promise<unknown>]> = [
      ['session/prompt', () => fixture.client.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: FOLLOW_UP }] })],
      ['session/load', () => fixture.client.request(acp.methods.agent.session.load, { sessionId, cwd: CWD, mcpServers: [] })],
      ['session/resume', () => fixture.client.request(acp.methods.agent.session.resume, { sessionId, cwd: CWD, mcpServers: [] })],
      ['session/close', () => fixture.client.request(acp.methods.agent.session.close, { sessionId })],
      ['session/delete', () => fixture.client.request(acp.methods.agent.session.delete, { sessionId })],
      ['session/set_config_option', () => fixture.client.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: CONFIG_ID_THOUGHT_LEVEL, value: TEST_THINKING_LEVEL })],
      ['session/fork', () => fixture.client.request(acp.methods.agent.session.fork, { sessionId, cwd: CWD, mcpServers: [] })],
    ]

    for (const [method, request] of requests) {
      await expect(request(), method).rejects.toMatchObject({
        code: JSONRPC_INVALID_PARAMS,
        message: `session "${sessionId}" is a subagent session run by its parent session; a client may only cancel it`,
      })
    }
    expect(prompts(subagents[0] as FakePiClient)).toEqual([TASK])
  })

  it('refuses a request naming a subagent whose Pi exited with -32602 too', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    ;(await promptSent(subagents[0])).exit(new Error('Pi exited with code 1'))
    await vi.waitFor(() => expect(stateUpdates(fixture)).toHaveLength(2))

    await expect(fixture.client.request(acp.methods.agent.session.prompt, { sessionId: 'sub-1', prompt: [{ type: 'text', text: FOLLOW_UP }] })).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
    })
  })
})

describe('a client that does not advertise subagents', () => {
  const DELEGATE = 'Delegate the call site search'
  /** The prompted turn calls start_subagent and stays open until the test settles it. */
  const delegatingPrompt: FakePiSpec['onPrompt'] = (emit) => {
    emit({ type: 'agent_start' } as never)
    emit({ type: 'message_end', message: { role: 'user', content: DELEGATE } } as never)
    emit({ type: 'tool_execution_start', toolCallId: 'tc-1', toolName: SUBAGENT_TOOL_START, args: startArgs() } as never)
  }
  // Read 1 ends the prompted turn; read 3 ends the result turn, which spent one turn's tokens more.
  const twoTurnStats: FakePiSpec['stats'] = (read) =>
    read < 3
      ? {}
      : {
          tokens: Object.fromEntries(
            Object.entries(DEFAULT_STATS.tokens).map(([key, value]) => [key, value + 2 * DEFAULT_TURN_TOKENS[key as keyof typeof DEFAULT_TURN_TOKENS]]),
          ) as typeof DEFAULT_STATS.tokens,
        }

  /** A prompt whose turn starts one subagent and settles with it still running. */
  async function delegate(scenario: Scenario, signal?: AbortSignal): Promise<{ response: Promise<unknown>; subagent: FakePiClient }> {
    const { fixture, main, subagents } = scenario
    const params = { sessionId: TEST_SESSION_ID, prompt: [{ type: 'text' as const, text: DELEGATE }] }
    const response =
      signal === undefined
        ? fixture.client.request(acp.methods.agent.session.prompt, params)
        : fixture.server.prompt({ params, signal, sink: v1ClientSink(fixture.agent) })
    await vi.waitFor(() => expect(commandTypes(main)).toContain('prompt'))
    await start(main, 'tc-1')
    endTool(main, 'tc-1', SUBAGENT_TOOL_START, STARTED_TEXT, { subagentId: 'sub-1', title: TITLE })
    settleMainTurn(main, [])
    return { response, subagent: await promptSent(subagents[0]) }
  }

  /** The subagent's finish reaches the extension, which reopens its channel before Pi starts the result turn. */
  async function deliverFinish(main: FakePiClient, channel: Promise<RpcExtensionUIResponse>): Promise<void> {
    await channel
    void dialog(main, EVENTS_TITLE)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  it('gets none of the subagent frames, and its prompt stays open until the result turn has streamed', async () => {
    const scenario = await startScenario({ mainSpec: { onPrompt: delegatingPrompt, stats: twoTurnStats } })
    const { fixture, main } = scenario
    const channel = dialog(main, EVENTS_TITLE)
    const { response, subagent } = await delegate(scenario)
    let answered = false
    void response.then(() => {
      answered = true
    })

    runTurn(subagent, FINAL_TEXT)
    await deliverFinish(main, channel)
    expect(answered).toBe(false)
    runResultTurn(main, 'The subagent found two call sites')

    await expect(response).resolves.toEqual({
      stopReason: 'end_turn',
      usage: Object.fromEntries(Object.entries(DEFAULT_TURN_USAGE).map(([key, value]) => [key, 2 * (value as number)])),
    })
    expect(updatesOf(fixture).map(({ sessionId, update }) => [sessionId, update.sessionUpdate])).toEqual([
      [TEST_SESSION_ID, 'tool_call'],
      [TEST_SESSION_ID, 'tool_call_update'],
      [TEST_SESSION_ID, 'usage_update'],
      // The result turn's agent turn bracket.
      [TEST_SESSION_ID, 'session_info_update'],
      [TEST_SESSION_ID, 'agent_message_chunk'],
      [TEST_SESSION_ID, 'usage_update'],
      [TEST_SESSION_ID, 'session_info_update'],
    ])
    expect(JSON.stringify(fixture.transcript())).not.toContain('"type":"session"')
  })

  it('fails a held prompt with the error of a result turn that fails', async () => {
    const scenario = await startScenario({ mainSpec: { onPrompt: delegatingPrompt } })
    const { main } = scenario
    const channel = dialog(main, EVENTS_TITLE)
    const { response, subagent } = await delegate(scenario)

    runTurn(subagent, FINAL_TEXT)
    await deliverFinish(main, channel)
    runResultTurn(main, '', 'error', 'provider overloaded')

    await expect(response).rejects.toMatchObject({ code: JSONRPC_INTERNAL_ERROR, message: 'provider overloaded' })
  })

  it('answers a held prompt once Pi has reported no result message within the bound, even with the channel never reopened', async () => {
    const scenario = await startScenario({ mainSpec: { onPrompt: delegatingPrompt } })
    const { main } = scenario
    const channel = dialog(main, EVENTS_TITLE)
    const { response, subagent } = await delegate(scenario)
    let answered = false
    void response.then(() => {
      answered = true
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    runTurn(subagent, FINAL_TEXT)
    await channel
    await vi.advanceTimersByTimeAsync(SUBAGENT_RESULT_REPORT_TIMEOUT_MS - 1)
    expect(answered).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()

    await expect(response).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('answers a prompt held past a session/cancel cancelled once the result is appended quietly, with no result turn', async () => {
    const scenario = await startScenario({ mainSpec: { onPrompt: delegatingPrompt } })
    const { fixture, main } = scenario
    const channel = dialog(main, EVENTS_TITLE)
    const { response, subagent } = await delegate(scenario)

    await fixture.client.notify(acp.methods.agent.session.cancel, { sessionId: TEST_SESSION_ID })
    await vi.waitFor(() => expect(commandTypes(subagent)).toContain('abort'))
    subagent.emit({ type: 'agent_settled', aborted: true } as never)
    expect(valueOf(await channel)).toMatchObject({ ...finishOf('sub-1', '', SUBAGENT_OUTCOME_USER_STOPPED), triggerTurn: false })
    appendResult(main)
    void dialog(main, EVENTS_TITLE)

    await expect(response).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('answers a prompt cancelled mid-turn with a subagent running cancelled, delivering the finish quietly once the turn has ended', async () => {
    const { fixture, main, subagents } = await startScenario({ mainSpec: { onPrompt: delegatingPrompt } })
    let answered = false
    const channel = dialog(main, EVENTS_TITLE)
    void channel.then(() => {
      answered = true
    })
    const response = fixture.client.request(acp.methods.agent.session.prompt, { sessionId: TEST_SESSION_ID, prompt: [{ type: 'text', text: DELEGATE }] })
    await vi.waitFor(() => expect(commandTypes(main)).toContain('prompt'))
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])

    await fixture.client.notify(acp.methods.agent.session.cancel, { sessionId: TEST_SESSION_ID })
    await vi.waitFor(() => expect(commandTypes(subagent)).toContain('abort'))
    expect(commandTypes(main)).toContain('abort')
    subagent.emit({ type: 'agent_settled', aborted: true } as never)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The finish waits out the aborting turn rather than joining Pi's follow-up queue.
    expect(answered).toBe(false)
    main.emit({ type: 'tool_execution_end', toolCallId: 'tc-1', toolName: SUBAGENT_TOOL_START, result: {}, isError: true } as never)
    main.emit({ type: 'agent_settled', aborted: true } as never)

    expect(valueOf(await channel)).toMatchObject({ ...finishOf('sub-1', '', SUBAGENT_OUTCOME_USER_STOPPED), triggerTurn: false })
    appendResult(main)
    void dialog(main, EVENTS_TITLE)
    await expect(response).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it("leaves out of a prompt's answer a turn Pi ran while the prompt waited to be sent", async () => {
    let releaseUsageRead = (): void => {}
    const usageRead = new Promise<void>((resolve) => {
      releaseUsageRead = resolve
    })
    const promptedTurn: FakePiSpec['onPrompt'] = (emit) => {
      emit({ type: 'agent_start' } as never)
      emit({ type: 'message_end', message: { role: 'user', content: DELEGATE } } as never)
      emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
      emit({ type: 'agent_settled', aborted: false } as never)
    }
    // Read 1 ends the first turn Pi starts.
    const { fixture, main } = await startScenario({ mainSpec: { onPrompt: promptedTurn, onSessionStats: (read) => (read === 1 ? usageRead : Promise.resolve()) } })
    main.emit({ type: 'agent_start' } as never)
    const response = fixture.client.request(acp.methods.agent.session.prompt, { sessionId: TEST_SESSION_ID, prompt: [{ type: 'text', text: DELEGATE }] })
    await fixture.flushAnnouncements()
    main.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
    main.emit({ type: 'agent_settled', aborted: false } as never)
    await vi.waitFor(() => expect(commandCount(main, 'get_session_stats')).toBe(2))

    // A second turn starts in the first one's usage read, and fails.
    main.emit({ type: 'agent_start' } as never)
    main.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider overloaded' } } as never)
    main.emit({ type: 'agent_settled', aborted: false } as never)
    releaseUsageRead()

    await expect(response).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(prompts(main)).toEqual([DELEGATE])
  })

  it('answers a prompt cancelled through its own abort at once, leaving the subagent running', async () => {
    const scenario = await startScenario({ mainSpec: { onPrompt: delegatingPrompt } })
    const controller = new AbortController()
    const { response, subagent } = await delegate(scenario, controller.signal)

    controller.abort()

    await expect(response).resolves.toEqual({ stopReason: 'cancelled' })
    expect(commandTypes(subagent)).not.toContain('abort')
  })
})

describe('stored subagents', () => {
  const STORED_ID = 'sub-stored'
  const GHOST_ID = 'sub-ghost'
  const FILE_TIMESTAMP = '2026-12-01T00-00-00-000Z'
  const ENTRY_TIME = '2026-12-01T00:00:00.000Z'
  const DELEGATE = 'Delegate the call site search'
  const RESULT_TEXT = 'The subagent found two call sites'
  /** A subagent's file as Pi writes it: its task, its reply and its name. */
  const SUBAGENT_ENTRIES = [
    { type: 'message', id: 'e1', parentId: null, timestamp: ENTRY_TIME, message: { role: 'user', content: TASK, timestamp: 1 } },
    { type: 'message', id: 'e2', parentId: 'e1', timestamp: ENTRY_TIME, message: { role: 'assistant', content: [{ type: 'text', text: FINAL_TEXT }], stopReason: 'stop', timestamp: 2 } },
    { type: 'session_info', id: 'e3', parentId: 'e2', timestamp: ENTRY_TIME, name: TITLE },
  ]

  function tempAgentDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'pi-acp-subagents-'))
    tempDirs.push(dir)
    return dir
  }

  function writeSessionFile(dir: string, id: string, entries: readonly unknown[] = []): string {
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${FILE_TIMESTAMP}_${id}.jsonl`)
    const header = { type: 'session', version: 3, id, timestamp: ENTRY_TIME, cwd: CWD }
    writeFileSync(path, [header, ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
    return path
  }

  function subagentDirOf(agentDir: string): string {
    return join(agentDir, ...SUBAGENT_SESSION_DIR_SEGMENTS, TEST_SESSION_ID)
  }

  /** `get_messages` of a main session that started `subagentId`, listed it and a ghost id, and took its result. */
  function mainHistory(subagentId: string): unknown[] {
    const startResult = (toolCallId: string, id: string) => ({
      role: 'toolResult',
      toolCallId,
      toolName: SUBAGENT_TOOL_START,
      content: [{ type: 'text', text: STARTED_TEXT }],
      details: { subagentId: id, title: TITLE },
      isError: false,
    })
    const listed = [subagentId, GHOST_ID].map((id) => ({ subagentId: id, title: TITLE, state: 'idle', outcome: 'end_turn' }))
    return [
      { role: 'user', content: DELEGATE },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-1', name: SUBAGENT_TOOL_START, arguments: { task: TASK, title: TITLE } },
          { type: 'toolCall', id: 'tc-2', name: SUBAGENT_TOOL_START, arguments: { task: TASK, title: TITLE } },
        ],
      },
      startResult('tc-1', subagentId),
      startResult('tc-2', GHOST_ID),
      { role: 'custom', customType: SUBAGENT_RESULT_MESSAGE_TYPE, content: 'ended', display: true, details: finishOf(subagentId, FINAL_TEXT) },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-l', name: SUBAGENT_TOOL_LIST, arguments: {} }] },
      { role: 'toolResult', toolCallId: 'tc-l', toolName: SUBAGENT_TOOL_LIST, content: [{ type: 'text', text: 'listed' }], details: { subagents: listed }, isError: false },
      { role: 'assistant', content: [{ type: 'text', text: RESULT_TEXT }] },
    ]
  }

  /** A main session whose subagent `sub-1` ran to its end and is still live, its file written. */
  async function finishedSubagent(exposed: boolean): Promise<Scenario> {
    const agentDir = tempAgentDir()
    const sessionFile = writeSessionFile(subagentDirOf(agentDir), 'sub-1', SUBAGENT_ENTRIES)
    const started = await startScenario({ exposed, agentDir, mainSpec: { messages: mainHistory('sub-1') }, subagentSpec: { state: { sessionId: 'sub-1', thinkingLevel: TEST_THINKING_LEVEL, sessionFile } } })
    announceStarts(started.main, ['tc-1'])
    await start(started.main, 'tc-1')
    runTurn(await promptSent(started.subagents[0]), FINAL_TEXT)
    await finished(started.subagents[0] as FakePiClient)
    await started.fixture.flushAnnouncements()
    started.fixture.clearTranscript()
    return started
  }

  function load(fixture: AcpTestFixture): Promise<unknown> {
    return fixture.client.request(acp.methods.agent.session.load, { sessionId: TEST_SESSION_ID, cwd: CWD, mcpServers: [] })
  }

  it("are replayed on session/load: announced before their start ends, with their history on their own id, then their current state", async () => {
    const { fixture } = await finishedSubagent(true)

    await load(fixture)
    const replayed = fixture.transcript(MESSAGE_IDS)
    await fixture.flushAnnouncements()

    const startEnd = (toolCallId: string, references: unknown[]) =>
      frame(TEST_SESSION_ID, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        rawOutput: { content: [{ type: 'text', text: STARTED_TEXT }], details: { subagentId: toolCallId === 'tc-1' ? 'sub-1' : GHOST_ID, title: TITLE } },
        content: [{ type: 'content', content: { type: 'text', text: STARTED_TEXT } }, ...references],
      })
    expect(replayed).toEqual([
      frame(TEST_SESSION_ID, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: DELEGATE } }),
      frame(TEST_SESSION_ID, expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'tc-1' })),
      frame(TEST_SESSION_ID, expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'tc-2' })),
      frame(TEST_SESSION_ID, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', title: TITLE }),
      frame(TEST_SESSION_ID, { sessionUpdate: 'session_message', messageId: 'messageId', senderSessionId: TEST_SESSION_ID, recipientSessionId: 'sub-1', recipientMessageId: 'recipientMessageId', content: [{ type: 'text', text: TASK }] }),
      frame('sub-1', { sessionUpdate: 'session_message', messageId: 'messageId', senderSessionId: TEST_SESSION_ID, recipientSessionId: 'sub-1', senderMessageId: 'senderMessageId', content: [{ type: 'text', text: TASK }] }),
      frame('sub-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: FINAL_TEXT } }),
      startEnd('tc-1', [{ type: 'session', sessionId: 'sub-1' }]),
      // The ghost id names no session in this main session's directory.
      startEnd('tc-2', []),
      frame(TEST_SESSION_ID, { sessionUpdate: 'session_message', messageId: 'messageId', senderSessionId: 'sub-1', recipientSessionId: TEST_SESSION_ID, content: [{ type: 'text', text: FINAL_TEXT }] }),
      frame(TEST_SESSION_ID, expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'tc-l' })),
      frame(TEST_SESSION_ID, expect.objectContaining({ toolCallId: 'tc-l', content: [{ type: 'content', content: { type: 'text', text: 'listed' } }, { type: 'session', sessionId: 'sub-1' }] })),
      frame(TEST_SESSION_ID, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: RESULT_TEXT } }),
    ])
    // The start task's two views name each other.
    const [outgoing, incoming] = updatesOf(fixture).flatMap(({ update }) => (update.sessionUpdate === 'session_message' ? [update] : []))
    expect(outgoing?.recipientMessageId).toBe(incoming?.messageId)
    expect(incoming?.senderMessageId).toBe(outgoing?.messageId)
    expect(fixture.transcript().slice(replayed.length)).toEqual([
      frame(TEST_SESSION_ID, expect.objectContaining({ sessionUpdate: 'available_commands_update' })),
      frame(TEST_SESSION_ID, { sessionUpdate: 'subagent_update', sessionId: 'sub-1', title: TITLE, state: { state: 'idle', stopReason: 'end_turn' }, capabilities: { cancel: null } }),
    ])
  })

  it("are replayed with a background terminal still running on the subagent's own terms, its exit following live", async () => {
    const agentDir = tempAgentDir()
    const logPath = join(agentDir, 'sh-1.log')
    writeFileSync(logPath, 'listening\n')
    const call = { toolCallId: 'tc-serve', toolName: 'bash', args: { command: 'serve' } }
    const details = { logPath, processId: 'sh-1' }
    const result = { content: [{ type: 'text', text: 'Running in the background as sh-1' }], details: { ...details, background: true } }
    const sessionFile = writeSessionFile(subagentDirOf(agentDir), 'sub-1', [
      SUBAGENT_ENTRIES[0],
      { type: 'message', id: 'e2', parentId: 'e1', timestamp: ENTRY_TIME, message: { role: 'assistant', content: [{ type: 'toolCall', id: call.toolCallId, name: call.toolName, arguments: call.args }], stopReason: 'toolUse', timestamp: 2 } },
      { type: 'message', id: 'e3', parentId: 'e2', timestamp: ENTRY_TIME, message: { role: 'toolResult', toolCallId: call.toolCallId, toolName: call.toolName, ...result, isError: false, timestamp: 3 } },
    ])
    const { fixture, main, subagents } = await startScenario({ exposed: true, agentDir, mainSpec: { messages: mainHistory('sub-1') }, subagentSpec: { state: { sessionId: 'sub-1', thinkingLevel: TEST_THINKING_LEVEL, sessionFile } } })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const subagent = await promptSent(subagents[0])
    subagent.emit({ type: 'agent_start' } as never)
    subagent.emit({ type: 'tool_execution_start', ...call } as never)
    subagent.emit({ type: 'tool_execution_update', ...call, partialResult: { content: [], details } } as never)
    subagent.emit({ type: 'tool_execution_end', ...call, result, isError: false } as never)
    runTurn(subagent, FINAL_TEXT)
    await finished(subagent)
    await fixture.flushAnnouncements()
    fixture.clearTranscript()

    await load(fixture)
    const terminalFrames = () => updatesOf(fixture).filter(({ update }) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === call.toolCallId)
    expect(terminalFrames()).toEqual([
      { sessionId: 'sub-1', update: { sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, _meta: { terminal_output: { terminal_id: call.toolCallId, data: 'listening\n' } } } },
      { sessionId: 'sub-1', update: expect.objectContaining({ status: 'completed', _meta: extensionMeta({ backgrounded: true }) }) },
    ])

    const exit = { processId: 'sh-1', toolCallId: call.toolCallId, exitCode: 0, killed: false, durationMs: 1_000, logLines: 1, logCapped: false }
    subagent.emit({ type: 'entry_appended', entry: { type: 'custom', customType: BASH_EXIT_CUSTOM_TYPE, data: exit, id: 'e4', parentId: 'e3', timestamp: ENTRY_TIME } } as never)
    await fixture.flushAnnouncements()
    expect(terminalFrames().slice(2)).toEqual([
      { sessionId: 'sub-1', update: { sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, _meta: { terminal_exit: { terminal_id: call.toolCallId, exit_code: 0, signal: null } } } },
    ])
  })

  it('leave the load replay of a client without the subagents capability as it was', async () => {
    const { fixture } = await finishedSubagent(false)

    await load(fixture)
    await fixture.flushAnnouncements()

    expect(updatesOf(fixture).map(({ sessionId, update }) => [sessionId, update.sessionUpdate])).toEqual([
      [TEST_SESSION_ID, 'user_message_chunk'],
      [TEST_SESSION_ID, 'tool_call'],
      [TEST_SESSION_ID, 'tool_call'],
      [TEST_SESSION_ID, 'tool_call_update'],
      [TEST_SESSION_ID, 'tool_call_update'],
      [TEST_SESSION_ID, 'tool_call'],
      [TEST_SESSION_ID, 'tool_call_update'],
      [TEST_SESSION_ID, 'agent_message_chunk'],
      [TEST_SESSION_ID, 'available_commands_update'],
    ])
    expect(JSON.stringify(fixture.transcript())).not.toContain('"type":"session"')
  })

  it('are replayed from their file alone, listed, and relaunched by message_subagent after their main session was closed and resumed', async () => {
    const agentDir = tempAgentDir()
    const storedFile = writeSessionFile(subagentDirOf(agentDir), STORED_ID, SUBAGENT_ENTRIES)
    const { fixture, main, subagents } = await startScenario({
      exposed: true,
      agentDir,
      mainSpec: { messages: mainHistory(STORED_ID) },
      subagentSpec: { sessionIdFromSessionFile: true },
    })
    writeSessionFile(sessionDirForCwd(fixture.sessionRoot, CWD), TEST_SESSION_ID)
    await fixture.client.request(acp.methods.agent.session.close, { sessionId: TEST_SESSION_ID })
    await fixture.client.request(acp.methods.agent.session.resume, { sessionId: TEST_SESSION_ID, cwd: CWD, mcpServers: [] })
    await fixture.flushAnnouncements()
    fixture.clearTranscript()

    await load(fixture)
    await fixture.flushAnnouncements()
    // Announced as history only: a stored subagent has no current state to report.
    expect(stateUpdates(fixture)).toEqual([{ sessionUpdate: 'subagent_update', sessionId: STORED_ID, title: TITLE }])
    expect(updatesOf(fixture).filter(({ sessionId }) => sessionId === STORED_ID).map(({ update }) => update.sessionUpdate)).toEqual([
      'session_message',
      'agent_message_chunk',
    ])
    expect(subagents).toHaveLength(0)
    fixture.clearTranscript()
    announceStarts(main, [])
    announce(main, 'tc-l', SUBAGENT_TOOL_LIST)

    expect(valueOf(await sentinel(main, 'list', 'tc-l'))).toEqual({
      text: `- "${TITLE}" (id ${STORED_ID}): idle, how its last turn ended is unknown`,
      details: { subagents: [{ subagentId: STORED_ID, title: TITLE, state: 'idle', outcome: null }] },
    })

    announceMessage(main, 'tc-m', STORED_ID)
    expect(valueOf(await message(main, 'tc-m'))).toMatchObject({ details: { subagentId: STORED_ID, delivery: 'prompted' } })
    const relaunched = await promptSent(subagents[0])
    expect(relaunched.spawns.map((spawn) => spawn.args)).toEqual([['-e', BACKGROUND_BASH_PATH, PI_SESSION_DIR_ARG, subagentDirOf(agentDir), PI_SESSION_ARG, storedFile]])
    expect(prompts(relaunched)).toEqual([FOLLOW_UP])
    expect(commandTypes(relaunched).filter((type) => type === 'set_model' || type === 'set_thinking_level')).toEqual([])
    // Past the message call's own announce, which carries the id in its input.
    const frames = () => updatesOf(fixture).filter(({ sessionId, update }) => sessionId === STORED_ID || (update.sessionUpdate !== 'tool_call' && JSON.stringify(update).includes(STORED_ID)))
    // The load announced it, so its relaunch only patches its state. The report
    // precedes the prompt but crosses the transport after it.
    await vi.waitFor(() => expect(frames()[0]).toEqual({ sessionId: TEST_SESSION_ID, update: { sessionUpdate: 'subagent_update', sessionId: STORED_ID, state: RUNNING, capabilities: { cancel: {} } } }))
  })

  it('reference only the subagents the client was announced when list_subagents completes after a resume', async () => {
    const agentDir = tempAgentDir()
    writeSessionFile(subagentDirOf(agentDir), STORED_ID, SUBAGENT_ENTRIES)
    const { fixture, main, subagents } = await startScenario({ exposed: true, agentDir })
    writeSessionFile(sessionDirForCwd(fixture.sessionRoot, CWD), TEST_SESSION_ID)
    await fixture.client.request(acp.methods.agent.session.close, { sessionId: TEST_SESSION_ID })
    await fixture.client.request(acp.methods.agent.session.resume, { sessionId: TEST_SESSION_ID, cwd: CWD, mcpServers: [] })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    await promptSent(subagents[0])
    announce(main, 'tc-l', SUBAGENT_TOOL_LIST)
    await fixture.flushAnnouncements()
    fixture.clearTranscript()

    const listed = valueOf(await sentinel(main, 'list', 'tc-l')) as { text: string; details: { subagents: { subagentId: string }[] } }
    endTool(main, 'tc-l', SUBAGENT_TOOL_LIST, listed.text, listed.details)

    expect(listed.details.subagents.map((listing) => listing.subagentId)).toEqual(['sub-1', STORED_ID])
    await vi.waitFor(() => expect(fixture.transcript()).toHaveLength(1))
    expect(fixture.transcript()[0]).toEqual(
      frame(TEST_SESSION_ID, expect.objectContaining({ toolCallId: 'tc-l', content: [{ type: 'content', content: { type: 'text', text: listed.text } }, { type: 'session', sessionId: 'sub-1' }] })),
    )
  })

  it('take a subagent whose Pi exited as stored: listed with its outcome and relaunched from its file by the next message, under the same id', async () => {
    const agentDir = tempAgentDir()
    const sessionFile = writeSessionFile(subagentDirOf(agentDir), 'sub-1', SUBAGENT_ENTRIES)
    const { fixture, main, subagents } = await startScenario({
      exposed: true,
      agentDir,
      subagentSpec: { state: { sessionId: 'sub-1', thinkingLevel: TEST_THINKING_LEVEL, sessionFile }, sessionIdFromSessionFile: true },
    })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    const exited = await promptSent(subagents[0])
    exited.exit(new Error('Pi exited with code 1'))
    await vi.waitFor(() => expect(stateUpdates(fixture)).toHaveLength(2))
    announce(main, 'tc-l', SUBAGENT_TOOL_LIST)

    expect(valueOf(await sentinel(main, 'list', 'tc-l'))).toMatchObject({ details: { subagents: [{ subagentId: 'sub-1', title: TITLE, state: 'idle', outcome: 'error' }] } })
    await fixture.flushAnnouncements()
    fixture.clearTranscript()
    announceMessage(main, 'tc-m', 'sub-1')
    expect(valueOf(await message(main, 'tc-m'))).toMatchObject({ details: { subagentId: 'sub-1', delivery: 'prompted' } })

    const relaunched = await promptSent(subagents[1])
    expect(relaunched.spawns.map((spawn) => spawn.args)).toEqual([['-e', BACKGROUND_BASH_PATH, PI_SESSION_DIR_ARG, subagentDirOf(agentDir), PI_SESSION_ARG, sessionFile]])
    expect(prompts(relaunched)).toEqual([FOLLOW_UP])
    await vi.waitFor(() => expect(stateUpdates(fixture)).toEqual([{ sessionUpdate: 'subagent_update', sessionId: 'sub-1', state: RUNNING, capabilities: { cancel: {} } }]))
  })

  it('re-announces live subagents with their current state on session/resume of a live session', async () => {
    const { fixture, main, subagents } = await startScenario({ exposed: true })
    announceStarts(main, ['tc-1'])
    await start(main, 'tc-1')
    await promptSent(subagents[0])
    await fixture.flushAnnouncements()
    fixture.clearTranscript()

    await fixture.client.request(acp.methods.agent.session.resume, { sessionId: TEST_SESSION_ID, cwd: CWD, mcpServers: [] })
    await fixture.flushAnnouncements()

    expect(stateUpdates(fixture)).toEqual([{ sessionUpdate: 'subagent_update', sessionId: 'sub-1', title: TITLE, state: RUNNING, capabilities: { cancel: {} } }])
  })

  it('are removed with their main session by session/delete', async () => {
    const agentDir = tempAgentDir()
    writeSessionFile(subagentDirOf(agentDir), STORED_ID, SUBAGENT_ENTRIES)
    const { fixture } = await startScenario({ agentDir })
    writeSessionFile(sessionDirForCwd(fixture.sessionRoot, CWD), TEST_SESSION_ID)

    await fixture.client.request(acp.methods.agent.session.delete, { sessionId: TEST_SESSION_ID })

    expect(existsSync(subagentDirOf(agentDir))).toBe(false)
    expect(existsSync(join(agentDir, ...SUBAGENT_SESSION_DIR_SEGMENTS))).toBe(true)
  })
})

describe('PI_ACP_SUBAGENTS', () => {
  it('at 0 loads no subagent extension, and a launch env request turns subagents on for the next launch', async () => {
    const { fixture, main } = await startScenario({ subagents: false })
    expect(main.spawns.map((spawn) => spawn.args)).toEqual([['-e', BACKGROUND_BASH_PATH]])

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

    expect(main.spawns.at(-1)?.args).toEqual(['-e', BACKGROUND_BASH_PATH, '-e', EXTENSION_PATH, PI_SESSION_ID_ARG, TEST_SESSION_ID])
  })
})
