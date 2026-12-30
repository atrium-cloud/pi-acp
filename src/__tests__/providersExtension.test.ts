import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ENV_PROVIDERS, ROAM_PROVIDER_ID, ROAM_SESSION_HEADER, ROAM_TURN_STARTED_HEADER, TURN_START_COMMAND } from '../constants.js'
import { materializeProvidersExtension } from '../session/providersExtension.js'

type Headers = Record<string, string | null>
type Context = { sessionManager: { getSessionId: () => string } }
type Handler = (event: Record<string, unknown>, ctx?: Context) => unknown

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
  const providers = new Map<string, { headers: Headers }>()
  const handlers = new Map<string, Handler>()
  const commands = new Map<string, (args: string) => Promise<void>>()
  factory({
    registerProvider: (id: string, config: { headers: Headers }) => providers.set(id, config),
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerCommand: (name: string, options: { handler: (args: string) => Promise<void> }) => commands.set(name, options.handler),
  })
  return {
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
