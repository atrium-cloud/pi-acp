/**
 * Live-Pi turns over ACP v2: the built adapter started with `PI_ACP_PROTOCOL=v2`
 * and driven with raw NDJSON JSON-RPC, so what is asserted is the wire itself.
 *
 * Skipped unless RUN_PI_E2E=true (see e2eGate.ts); `pnpm run test:e2e` builds
 * first and sets it.
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { rmSync } from 'node:fs'

import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { afterEach, expect, it, vi } from 'vitest'

import {
  CONFIG_ID_MODEL,
  ENV_BASH_AUTO_BACKGROUND_SECONDS,
  ENV_PROTOCOL,
  MODEL_VALUE_SEPARATOR,
  PERMISSION_OPTION_ALLOW_ONCE,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
} from '../../constants.js'
import {
  describeE2E,
  E2E_BOOT_AND_TURN_TIMEOUT_MS,
  E2E_MODEL_ID,
  E2E_PROVIDER_SLUG,
  E2E_SETUP_TIMEOUT_MS,
  E2E_TURN_TIMEOUT_MS,
} from './e2eGate.js'
import { createScratchPaths, scrub, spawnAgentProcess, stopChild } from './spawnedAgentFixture.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const E2E_CLIENT_INFO = { name: 'pi-acp-e2e-v2-client', version: '1.0.0' }
const ECHO_MARKER = 'pi-e2e-ok'
const ECHO_PROMPT = `Reply with exactly ${ECHO_MARKER} and nothing else.`
/** A turn that stays inside a running tool for as long as the cancel needs to land. */
const SLEEP_PROMPT = 'Use your bash tool to run `sleep 30` in the foreground (leave `background` unset) and tell me when it finishes.'
/** A turn whose tool runs long enough for a second prompt to arrive, then ends on its own. */
const SHORT_SLEEP_PROMPT = 'Use your bash tool to run `sleep 5` in the foreground (leave `background` unset) and tell me when it finishes.'
const TICKER_COMMAND = 'node -e "let i=0;setInterval(()=>console.log(i++),100)"'
const BACKGROUND_PROMPT = `Call your bash tool exactly once, with \`background\` set to true and this exact command: ${TICKER_COMMAND}\nDo not call any other tool. Once it returns, reply with the single word STARTED.`
/** A model that leaves out `background: true` still gets the never-ending ticker backgrounded within the turn budget. */
const AUTO_BACKGROUND_ENV = { [ENV_BASH_AUTO_BACKGROUND_SECONDS]: '5' }
const STEERED_PROMPT = 'Also tell me the current year.'
const STEERED_IMAGE_PROMPT = 'Also tell me the color of the attached image.'
/** A 1x1 PNG; Pi may append image hints to a queued message's text as it lands. */
const PIXEL_PNG = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' }
const SUBAGENT_MARKER = 'plum-5520'
const SUBAGENT_PROMPT = [
  'Do these steps in order, calling no other tools:',
  `1. Call ${SUBAGENT_TOOL_START} with title "echo check" and task "Run the shell command \`echo ${SUBAGENT_MARKER}\` with the bash tool and reply with exactly its output."`,
  `2. Call ${SUBAGENT_TOOL_WAIT} with no arguments and read the result.`,
  "3. Reply with exactly the subagent's output.",
].join('\n')
/** How long the session stays quiet after its idle, so a second run would have shown. */
const AFTER_IDLE_QUIET_MS = 1_000
const POLL_INTERVAL_MS = 50
/** Pi's own entry ids; an id the adapter minted in their place is a UUID. */
const PI_ENTRY_ID_PATTERN = /^[0-9a-f]{8}$/
const ALLOW_ONCE = { outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } }
const IDEMPOTENCY_KEY = '0b6f3c1e-8d2a-4c57-9a41-5e2f7d90c3ab'

type Frame = Record<string, unknown>

