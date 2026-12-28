/**
 * Live-Pi Roam headers: the turn start and session each request of a turn, its
 * subagent, its retry and its compaction carries, and that no other provider gets them.
 *
 * Hermetic: a loopback stand-in answers for both providers, which
 * `PI_ACP_PROVIDERS` declares with an obviously fake key. Skipped unless
 * RUN_PI_E2E=true (see e2eGate.ts).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, expect, it } from 'vitest'

import {
  CONFIG_ID_MODEL,
  ENV_PI_AGENT_DIR,
  ENV_PROVIDERS,
  ROAM_PROVIDER_ID,
  ROAM_SESSION_HEADER,
  ROAM_TURN_STARTED_HEADER,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
} from '../../constants.js'
import { describeE2E, E2E_SETUP_TIMEOUT_MS, E2E_TURN_TIMEOUT_MS } from './e2eGate.js'
import type { SpawnedAgent } from './spawnedAgentFixture.js'
import { createSpawnedAgent } from './spawnedAgentFixture.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const OTHER_PROVIDER_ID = 'gateway'
const MODEL_ID = 'stand-in/model'
const KEY_ENV = 'PI_ACP_E2E_STAND_IN_KEY'
const FAKE_KEY = 'pi-acp-e2e-not-a-real-key'
const LOOPBACK_HOST = '127.0.0.1'
const AGENT_DIR_PREFIX = 'pi-acp-e2e-agent-'
const CONTEXT_WINDOW = 100_000
const MAX_TOKENS = 4_096
const SMALL_INPUT_TOKENS = 100
/** Past the compaction threshold, so the turn compacts once this reply lands. */
const FULL_INPUT_TOKENS = CONTEXT_WINDOW - 10
const SETTINGS = { compaction: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 } }
const UNAVAILABLE_STATUS = 503

type Kind = 'main' | 'subagent' | 'compaction'

interface Received {
  readonly provider: string
  readonly kind: Kind
  readonly turnStartedAt: string | undefined
  readonly piSessionId: string | undefined
}

interface Reply {
  readonly item: Record<string, unknown>
  readonly inputTokens: number
}

const says = (text: string, inputTokens = SMALL_INPUT_TOKENS): Reply => ({
  item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] },
  inputTokens,
})

const calls = (name: string, args: unknown): Reply => ({
  item: { type: 'function_call', id: `fc_${name}`, call_id: `call_${name}`, name, arguments: JSON.stringify(args), status: 'completed' },
  inputTokens: SMALL_INPUT_TOKENS,
})

/** A summary request offers no tools, and only a main session can start a subagent. */
function kindOf(body: string): Kind {
  const { tools = [] } = JSON.parse(body) as { tools?: readonly { name?: string }[] }
  if (tools.length === 0) return 'compaction'
  return tools.some((tool) => tool.name === SUBAGENT_TOOL_START) ? 'main' : 'subagent'
}

function eventStream({ item, inputTokens }: Reply): string {
  const usage = { input_tokens: inputTokens, output_tokens: 1, total_tokens: inputTokens + 1, input_tokens_details: { cached_tokens: 0 } }
  const events = [
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage } },
  ]
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

