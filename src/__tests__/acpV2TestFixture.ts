/**
 * Snapshot-test harness for the v2 agent: scripted Pi events in, the raw frames
 * the agent writes through the protocol router out, in wire order. The SDK's v2
 * client parses frames leniently, so the test side speaks raw JSON-RPC instead.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import * as acp from '@agentclientprotocol/sdk/unstable'
import { vi } from 'vitest'

import { AGENT_NAME, ZED_TERMINAL_META_KEYS } from '../constants.js'
import { PiAcpServer, type PiAcpServerOptions } from '../server/PiAcpServer.js'
import { PiAcpV2Agent } from '../server/PiAcpV2Agent.js'
import type { CreatePiClient } from '../session/SessionConnection.js'
import { sessionDirForCwd } from '../session/sessionDirectory.js'
import { defaultFakePiSpec } from './acpTestFixture.js'
import { type FakePiClient, type FakePiSpec, makeFakePiClient } from './fixtures/fakePiClient.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const TEST_CLIENT_INFO = { name: 'pi-acp-v2-test-client', version: '1.0.0' }
const TEMP_PREFIX = 'pi-acp-v2-fixture-'
const LAUNCH = { command: 'pi', args: ['--mode', 'rpc'], source: 'test' }
const MCP_EXTENSION_PATH = '/tmp/pi-acp-test-mcp-extension.mjs'
const RPC_TIMEOUT_MS = 1_000
const WAIT_TIMEOUT_MS = 2_000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SESSION_UPDATE_METHOD = acpV2.methods.client.session.update
const CANCEL_REQUEST_METHOD = acpV2.methods.protocol.cancelRequest
const FAIL_CLOSED_PERMISSION = { outcome: { outcome: 'cancelled' } }
const STORED_HEADER_TIME = '2026-01-01T00:00:00.000Z'
const STORED_FILE_TIMESTAMP = '2026-01-01T00-00-00-000Z'
const MESSAGE_UPDATE_KINDS = ['agent_message_chunk', 'agent_thought_chunk', 'user_message', 'agent_message', 'agent_thought']

/** One frame as it crossed the wire: plain JSON, no SDK parsing. */
export type Frame = Record<string, unknown>

/** What the test client answers an agent request with; undefined leaves it open
 * until the agent cancels it, when the client answers `cancelled`. */
export type RequestAnswer = (frame: Frame) => unknown

export interface AcpV2TestFixture {
  readonly fake: FakePiClient
  readonly server: PiAcpServer
  readonly agent: PiAcpV2Agent
  /** The cwd every session of the fixture is opened at. */
  readonly cwd: string
  /** Every frame the agent wrote, oldest first. */
  readonly frames: readonly Frame[]
  /** Spec violations found in `session/update` frames so far. */
  readonly violations: readonly string[]
  /** Sends a request and resolves with its response frame, result or error. */
  request(method: string, params: unknown): Promise<Frame>
  /** Sends a request without waiting; its id finds the response frame. */
  send(method: string, params: unknown): number
  notify(method: string, params: unknown): Promise<void>
  /** Resolves with the first recorded frame that matches. */
  waitForFrame(matches: (frame: Frame) => boolean): Promise<Frame>
  answerRequests(answer: RequestAnswer): void
  /** Opens a session and lets its deferred command announcement go out. */
  newSession(): Promise<string>
  /** Writes a Pi session file for `sessionId` at the fixture's cwd, so a resume
   * finds it in the store; the fake answers its history reads from the spec. */
  storeSession(sessionId: string): void
  /** The frames as a compact kind sequence: `update:<kind>[:<state>]`,
   * `response:<method>`, `error:<method>`, `request:<method>`, `notify:<method>`. */
  kinds(from?: number): string[]
  close(): Promise<void>
}

export interface AcpV2TestFixtureOptions {
  /** Serves the v1 agent beside the v2 one, as `PI_ACP_PROTOCOL=auto` does. */
  readonly withV1?: boolean
  /** The version the test client asks for; 2 when unset. */
  readonly protocolVersion?: number
  /** Wraps the main fake's launcher, so a test can send other launches to fakes of its own. */
  readonly createPiClient?: (main: CreatePiClient) => CreatePiClient
  readonly subagents?: Pick<PiAcpServerOptions, 'subagentRuntime' | 'subagents' | 'subagentLimit'>
}

