import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ENV_PROVIDERS, ROAM_PROVIDER_ID, ROAM_SESSION_HEADER, ROAM_TURN_STARTED_HEADER, TURN_START_COMMAND } from '../constants.js'
import { materializeProvidersExtension } from '../session/providersExtension.js'

type Headers = Record<string, string | null>
type Context = { sessionManager: { getSessionId: () => string } }
type Handler = (event: { reason?: string; headers?: Headers }, ctx?: Context) => void

const OTHER_PROVIDER_ID = 'gateway'
const PROVIDER_CONFIG = { baseUrl: 'https://models.example.com/v1', headers: { 'X-Client': 'test' } }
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