describeE2E('pi turn start header', () => {
  let agent: SpawnedAgent | null = null
  let agentDir = ''
  let received: Received[] = []
  /** What the main session's next requests are answered; a number fails one with that status. */
  let mainReplies: (Reply | number)[] = []

  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const kind = kindOf(Buffer.concat(chunks).toString('utf8'))
      const header = (name: string) => request.headersDistinct[name.toLowerCase()]?.join()
      received.push({
        provider: request.url?.split('/')[1] ?? '',
        kind,
        turnStartedAt: header(ROAM_TURN_STARTED_HEADER),
        piSessionId: header(ROAM_SESSION_HEADER),
      })
      const reply = kind === 'main' ? (mainReplies.shift() ?? says('Done')) : says('Done')
      if (typeof reply === 'number') {
        response.writeHead(reply, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'service unavailable' } }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(eventStream(reply))
    })
  })

  beforeEach(async () => {
    received = []
    agentDir = mkdtempSync(join(tmpdir(), AGENT_DIR_PREFIX))
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(SETTINGS), 'utf8')
    await new Promise<void>((resolve) => server.listen(0, LOOPBACK_HOST, resolve))
    const { port } = server.address() as AddressInfo
    const provider = (id: string) => ({
      baseUrl: `http://${LOOPBACK_HOST}:${port}/${id}`,
      apiKey: `$${KEY_ENV}`,
      api: 'openai-responses',
      models: [
        {
          id: MODEL_ID,
          name: 'Stand-in',
          reasoning: false,
          input: ['text'],
          contextWindow: CONTEXT_WINDOW,
          maxTokens: MAX_TOKENS,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    })
    agent = await createSpawnedAgent({
      hermeticHome: agentDir,
      env: {
        [ENV_PI_AGENT_DIR]: agentDir,
        [KEY_ENV]: FAKE_KEY,
        [ENV_PROVIDERS]: JSON.stringify({ [ROAM_PROVIDER_ID]: provider(ROAM_PROVIDER_ID), [OTHER_PROVIDER_ID]: provider(OTHER_PROVIDER_ID) }),
      },
    })
  }, E2E_SETUP_TIMEOUT_MS)

  afterEach(async () => {
    await agent?.stop()
    agent = null
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    rmSync(agentDir, { recursive: true, force: true })
  }, E2E_SETUP_TIMEOUT_MS)

  it(
    'carries one start through a turn, its subagent, retry and compaction, a later one next turn, and none outside a turn or to another provider',
    async () => {
      if (agent === null) throw new Error('e2e: the adapter never booted')
      const client = agent.agent
      const { sessionId } = await client.request(acp.methods.agent.session.new, { cwd: agent.workspace, mcpServers: [] })
      const pick = (provider: string) =>
        client.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: CONFIG_ID_MODEL, value: `${provider}/${MODEL_ID}` })
      const prompt = async (text: string): Promise<Received[]> => {
        received = []
        await client.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] })
        return received
      }
      await pick(ROAM_PROVIDER_ID)

      mainReplies = [
        calls(SUBAGENT_TOOL_START, { task: 'Count the files', title: 'Count the files' }),
        calls(SUBAGENT_TOOL_WAIT, {}),
        UNAVAILABLE_STATUS,
        says('Counted', FULL_INPUT_TOKENS),
      ]
      const before = Date.now()
      const first = await prompt('Delegate the count')
      expect(first.map(({ kind }) => kind).sort()).toEqual(['compaction', 'main', 'main', 'main', 'main', 'subagent'])
      const own = new Set(first.filter(({ kind }) => kind !== 'subagent').map(({ turnStartedAt }) => turnStartedAt))
      expect(own.size).toBe(1)
      const turnStartedAt = Number([...own][0])
      const inherited = Number(first.find(({ kind }) => kind === 'subagent')?.turnStartedAt)
      expect(inherited).toBeGreaterThanOrEqual(before)
      expect(turnStartedAt).toBeGreaterThanOrEqual(inherited)
      const sessions = (kinds: Kind[]) => new Set(first.filter(({ kind }) => kinds.includes(kind)).map(({ piSessionId }) => piSessionId))
      expect(sessions(['main', 'compaction'])).toEqual(new Set([sessionId]))
      expect(sessions(['subagent'])).not.toEqual(new Set([sessionId]))
      expect(sessions(['subagent'])).not.toEqual(new Set([undefined]))

      const second = await prompt('And again')
      expect(second.map(({ kind }) => kind)).toEqual(['main'])
      expect(Number(second[0]?.turnStartedAt)).toBeGreaterThan(turnStartedAt)

      // Pi summarizes the history and a split turn's start apart.
      const compaction = await prompt('/compact')
      expect(new Set(compaction.map(({ kind }) => kind))).toEqual(new Set(['compaction']))
      expect(new Set(compaction.map(({ turnStartedAt }) => turnStartedAt))).toEqual(new Set([undefined]))
      expect(new Set(compaction.map(({ piSessionId }) => piSessionId))).toEqual(new Set([sessionId]))

      await pick(OTHER_PROVIDER_ID)
      expect(await prompt('Once more')).toEqual([{ provider: OTHER_PROVIDER_ID, kind: 'main', turnStartedAt: undefined, piSessionId: undefined }])
    },
    E2E_SETUP_TIMEOUT_MS + E2E_TURN_TIMEOUT_MS,
  )
})
