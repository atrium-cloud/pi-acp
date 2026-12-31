import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProviderConfig } from '@earendil-works/pi-coding-agent'

import {
  ENV_PROVIDERS,
  ROAM_DECISIONS_API,
  ROAM_PROVIDER_ID,
  ROAM_SESSION_HEADER,
  ROAM_TURN_STARTED_HEADER,
  TURN_START_COMMAND,
} from '../constants.js'
import { materializeProvidersExtension } from '../session/providersExtension.js'

type Headers = Record<string, string | null>
type Context = { sessionManager: { getSessionId: () => string } }
type Handler = (event: Record<string, unknown>, ctx?: Context) => unknown
type Classify = NonNullable<NonNullable<ProviderConfig['classifiers']>[string]>['classify']

const OTHER_PROVIDER_ID = 'gateway'
const VIRTUAL_MODEL = 'flash'
const PICKED_MODEL = 'glm-5.3-flash'
const PROVIDER_CONFIG = {
  baseUrl: 'https://models.example.com/v1',
  headers: { 'X-Client': 'test' },
  models: [
    { id: VIRTUAL_MODEL, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 } },
    { id: PICKED_MODEL, cost: { input: 2, output: 8, cacheRead: 1, cacheWrite: 0 } },
  ],
}
const USAGE = { input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 0, cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0, total: 3 } }
const TURN_START = 1_766_700_000_000
const MAIN_TURN_START = TURN_START - 60_000
const SESSION_ID = 'sess-1'
const FORK_ID = 'sess-2'
const DECISION_MODEL = {
  type: 'classifier' as const,
  id: 'decide',
  name: 'Roam Decide',
  api: ROAM_DECISIONS_API,
  provider: ROAM_PROVIDER_ID,
  baseUrl: PROVIDER_CONFIG.baseUrl,
  input: ['text' as const, 'image' as const],
  contextWindow: 256_000,
  cost: { input: 0.5, output: 1, cacheRead: 0.1, cacheWrite: 0 },
}
const FAKE_KEY = 'not-a-real-key'
const QUESTIONS = {
  urgent: { type: 'bool' as const, instructions: 'Is it urgent?', criteria: { true: 'Blocks work.', false: 'Can wait.' } },
  queue: { type: 'choice' as const, instructions: 'Which queue?', criteria: { billing: 'Money.', access: 'Signing in.' } },
}
const DECISION = {
  id: 'request-1',
  object: 'decision',
  model: PICKED_MODEL,
  effort: 'low',
  attempts: 1,
  answers: { urgent: false, queue: 'access' },
  usage: { input_tokens: 1_000_000, cached_tokens: 400_000, output_tokens: 500_000 },
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

/** Loads the shipped source from its real file, the way Pi does, at `TURN_START`. */
async function load() {
  vi.stubEnv(ENV_PROVIDERS, JSON.stringify({ [ROAM_PROVIDER_ID]: PROVIDER_CONFIG, [OTHER_PROVIDER_ID]: PROVIDER_CONFIG }))
  const { default: factory } = (await import(/* @vite-ignore */ pathToFileURL(materializeProvidersExtension()).href)) as {
    default: (pi: unknown) => void
  }
  vi.useFakeTimers({ now: TURN_START })
  const providers = new Map<string, { headers: Headers; classifiers?: Record<string, { classify: Classify }> }>()
  const handlers = new Map<string, Handler>()
  const commands = new Map<string, (args: string) => Promise<void>>()
  factory({
    registerProvider: (id: string, config: { headers: Headers; classifiers?: Record<string, { classify: Classify }> }) => providers.set(id, config),
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerCommand: (name: string, options: { handler: (args: string) => Promise<void> }) => commands.set(name, options.handler),
  })
  return {
    /** Classifies as Pi does, with the provider's headers, against a relay that answers with `respond`. */
    classify: async (respond: (request: Request) => Promise<Response>, context: Parameters<Classify>[1], signal?: AbortSignal) => {
      const roam = providers.get(ROAM_PROVIDER_ID)
      const classify = roam?.classifiers?.[ROAM_DECISIONS_API]?.classify
      if (roam === undefined || classify === undefined) throw new Error('no Roam classifier')
      return classify(DECISION_MODEL, context, {
        apiKey: FAKE_KEY,
        headers: { ...roam.headers, 'X-Dropped': null },
        sessionId: SESSION_ID,
        fetch: (url, init) => respond(new Request(url as string, init)),
        ...(signal === undefined ? {} : { signal }),
      })
    },
    fire: (event: string, reason?: string) => handlers.get(event)?.({ ...(reason === undefined ? {} : { reason }) }),
    /** A response that names a model and never becomes a message, as one that warms the cache. */
    answered: (named: string) =>
      handlers.get('provider_stream_event')?.({ provider: ROAM_PROVIDER_ID, model: VIRTUAL_MODEL, data: { type: 'response.created', response: { model: named } } }),
    /** What becomes of a message whose response named `named`, or nothing, undefined when it stays as it was. */
    ended: (provider: string, named: string | null, model = VIRTUAL_MODEL) => {
      if (named !== null) handlers.get('provider_stream_event')?.({ provider, model, data: { type: 'response.created', response: { model: named } } })
      handlers.get('provider_stream_event')?.({ provider, model, data: { type: 'response.output_text.delta', delta: 'hi' } })
      return handlers.get('message_end')?.({ message: { role: 'assistant', provider, model, usage: USAGE } })
    },
    inherit: (startedAt: number) => commands.get(TURN_START_COMMAND)?.(String(startedAt)),
    /** The headers a request to the provider goes out with. */
    sent: (id: string, sessionId = SESSION_ID): Headers => {
      const headers = { ...providers.get(id)?.headers }
      handlers.get('before_provider_headers')?.({ headers }, { sessionManager: { getSessionId: () => sessionId } })
      return headers
    },
  }
}

describe('the providers extension source', () => {
  it("dates every Roam request of a turn by the turn's start, a compaction ahead of the run included, and no other provider's", async () => {
    const pi = await load()
    pi.fire('session_before_compact', 'threshold')
    vi.advanceTimersByTime(5_000)
    pi.fire('agent_start')
    expect(pi.sent(ROAM_PROVIDER_ID)).toEqual({
      ...PROVIDER_CONFIG.headers,
      [ROAM_TURN_STARTED_HEADER]: String(TURN_START),
      [ROAM_SESSION_HEADER]: SESSION_ID,
    })
    expect(pi.sent(OTHER_PROVIDER_ID)).toEqual(PROVIDER_CONFIG.headers)

    pi.fire('agent_settled')
    pi.fire('session_before_compact', 'manual')
    expect(pi.sent(ROAM_PROVIDER_ID)[ROAM_TURN_STARTED_HEADER]).toBeNull()
    pi.fire('agent_start')
    expect(pi.sent(ROAM_PROVIDER_ID)[ROAM_TURN_STARTED_HEADER]).toBe(String(TURN_START + 5_000))
  })

  it('names the session Pi is in at each Roam request, outside a turn too', async () => {
    const pi = await load()
    expect(pi.sent(ROAM_PROVIDER_ID)[ROAM_SESSION_HEADER]).toBe(SESSION_ID)
    expect(pi.sent(ROAM_PROVIDER_ID, FORK_ID)[ROAM_SESSION_HEADER]).toBe(FORK_ID)
  })

  it('gives a message the Roam model that answered and its prices, and leaves every other message alone', async () => {
    const pi = await load()
    expect(pi.ended(ROAM_PROVIDER_ID, PICKED_MODEL)).toEqual({
      message: {
        role: 'assistant',
        provider: ROAM_PROVIDER_ID,
        model: VIRTUAL_MODEL,
        responseModel: PICKED_MODEL,
        usage: { ...USAGE, cost: { input: 2, output: 4, cacheRead: 2, cacheWrite: 0, total: 8 } },
      },
    })
    expect(pi.ended(ROAM_PROVIDER_ID, 'vendor/unlisted-name')).toBeUndefined()
    expect(pi.ended(ROAM_PROVIDER_ID, PICKED_MODEL, PICKED_MODEL)).toBeUndefined()
    expect(pi.ended(OTHER_PROVIDER_ID, PICKED_MODEL)).toBeUndefined()
  })

  it('leaves the name of a response without a message out of the next message', async () => {
    const pi = await load()
    for (const [named, model] of [['vendor/unlisted-name', PICKED_MODEL], [null, VIRTUAL_MODEL]] as const) {
      pi.answered(PICKED_MODEL)
      pi.sent(ROAM_PROVIDER_ID)
      expect(pi.ended(ROAM_PROVIDER_ID, named, model)).toBeUndefined()
    }
  })

  it("asks Roam's decisions route with the session's key and gives Pi its answers, at the prices of the model that answered", async () => {
    const pi = await load()
    let asked: Request | undefined
    const result = await pi.classify(
      async (request) => {
        asked = request
        return Response.json(DECISION)
      },
      { state: { ticket: 'I lost my phone' }, questions: QUESTIONS, images: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }] },
    )
    expect(asked?.url).toBe(`${PROVIDER_CONFIG.baseUrl}/decisions`)
    expect(asked?.headers.get('authorization')).toBe(`Bearer ${FAKE_KEY}`)
    expect(asked?.headers.get(ROAM_SESSION_HEADER)).toBe(SESSION_ID)
    expect(asked?.headers.get('x-client')).toBe('test')
    expect(asked?.headers.has('x-dropped')).toBe(false)
    expect(await asked?.json()).toEqual({ model: 'decide', state: { ticket: 'I lost my phone' }, questions: QUESTIONS, images: ['aW1hZ2U='] })
    expect(result).toEqual({
      api: ROAM_DECISIONS_API,
      provider: ROAM_PROVIDER_ID,
      model: 'decide',
      responseModel: PICKED_MODEL,
      responseId: 'request-1',
      stopReason: 'stop',
      timestamp: TURN_START,
      answers: {
        urgent: { type: 'bool', probability: 0 },
        queue: { type: 'choice', choice: 'access', probabilities: { billing: 0, access: 1 }, confidence: 1 },
      },
      usage: {
        input: 600_000,
        output: 500_000,
        cacheRead: 400_000,
        cacheWrite: 0,
        totalTokens: 1_500_000,
        cost: { input: 1.2, output: 4, cacheRead: 0.4, cacheWrite: 0, total: 5.6000000000000005 },
      },
    })
  })

  it('reports a decision Roam refuses, one it cannot read, a score question and an aborted call as failed results', async () => {
    const pi = await load()
    const context = { state: {}, questions: QUESTIONS }
    const refusal = { error: { type: 'invalid_request_error', code: 'roam_invalid_request', message: 'queue needs two options', request_id: 'r' } }
    expect(await pi.classify(async () => Response.json(refusal, { status: 400 }), context)).toMatchObject({
      stopReason: 'error',
      answers: {},
      errorMessage: 'Roam decision failed: status 400: queue needs two options',
    })
    expect(await pi.classify(async () => new Response('<html>', { status: 502 }), context)).toMatchObject({
      stopReason: 'error',
      errorMessage: 'Roam decision failed: status 502: the response names no reason',
    })

    const scored = { state: {}, questions: { quality: { type: 'score' as const, instructions: 'How good?', criteria: ['Bad', 'Good'] } } }
    const unreachable = () => Promise.reject(new Error('no request expected'))
    expect(await pi.classify(unreachable, scored)).toMatchObject({
      stopReason: 'error',
      errorMessage: 'Roam decision failed: question "quality" is a score, and Roam answers bool and choice',
    })

    const aborted = AbortSignal.abort()
    expect(await pi.classify(() => Promise.reject(aborted.reason), context, aborted)).toMatchObject({ stopReason: 'aborted', answers: {} })
  })

  it('dates a subagent by the start it was given, a run its own background process starts included', async () => {
    const pi = await load()
    await pi.inherit(MAIN_TURN_START)
    for (let run = 0; run < 2; run++) {
      pi.fire('agent_start')
      expect(pi.sent(ROAM_PROVIDER_ID)[ROAM_TURN_STARTED_HEADER]).toBe(String(MAIN_TURN_START))
      pi.fire('agent_settled')
    }
  })
})