interface RawV2Agent {
  /** The scratch workspace sessions are opened at. */
  readonly workspace: string
  readonly frames: readonly Frame[]
  request(method: string, params: unknown, timeoutMs: number): Promise<Frame>
  notify(method: string, params: unknown): void
  waitForFrame(matches: (frame: Frame) => boolean, timeoutMs: number): Promise<Frame>
  /** The updates of one session from frame `from` on, up to frame `to` when given. */
  updates(sessionId: string, from: number, to?: number): Record<string, unknown>[]
  stop(): Promise<void>
}

type ScratchPaths = ReturnType<typeof createScratchPaths>

/** Spawns the built adapter on ACP v2 and initializes it. Every permission
 * request is allowed once, so a gated tool runs. A `shared` scratch is the
 * caller's to remove, so a second process can open the same session store.
 * `env` adds adapter variables for this one process. */
async function spawnRawV2Agent(shared?: ScratchPaths, env: Readonly<Record<string, string>> = {}): Promise<RawV2Agent> {
  const scratch = shared ?? createScratchPaths()
  const subprocess: ChildProcessWithoutNullStreams = spawnAgentProcess(scratch.sessionDir, scratch.workspace, {
    env: { ...env, [ENV_PROTOCOL]: 'v2' },
  })
  const logLines: string[] = []
  subprocess.stderr.setEncoding('utf8')
  subprocess.stderr.on('data', (chunk: string) => {
    logLines.push(scrub(chunk))
  })

  const frames: Frame[] = []
  let nextId = 0
  let buffered = ''
  const write = (message: Frame): void => {
    subprocess.stdin.write(`${JSON.stringify(message)}\n`)
  }
  // A write after the adapter exited fails here rather than as an uncaught error event.
  subprocess.stdin.on('error', (error) => {
    logLines.push(`e2e v2: writing to the adapter failed: ${error.message}\n`)
  })
  subprocess.stdout.setEncoding('utf8')
  subprocess.stdout.on('data', (chunk: string) => {
    buffered += chunk
    const lines = buffered.split('\n')
    buffered = lines.pop() ?? ''
    for (const line of lines.filter((entry) => entry.trim() !== '')) {
      const frame = JSON.parse(line) as Frame
      frames.push(frame)
      if (frame['method'] === acpV2.methods.client.session.requestPermission) {
        write({ jsonrpc: '2.0', id: frame['id'], result: ALLOW_ONCE })
      }
    }
  })

  const waitForFrame = (matches: (frame: Frame) => boolean, timeoutMs: number): Promise<Frame> =>
    vi.waitFor(
      () => {
        const frame = frames.find(matches)
        if (frame === undefined) throw new Error('e2e v2: no frame has matched yet')
        return frame
      },
      { timeout: timeoutMs, interval: POLL_INTERVAL_MS },
    )
  const request = async (method: string, params: unknown, timeoutMs: number): Promise<Frame> => {
    const id = nextId++
    write({ jsonrpc: '2.0', id, method, params })
    return await waitForFrame((frame) => frame['id'] === id && !('method' in frame), timeoutMs)
  }

  const agent: RawV2Agent = {
    workspace: scratch.workspace,
    frames,
    request,
    notify: (method, params) => write({ jsonrpc: '2.0', method, params }),
    waitForFrame,
    updates: (sessionId, from, to) =>
      frames
        .slice(from, to)
        .filter((frame) => frame['method'] === acpV2.methods.client.session.update)
        .map((frame) => frame['params'] as { sessionId: string; update: Record<string, unknown> })
        .filter((params) => params.sessionId === sessionId)
        .map((params) => params.update),
    async stop() {
      subprocess.stdin.end()
      await stopChild(subprocess)
      if (shared === undefined) rmSync(scratch.root, { recursive: true, force: true })
    },
  }

  const initialized = await request(
    acpV2.methods.agent.initialize,
    { protocolVersion: acpV2.PROTOCOL_VERSION, info: E2E_CLIENT_INFO, capabilities: {} },
    E2E_SETUP_TIMEOUT_MS,
  )
  if (!('result' in initialized)) {
    await agent.stop()
    throw new Error(`e2e v2: the spawned adapter failed to initialize: ${JSON.stringify(initialized)}\n${logLines.join('')}`)
  }
  return agent
}

