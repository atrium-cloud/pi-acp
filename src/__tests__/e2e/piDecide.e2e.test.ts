/**
 * Live-Pi decide tool: the agent's call reaches Roam's decisions route with the
 * session's key and headers, and the answers come back to the agent.
 *
 * Hermetic: a loopback stand-in plays Roam, which `PI_ACP_PROVIDERS` declares with
 * an obviously fake key. Skipped unless RUN_PI_E2E=true (see e2eGate.ts).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { CONFIG_ID_MODEL, DECIDE_TOOL, ENV_PI_AGENT_DIR, ENV_PROVIDERS, ROAM_DECISIONS_API, ROAM_PROVIDER_ID, ROAM_SESSION_HEADER } from '../../constants.js'
import { describeE2E, E2E_SETUP_TIMEOUT_MS, E2E_TURN_TIMEOUT_MS } from './e2eGate.js'
import { createSpawnedAgent, type SpawnedAgent } from './spawnedAgentFixture.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const MODEL_ID = 'stand-in'
const DECISION_MODEL_ID = 'decide'
const KEY_ENV = 'PI_ACP_E2E_STAND_IN_KEY'
const FAKE_KEY = 'pi-acp-e2e-not-a-real-key'
const LOOPBACK_HOST = '127.0.0.1'
const CHOICES_HEADER = 'Roam-Model-Choices'
const CHOICES = 'qwen4-35b-a3b,deepseek-v4.1-flash-eco'
/** The smallest PNG: one pixel. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const DECISION_COST = { input: 1_000, output: 1_000, cacheRead: 0, cacheWrite: 0 }
/** 110 tokens at `DECISION_COST`. */
const DECISION_DOLLARS = 0.11
const CRITERIA = { billing: 'Money.', access: 'Signing in.' }
const ARGUMENTS = {
  state: { ticket: 'I lost my phone' },
  questions: { queue: { type: 'choice', instructions: 'Which queue?', criteria: CRITERIA } },
  images: ['pixel.png'],
}
const DECISION = {
  id: 'request-1',
  object: 'decision',
  model: 'qwen4-35b-a3b',
  effort: 'none',
  attempts: 1,
  answers: { queue: 'access' },
  usage: { input_tokens: 100, cached_tokens: 0, output_tokens: 10 },
}

interface Received {
  readonly path: string
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: Record<string, unknown>
}

function eventStream(item: Record<string, unknown>): string {
  const usage = { input_tokens: 100, output_tokens: 1, total_tokens: 101, input_tokens_details: { cached_tokens: 0 } }
  const events = [
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage } },
  ]
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

const CALL = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: DECIDE_TOOL, arguments: JSON.stringify(ARGUMENTS), status: 'completed' }
const DONE = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done', annotations: [] }] }

describeE2E('pi decide tool', () => {
  let agent: SpawnedAgent | null = null
  let agentDir = ''
  let received: Received[] = []

  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const path = request.url ?? ''
      received.push({ path, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> })
      if (path === '/v1/decisions') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(DECISION))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(eventStream(received.length === 1 ? CALL : DONE))
    })
  })

  beforeEach(async () => {
    received = []
    agentDir = mkdtempSync(join(tmpdir(), 'pi-acp-e2e-agent-'))
    await new Promise<void>((resolve) => server.listen(0, LOOPBACK_HOST, resolve))
    const { port } = server.address() as AddressInfo
    const roam = {
      baseUrl: `http://${LOOPBACK_HOST}:${port}/v1`,
      apiKey: `$${KEY_ENV}`,
      api: 'openai-responses',
      models: [
        { id: MODEL_ID, name: 'Stand-in', reasoning: false, input: ['text'], contextWindow: 100_000, maxTokens: 4_096, cost: NO_COST },
        {
          type: 'classifier',
          id: DECISION_MODEL_ID,
          name: 'Roam Decide',
          api: ROAM_DECISIONS_API,
          input: ['text', 'image'],
          contextWindow: 256_000,
          cost: DECISION_COST,
          headers: { [CHOICES_HEADER]: CHOICES },
        },
      ],
    }
    agent = await createSpawnedAgent({
      hermeticHome: agentDir,
      env: { [ENV_PI_AGENT_DIR]: agentDir, [KEY_ENV]: FAKE_KEY, [ENV_PROVIDERS]: JSON.stringify({ [ROAM_PROVIDER_ID]: roam }) },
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
    "asks Roam with the session's key, session and model order, and hands the agent the answers",
    async () => {
      if (agent === null) throw new Error('e2e: the adapter never booted')
      writeFileSync(join(agent.workspace, 'pixel.png'), Buffer.from(PIXEL, 'base64'))
      const { sessionId, configOptions } = await agent.agent.request(acp.methods.agent.session.new, { cwd: agent.workspace, mcpServers: [] })
      expect(JSON.stringify(configOptions)).not.toContain(`${ROAM_PROVIDER_ID}/${DECISION_MODEL_ID}`)
      await agent.agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: CONFIG_ID_MODEL, value: `${ROAM_PROVIDER_ID}/${MODEL_ID}` })
      await agent.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: 'Sort the ticket' }] })

      expect(received.map(({ path }) => path)).toEqual(['/v1/responses', '/v1/decisions', '/v1/responses'])
      const [first, decision, last] = received
      expect(JSON.stringify(first?.body['tools'])).toContain(`"${DECIDE_TOOL}"`)
      expect(decision?.headers).toMatchObject({
        authorization: `Bearer ${FAKE_KEY}`,
        [ROAM_SESSION_HEADER.toLowerCase()]: sessionId,
        [CHOICES_HEADER.toLowerCase()]: CHOICES,
      })
      expect(decision?.body).toEqual({ model: DECISION_MODEL_ID, state: ARGUMENTS.state, questions: ARGUMENTS.questions, images: [PIXEL] })
      const usage = await agent.waitForUpdate(sessionId, ({ sessionUpdate }) => sessionUpdate === 'usage_update', E2E_TURN_TIMEOUT_MS)
      expect(usage).toMatchObject({ cost: { amount: expect.closeTo(DECISION_DOLLARS) } })
      expect(JSON.stringify(last?.body['input'])).toContain(JSON.stringify(JSON.stringify(DECISION.answers)))
    },
    E2E_SETUP_TIMEOUT_MS + E2E_TURN_TIMEOUT_MS,
  )
})