export async function createAcpV2TestFixture(
  spec: Partial<FakePiSpec> = {},
  options: AcpV2TestFixtureOptions = {},
): Promise<AcpV2TestFixture> {
  const fake = makeFakePiClient({ ...defaultFakePiSpec(), ...spec })
  const sessionRoot = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  const server = new PiAcpServer({
    launch: LAUNCH,
    rpcTimeoutMs: RPC_TIMEOUT_MS,
    sessionDirs: { mode: 'perCwd', root: sessionRoot },
    mcpExtensionPath: MCP_EXTENSION_PATH,
    hiddenCommands: new Set(),
    logStartupTiming: false,
    createPiClient: options.createPiClient?.(fake.createPiClient) ?? fake.createPiClient,
    ...options.subagents,
  })
  const agent = new PiAcpV2Agent(server)
  const router = acpV2.agentProtocolRouter().withV2(agent.register(acpV2.agent({ name: AGENT_NAME })))
  if (options.withV1 === true) router.withV1(server.register(acp.agent({ name: AGENT_NAME })))

  const toAgent = new TransformStream<acpV2.AnyMessage, acpV2.AnyMessage>()
  const toClient = new TransformStream<acpV2.AnyMessage, acpV2.AnyMessage>()
  const { closed } = router.connect({ readable: toAgent.readable, writable: toClient.writable })
  const writer = toAgent.writable.getWriter()

  const frames: Frame[] = []
  const violations: string[] = []
  const backgroundViolations = backgroundWorkChecker()
  const methodsById = new Map<number, string>()
  const pending = new Map<number, (frame: Frame) => void>()
  const openAgentRequests = new Set<unknown>()
  let answer: RequestAnswer = () => FAIL_CLOSED_PERMISSION
  let nextId = 0

  const write = (message: Frame): Promise<void> => writer.write(message as acpV2.AnyMessage)
  const respond = (id: unknown, result: unknown): void => {
    openAgentRequests.delete(id)
    void write({ jsonrpc: '2.0', id, result })
  }

  const receive = (frame: Frame): void => {
    frames.push(frame)
    const method = frame['method']
    const id = frame['id']
    if (method === SESSION_UPDATE_METHOD) violations.push(...sessionUpdateViolations(frame), ...backgroundViolations(frame))
    if (typeof method !== 'string') {
      if (typeof id === 'number') pending.get(id)?.(frame)
      return
    }
    if (method === CANCEL_REQUEST_METHOD) {
      // A client dismisses a cancelled prompt and answers it `cancelled`.
      const requestId = (frame['params'] as { requestId?: unknown } | undefined)?.requestId
      if (openAgentRequests.has(requestId)) respond(requestId, FAIL_CLOSED_PERMISSION)
      return
    }
    if (id === undefined) return
    openAgentRequests.add(id)
    const result = answer(frame)
    if (result !== undefined) respond(id, result)
  }

  void (async () => {
    const reader = toClient.readable.getReader()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      // Round-tripped as the NDJSON transport would serialize it.
      receive(JSON.parse(JSON.stringify(value)) as Frame)
    }
  })().catch((error: unknown) => {
    violations.push(`acp v2 test fixture: reading the agent's frames failed: ${String(error)}`)
  })

  const send = (method: string, params: unknown): number => {
    const id = nextId++
    methodsById.set(id, method)
    void write({ jsonrpc: '2.0', id, method, params })
    return id
  }
  const request = (method: string, params: unknown): Promise<Frame> => {
    const id = send(method, params)
    return new Promise((resolve) => pending.set(id, resolve))
  }
  const waitForFrame = (matches: (frame: Frame) => boolean): Promise<Frame> =>
    vi.waitFor(
      () => {
        const frame = frames.find(matches)
        if (frame === undefined) throw new Error('acp v2 test fixture: no frame has matched yet')
        return frame
      },
      { timeout: WAIT_TIMEOUT_MS },
    )

  const protocolVersion = options.protocolVersion ?? acpV2.PROTOCOL_VERSION
  const initialized = await request(
    acpV2.methods.agent.initialize,
    protocolVersion >= acpV2.PROTOCOL_VERSION
      ? { protocolVersion, info: TEST_CLIENT_INFO, capabilities: {} }
      : { protocolVersion, clientCapabilities: {} },
  )
  if (!('result' in initialized)) throw new Error(`acp v2 test fixture: initialize failed: ${JSON.stringify(initialized)}`)

  return {
    fake,
    server,
    agent,
    cwd: sessionRoot,
    frames,
    violations,
    request,
    send,
    notify: (method, params) => write({ jsonrpc: '2.0', method, params }),
    waitForFrame,
    answerRequests(next) {
      answer = next
    },
    async newSession() {
      const created = await request(acpV2.methods.agent.session.new, { cwd: sessionRoot })
      const sessionId = (created['result'] as { sessionId?: unknown } | undefined)?.sessionId
      if (typeof sessionId !== 'string') throw new Error(`acp v2 test fixture: session/new failed: ${JSON.stringify(created)}`)
      await waitForFrame((frame) => updateKind(frame) === 'available_commands_update')
      return sessionId
    },
    storeSession(sessionId) {
      const dir = sessionDirForCwd(sessionRoot, sessionRoot)
      mkdirSync(dir, { recursive: true })
      const header = { type: 'session', version: 3, id: sessionId, timestamp: STORED_HEADER_TIME, cwd: sessionRoot }
      writeFileSync(join(dir, `${STORED_FILE_TIMESTAMP}_${sessionId}.jsonl`), `${JSON.stringify(header)}\n`)
    },
    kinds(from = 0) {
      return frames.slice(from).map((frame) => frameKind(frame, methodsById))
    },
    async close() {
      await server.stopAllSessions()
      await writer.close()
      await closed
      rmSync(sessionRoot, { recursive: true, force: true })
    },
  }
}