/** Opens a session and pins the live model through the adapter's own config
 * option; the value is read back from the v2 option set, which proves Pi offers it. */
async function openPinnedV2Session(agent: RawV2Agent): Promise<string> {
  const created = await agent.request(acpV2.methods.agent.session.new, { cwd: agent.workspace }, E2E_SETUP_TIMEOUT_MS)
  const result = created['result'] as acpV2.NewSessionResponse | undefined
  if (result === undefined) throw new Error(`e2e v2: session/new failed: ${JSON.stringify(created)}`)
  const value = pinnedModelValueV2(result.configOptions ?? [])
  const pinned = await agent.request(
    acpV2.methods.agent.session.setConfigOption,
    { sessionId: result.sessionId, configId: CONFIG_ID_MODEL, type: 'id', value },
    E2E_SETUP_TIMEOUT_MS,
  )
  if (!('result' in pinned)) throw new Error(`e2e v2: pinning the model failed: ${JSON.stringify(pinned)}`)
  return result.sessionId
}

function pinnedModelValueV2(configOptions: readonly acpV2.SessionConfigOption[]): string {
  const wanted = `${E2E_PROVIDER_SLUG}${MODEL_VALUE_SEPARATOR}${E2E_MODEL_ID}`
  const select = configOptions.find((option) => option.configId === CONFIG_ID_MODEL)
  if (select === undefined || !acpV2.SessionConfigOption.isSelect(select)) throw new Error('model config option missing from session response')
  for (const entry of select.options) {
    if ('groupId' in entry && entry.groupId === E2E_PROVIDER_SLUG && entry.options.some((option) => option.value === wanted)) return wanted
  }
  throw new Error(`model ${wanted} not offered by the host's Pi`)
}

const isIdleOf = (sessionId: string) => (frame: Frame): boolean => {
  const params = frame['params'] as { sessionId?: unknown; update?: Record<string, unknown> } | undefined
  return (
    frame['method'] === acpV2.methods.client.session.update &&
    params?.sessionId === sessionId &&
    params.update?.['sessionUpdate'] === 'state_update' &&
    params.update['state'] === 'idle'
  )
}

describeE2E('pi live turns over ACP v2', () => {
  let agent: RawV2Agent | null = null
  let sharedScratchRoot: string | null = null

  afterEach(async () => {
    await agent?.stop()
    agent = null
    if (sharedScratchRoot !== null) {
      rmSync(sharedScratchRoot, { recursive: true, force: true })
      sharedScratchRoot = null
    }
  })

  it(
    'answers the prompt with its user message id, reports running ahead of the reply, and ends idle end_turn',
    async () => {
      agent = await spawnRawV2Agent()
      const sessionId = await openPinnedV2Session(agent)
      const start = agent.frames.length

      const response = await agent.request(
        acpV2.methods.agent.session.prompt,
        { sessionId, prompt: [{ type: 'text', text: ECHO_PROMPT }] },
        E2E_TURN_TIMEOUT_MS,
      )
      const idle = await agent.waitForFrame(isIdleOf(sessionId), E2E_TURN_TIMEOUT_MS)

      const messageId = (response['result'] as { messageId?: unknown } | undefined)?.messageId
      const updates = agent.updates(sessionId, start)
      expect(messageId).toMatch(PI_ENTRY_ID_PATTERN)
      expect(updates.find((update) => update['sessionUpdate'] === 'user_message')?.['messageId']).toBe(messageId)
      const running = updates.findIndex((update) => update['sessionUpdate'] === 'state_update' && update['state'] === 'running')
      const firstChunk = updates.findIndex(
        (update) => update['sessionUpdate'] === 'agent_message_chunk' || update['sessionUpdate'] === 'agent_thought_chunk',
      )
      expect(running).toBeGreaterThanOrEqual(0)
      expect(firstChunk).toBeGreaterThanOrEqual(0)
      expect(running).toBeLessThan(firstChunk)
      expect((idle['params'] as { update: unknown }).update).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
      const text = updates
        .filter((update) => update['sessionUpdate'] === 'agent_message_chunk')
        .map((update) => (update['content'] as { text?: string }).text ?? '')
        .join('')
      expect(text).toContain(ECHO_MARKER)
    },
    E2E_BOOT_AND_TURN_TIMEOUT_MS,
  )

  it(
    'cancels a turn inside a slow shell tool and ends it idle cancelled',
    async () => {
      agent = await spawnRawV2Agent()
      const sessionId = await openPinnedV2Session(agent)
      const start = agent.frames.length

      await agent.request(
        acpV2.methods.agent.session.prompt,
        { sessionId, prompt: [{ type: 'text', text: SLEEP_PROMPT }] },
        E2E_TURN_TIMEOUT_MS,
      )
      // The gate asks before the shell runs; `running` after `requires_action`
      // means the allow landed and the command is under way.
      await vi.waitFor(
        () => {
          const states = (agent?.updates(sessionId, start) ?? []).filter((update) => update['sessionUpdate'] === 'state_update')
          expect(states.map((update) => update['state']).slice(-2)).toEqual(['requires_action', 'running'])
        },
        { timeout: E2E_TURN_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
      )
      agent.notify(acpV2.methods.agent.session.cancel, { sessionId })

      const idle = await agent.waitForFrame(isIdleOf(sessionId), E2E_TURN_TIMEOUT_MS)
      expect((idle['params'] as { update: unknown }).update).toMatchObject({ state: 'idle', stopReason: 'cancelled' })
    },
    E2E_BOOT_AND_TURN_TIMEOUT_MS,
  )

  it(
    'lists a backgrounded terminal in the background work until terminal/cancel stops it and its exit is reported',
    async () => {
      agent = await spawnRawV2Agent(undefined, AUTO_BACKGROUND_ENV)
      const sessionId = await openPinnedV2Session(agent)
      const start = agent.frames.length
      const updatesSince = (): Record<string, unknown>[] => agent?.updates(sessionId, start) ?? []
      const waitForIndex = (matches: (update: Record<string, unknown>, index: number) => boolean): Promise<number> =>
        vi.waitFor(
          () => {
            const index = updatesSince().findIndex(matches)
            if (index === -1) throw new Error('e2e v2: no update has matched yet')
            return index
          },
          { timeout: E2E_TURN_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
        )

      await agent.request(acpV2.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: BACKGROUND_PROMPT }] }, E2E_TURN_TIMEOUT_MS)
      const cancellable = await waitForIndex(
        (update) => update['sessionUpdate'] === 'terminal_update' && (update['capabilities'] as { cancel?: unknown } | null | undefined)?.cancel != null,
      )
      const terminalId = updatesSince()[cancellable]?.['terminalId']
      expect(typeof terminalId).toBe('string')
      const listed = (update: Record<string, unknown>): boolean =>
        update['sessionUpdate'] === 'state_update' &&
        Array.isArray(update['background']) &&
        (update['background'] as unknown[]).some((work) => (work as { terminalId?: unknown }).terminalId === terminalId)
      await waitForIndex(listed)
      await waitForIndex((update) => update['sessionUpdate'] === 'terminal_output_chunk' && update['terminalId'] === terminalId)

      const cancelled = await agent.request(acpV2.methods.agent.terminal.cancel, { sessionId, terminalId }, E2E_TURN_TIMEOUT_MS)
      expect(cancelled).toHaveProperty('result')
      const exited = await waitForIndex(
        (update) => update['sessionUpdate'] === 'terminal_update' && update['terminalId'] === terminalId && update['exitStatus'] != null,
      )
      // A session that has had a background terminal keeps listing its background, now empty.
      const emptied = await waitForIndex(
        (update, index) => index > exited && update['sessionUpdate'] === 'state_update' && Array.isArray(update['background']) && (update['background'] as unknown[]).length === 0,
      )
      expect(emptied).toBeGreaterThan(exited)
      expect(updatesSince().slice(emptied).some(listed)).toBe(false)
    },
    E2E_BOOT_AND_TURN_TIMEOUT_MS + E2E_TURN_TIMEOUT_MS,
  )

  it(
    'steers a prompt sent during a slow shell tool into the turn under its own entry id, and ends idle end_turn once',
    async () => {
      agent = await spawnRawV2Agent()
      const sessionId = await openPinnedV2Session(agent)
      const start = agent.frames.length

      const first = await agent.request(
        acpV2.methods.agent.session.prompt,
        { sessionId, prompt: [{ type: 'text', text: SHORT_SLEEP_PROMPT }] },
        E2E_TURN_TIMEOUT_MS,
      )
      // `running` after `requires_action`: the shell was allowed and is running.
      await vi.waitFor(
        () => {
          const states = (agent?.updates(sessionId, start) ?? []).filter((update) => update['sessionUpdate'] === 'state_update')
          expect(states.map((update) => update['state']).slice(-2)).toEqual(['requires_action', 'running'])
        },
        { timeout: E2E_TURN_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
      )
      const second = await agent.request(
        acpV2.methods.agent.session.prompt,
        { sessionId, prompt: [{ type: 'text', text: STEERED_PROMPT }] },
        E2E_TURN_TIMEOUT_MS,
      )
      const idle = await agent.waitForFrame(isIdleOf(sessionId), E2E_TURN_TIMEOUT_MS)
      await new Promise((resolve) => setTimeout(resolve, AFTER_IDLE_QUIET_MS))

      const firstId = (first['result'] as { messageId?: unknown } | undefined)?.messageId
      const secondId = (second['result'] as { messageId?: unknown } | undefined)?.messageId
      expect(firstId).toMatch(PI_ENTRY_ID_PATTERN)
      expect(secondId).toMatch(PI_ENTRY_ID_PATTERN)
      expect(secondId).not.toBe(firstId)
      const updates = agent.updates(sessionId, start)
      const userMessages = updates.filter((update) => update['sessionUpdate'] === 'user_message')
      expect(userMessages.map((update) => update['messageId'])).toEqual([firstId, secondId])
      expect(updates.filter((update) => update['sessionUpdate'] === 'state_update' && update['state'] === 'idle')).toHaveLength(1)
      expect((idle['params'] as { update: unknown }).update).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
    },
    E2E_BOOT_AND_TURN_TIMEOUT_MS,
  )

  it(
    'answers an image-carrying prompt steered during a slow shell tool with its own Pi entry id',
    async () => {
      agent = await spawnRawV2Agent()
      const sessionId = await openPinnedV2Session(agent)
      const start = agent.frames.length

      await agent.request(
        acpV2.methods.agent.session.prompt,
        { sessionId, prompt: [{ type: 'text', text: SHORT_SLEEP_PROMPT }] },
        E2E_TURN_TIMEOUT_MS,
      )
      await vi.waitFor(
        () => {
          const states = (agent?.updates(sessionId, start) ?? []).filter((update) => update['sessionUpdate'] === 'state_update')
          expect(states.map((update) => update['state']).slice(-2)).toEqual(['requires_action', 'running'])
        },
        { timeout: E2E_TURN_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
      )
      const steered = await agent.request(
        acpV2.methods.agent.session.prompt,
        { sessionId, prompt: [{ type: 'text', text: STEERED_IMAGE_PROMPT }, PIXEL_PNG] },
        E2E_TURN_TIMEOUT_MS,
      )
      await agent.waitForFrame(isIdleOf(sessionId), E2E_TURN_TIMEOUT_MS)

      const messageId = (steered['result'] as { messageId?: unknown } | undefined)?.messageId
      expect(messageId).toMatch(PI_ENTRY_ID_PATTERN)
      const userMessages = agent.updates(sessionId, start).filter((update) => update['sessionUpdate'] === 'user_message')
      expect(userMessages.at(-1)).toMatchObject({ messageId, content: [{ type: 'text', text: STEERED_IMAGE_PROMPT }, PIXEL_PNG] })
    },
    E2E_BOOT_AND_TURN_TIMEOUT_MS,
  )

  it(
    "replays another adapter process's prompt under its prompt response id, ahead of replay_complete, an idle snapshot and the response",
    async () => {
      // A resume on the process that ran the prompt reuses its live subprocess
      // and proves nothing about persistence, so a second process opens the store.
      const scratch = createScratchPaths()
      sharedScratchRoot = scratch.root
      const first = await spawnRawV2Agent(scratch)
      let sessionId: string
      let promptMessageId: unknown
      try {
        sessionId = await openPinnedV2Session(first)
        const response = await first.request(
          acpV2.methods.agent.session.prompt,
          { sessionId, prompt: [{ type: 'text', text: ECHO_PROMPT }] },
          E2E_TURN_TIMEOUT_MS,
        )
        promptMessageId = (response['result'] as { messageId?: unknown } | undefined)?.messageId
        // The response comes at insertion; the turn is stored once it ends.
        await first.waitForFrame(isIdleOf(sessionId), E2E_TURN_TIMEOUT_MS)
      } finally {
        await first.stop()
      }

      agent = await spawnRawV2Agent(scratch)
      const start = agent.frames.length
      const resumed = await agent.request(
        acpV2.methods.agent.session.resume,
        { sessionId, cwd: agent.workspace, mcpServers: [], replayFrom: { type: 'start' } },
        E2E_SETUP_TIMEOUT_MS,
      )

      expect(resumed).toHaveProperty('result')
      const sentBefore = agent.updates(sessionId, start, agent.frames.indexOf(resumed))
      const kinds = sentBefore.map((update) => update['sessionUpdate'])
      const complete = kinds.indexOf('replay_complete')
      expect(promptMessageId).toMatch(PI_ENTRY_ID_PATTERN)
      expect(sentBefore.find((update) => update['sessionUpdate'] === 'user_message')?.['messageId']).toBe(promptMessageId)
      expect(complete).toBeGreaterThan(kinds.indexOf('user_message'))
      expect(sentBefore.slice(complete + 1).filter((update) => update['sessionUpdate'] === 'state_update')).toEqual([
        { sessionUpdate: 'state_update', state: 'idle' },
      ])
      const replayedText = sentBefore
        .slice(0, complete)
        .filter((update) => update['sessionUpdate'] === 'agent_message')
        .flatMap((update) => (update['content'] as { text?: string }[]).map((block) => block.text ?? ''))
        .join('')
      expect(replayedText).toContain(ECHO_MARKER)
    },
    // Two adapter boots against one session store, plus the turn the first runs.
    2 * E2E_SETUP_TIMEOUT_MS + E2E_TURN_TIMEOUT_MS,
  )

  it(
    "answers a keyed retry in another adapter process with the first prompt's message id, inserting nothing and starting no work",
    async () => {
      const scratch = createScratchPaths()
      sharedScratchRoot = scratch.root
      const keyed = (sessionId: string): unknown => ({ sessionId, prompt: [{ type: 'text', text: ECHO_PROMPT }], idempotencyKey: IDEMPOTENCY_KEY })
      const first = await spawnRawV2Agent(scratch)
      let sessionId: string
      let firstMessageId: unknown
      try {
        sessionId = await openPinnedV2Session(first)
        const response = await first.request(acpV2.methods.agent.session.prompt, keyed(sessionId), E2E_TURN_TIMEOUT_MS)
        firstMessageId = (response['result'] as { messageId?: unknown } | undefined)?.messageId
        await first.waitForFrame(isIdleOf(sessionId), E2E_TURN_TIMEOUT_MS)
      } finally {
        await first.stop()
      }

      agent = await spawnRawV2Agent(scratch)
      const resumed = await agent.request(
        acpV2.methods.agent.session.resume,
        { sessionId, cwd: agent.workspace, mcpServers: [], replayFrom: { type: 'start' } },
        E2E_SETUP_TIMEOUT_MS,
      )
      expect(resumed).toHaveProperty('result')
      const afterResume = agent.frames.indexOf(resumed) + 1
      const retry = await agent.request(acpV2.methods.agent.session.prompt, keyed(sessionId), E2E_TURN_TIMEOUT_MS)
      await new Promise((resolve) => setTimeout(resolve, AFTER_IDLE_QUIET_MS))

      expect(firstMessageId).toMatch(PI_ENTRY_ID_PATTERN)
      expect(retry['result']).toEqual({ messageId: firstMessageId })
      const replayed = agent.updates(sessionId, 0, afterResume)
      expect(replayed.filter((update) => update['sessionUpdate'] === 'user_message').map((update) => update['messageId'])).toEqual([firstMessageId])
      const sinceResume = agent.updates(sessionId, afterResume)
      expect(sinceResume.filter((update) => update['sessionUpdate'] === 'user_message')).toEqual([])
      expect(sinceResume.filter((update) => update['sessionUpdate'] === 'state_update' && update['state'] === 'running')).toEqual([])
      expect(JSON.stringify(agent.frames)).not.toContain(IDEMPOTENCY_KEY)
    },
    // Two adapter boots against one session store, plus the turn the first runs.
    2 * E2E_SETUP_TIMEOUT_MS + E2E_TURN_TIMEOUT_MS,
  )

  it(
    'reports a subagent as a session of its own, listed in the background of the session that runs it',
    async () => {
      agent = await spawnRawV2Agent()
      const live = agent
      const sessionId = await openPinnedV2Session(live)
      try {
        await expectSubagentRun(live, sessionId)
      } finally {
        // A subagent's files live in Pi's agent dir, outside the scratch store.
        await live.request(acpV2.methods.agent.session.delete, { sessionId }, E2E_SETUP_TIMEOUT_MS)
      }
    },
    E2E_BOOT_AND_TURN_TIMEOUT_MS + E2E_TURN_TIMEOUT_MS,
  )

  async function expectSubagentRun(live: RawV2Agent, sessionId: string): Promise<void> {
    const start = live.frames.length

    await live.request(acpV2.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: SUBAGENT_PROMPT }] }, E2E_TURN_TIMEOUT_MS)
    const announce = await live.waitForFrame(
      (frame) => live.updates(sessionId, live.frames.indexOf(frame), live.frames.indexOf(frame) + 1)[0]?.['sessionUpdate'] === 'subagent_update',
      E2E_TURN_TIMEOUT_MS,
    )
    const subagentId = (announce['params'] as { update: { sessionId: string } }).update.sessionId
    const subagentIdle = await live.waitForFrame(isIdleOf(subagentId), E2E_TURN_TIMEOUT_MS)
    // The main session's own idle follows the subagent's: it waited on the result.
    const mainIdle = await live.waitForFrame(
      (frame) => isIdleOf(sessionId)(frame) && live.frames.indexOf(frame) > live.frames.indexOf(subagentIdle),
      E2E_TURN_TIMEOUT_MS,
    )

    const main = live.updates(sessionId, start)
    const own = live.updates(subagentId, start)
    // The announce precedes every frame on the subagent's id.
    const firstOwn = live.frames.findIndex((frame) => (frame['params'] as { sessionId?: unknown } | undefined)?.sessionId === subagentId)
    expect(firstOwn).toBeGreaterThan(live.frames.indexOf(announce))
    expect(own.map((update) => update['sessionUpdate'])).toEqual(expect.arrayContaining(['state_update', 'session_message', 'agent_message_chunk']))
    expect((subagentIdle['params'] as { update: unknown }).update).toMatchObject({ state: 'idle', stopReason: 'end_turn' })
    const listed = { type: 'subagent', sessionId: subagentId }
    expect(main.some((update) => update['sessionUpdate'] === 'state_update' && JSON.stringify(update['background'] ?? []).includes(JSON.stringify(listed)))).toBe(true)
    expect((mainIdle['params'] as { update: unknown }).update).toMatchObject({ state: 'idle', stopReason: 'end_turn', background: [] })
    const text = main
      .filter((update) => update['sessionUpdate'] === 'agent_message_chunk')
      .map((update) => (update['content'] as { text?: string }).text ?? '')
      .join('')
    expect(text).toContain(SUBAGENT_MARKER)
  }
})