/** The `sessionUpdate` tag of a `session/update` frame. */
export function updateKind(frame: Frame): string | undefined {
  if (frame['method'] !== SESSION_UPDATE_METHOD) return undefined
  return (frame['params'] as { update: { sessionUpdate: string } }).update.sessionUpdate
}

/** The update of a `session/update` frame. */
export function updateOf(frame: Frame): Record<string, unknown> {
  return (frame['params'] as { update: Record<string, unknown> }).update
}

/** Replaces each distinct generated id with `<uuid-N>` in first-seen order, so
 * equal ids stay visibly equal. */
export function anonymizeIds(value: unknown, seen: Map<string, string> = new Map()): unknown {
  if (typeof value === 'string' && UUID_PATTERN.test(value)) {
    const label = seen.get(value) ?? `<uuid-${seen.size + 1}>`
    seen.set(value, label)
    return label
  }
  if (Array.isArray(value)) return value.map((item) => anonymizeIds(item, seen))
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, anonymizeIds(nested, seen)]))
}

function frameKind(frame: Frame, methodsById: ReadonlyMap<number, string>): string {
  const method = frame['method']
  if (typeof method !== 'string') {
    const answered = methodsById.get(frame['id'] as number) ?? 'unknown'
    return `${'error' in frame ? 'error' : 'response'}:${answered}`
  }
  if (method !== SESSION_UPDATE_METHOD) return `${'id' in frame ? 'request' : 'notify'}:${method}`
  const update = updateOf(frame)
  const state = update['state']
  return `update:${String(update['sessionUpdate'])}${typeof state === 'string' ? `:${state}` : ''}`
}

/** The `BackgroundWork` MUSTs across a connection's frames: once a session lists
 * background work every state update does, a listed item was announced first, and
 * a terminal dropped from the list had its exit reported first. */
function backgroundWorkChecker(): (frame: Frame) => string[] {
  const listedBy = new Map<string, string[]>()
  const announced = new Set<string>()
  const exited = new Set<string>()
  return (frame) => {
    const sessionId = String((frame['params'] as { sessionId?: unknown }).sessionId)
    const update = updateOf(frame)
    const kind = update['sessionUpdate']
    if (kind === 'terminal_update') {
      const item = `terminal ${sessionId}/${String(update['terminalId'])}`
      announced.add(item)
      if (typeof update['exitStatus'] === 'object' && update['exitStatus'] !== null) exited.add(item)
    }
    if (kind === 'subagent_update') announced.add(`subagent ${String(update['sessionId'])}`)
    if (kind !== 'state_update') return []
    const background = update['background']
    const before = listedBy.get(sessionId)
    if (!Array.isArray(background)) return before === undefined ? [] : [`state_update on ${sessionId}: no background list after one`]
    const listed = background.map((item: { type?: unknown; terminalId?: unknown; sessionId?: unknown }) =>
      item.type === 'terminal' ? `terminal ${sessionId}/${String(item.terminalId)}` : `subagent ${String(item.sessionId)}`,
    )
    listedBy.set(sessionId, listed)
    return [
      ...listed.filter((item) => !announced.has(item)).map((item) => `state_update lists unannounced ${item}`),
      ...(before ?? [])
        .filter((item) => item.startsWith('terminal ') && !listed.includes(item) && !exited.has(item))
        .map((item) => `state_update drops ${item} before its exit`),
    ]
  }
}

const STANDARD_UPDATE_GUARDS = Object.entries(acpV2.SessionUpdate)
  .filter(([name]) => name !== 'isCustom')
  .map(([, guard]) => guard as (value: acpV2.SessionUpdate) => boolean)

/** What a v2 client must never see: an update no standard v2 variant parses, a
 * v1 `tool_call`, a message or chunk without an id, Zed terminal `_meta`, or a v1 diff. */
function sessionUpdateViolations(frame: Frame): string[] {
  const update = updateOf(frame)
  const kind = String(update['sessionUpdate'])
  const found: string[] = []
  if (!STANDARD_UPDATE_GUARDS.some((guard) => guard(update as acpV2.SessionUpdate))) found.push(`${kind}: matches no v2 variant`)
  if (kind === 'tool_call') found.push('tool_call: v1-only tag')
  if (MESSAGE_UPDATE_KINDS.includes(kind) && !(typeof update['messageId'] === 'string' && update['messageId'] !== '')) {
    found.push(`${kind}: no messageId`)
  }
  const meta = update['_meta']
  if (typeof meta === 'object' && meta !== null && Object.keys(meta).some((key) => ZED_TERMINAL_META_KEYS.includes(key))) {
    found.push(`${kind}: Zed terminal _meta`)
  }
  const content = update['content']
  if (Array.isArray(content) && content.some((item) => typeof item === 'object' && item !== null && ('oldText' in item || 'newText' in item))) {
    found.push(`${kind}: v1 diff item`)
  }
  return found
}
