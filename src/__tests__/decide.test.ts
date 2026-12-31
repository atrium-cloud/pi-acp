import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AgentToolResult, ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DECIDE_DEFAULT_MODEL, DECIDE_IMAGE_MAX_BASE64_BYTES, DECIDE_IMAGE_TYPES, DECIDE_TOOL, DECIDE_USAGE_KIND, ENV_HIDE_PROVIDERS } from '../constants.js'
import registerDecideExtension from '../extensions/decide.js'

const SESSION_ID = 'sess-1'
const JEV = 'typesafe/jev-latest'
const USAGE = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } }
const QUESTIONS = {
  urgent: { type: 'bool', instructions: 'Is it urgent?' },
  queue: { type: 'choice', instructions: 'Which queue?', criteria: { billing: 'Money.', access: 'Signing in.' } },
}
const ANSWERS = {
  urgent: { type: 'bool', probability: 0.2 },
  queue: { type: 'choice', choice: 'access', probabilities: { billing: 0.1, access: 0.9 }, confidence: 0.8 },
}
const ANSWERED = { stopReason: 'stop', answers: ANSWERS, usage: USAGE, responseModel: 'qwen4-35b-a3b' }

interface Asked {
  readonly model: { provider: string; id: string }
  readonly context: { state: unknown; questions: unknown; images?: { data: string; mimeType: string }[] }
  readonly options: { sessionId?: string }
}

let cwd: string

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'pi-acp-decide-'))
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(cwd, { recursive: true, force: true })
})

/** A session whose Pi has `available` decision models, each answering with `result`. */
async function startSession(available: string[], result: object = ANSWERED) {
  const asked: Asked[] = []
  const usage: unknown[] = []
  let start: ((event: unknown, ctx: unknown) => Promise<void>) | undefined
  let tool: ToolDefinition | undefined
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => SESSION_ID },
    modelRegistry: {
      getAvailableOfType: async () => available.map((value) => ({ provider: value.split('/')[0], id: value.split('/')[1] })),
      classify: async (model: Asked['model'], context: Asked['context'], options: Asked['options']) => {
        asked.push({ model, context, options })
        return result
      },
    },
  } as unknown as ExtensionToolContext
  registerDecideExtension({
    on: (_event: string, handler: typeof start) => (start = handler),
    registerTool: (registered: ToolDefinition) => (tool = registered),
    appendUsage: (record: unknown) => usage.push(record),
  } as unknown as ExtensionAPI)
  await start?.({ type: 'session_start', reason: 'startup' }, ctx)
  return {
    asked,
    usage,
    tool: () => tool,
    decide: async (params: object): Promise<AgentToolResult<unknown>> => {
      if (tool === undefined) throw new Error('no decide tool')
      return tool.execute('call-1', params as never, undefined, undefined, ctx)
    },
  }
}

/** A BMP of noise, which compresses to well over the image limit. */
function noiseBitmap(side: number): Buffer {
  const headerBytes = 54
  const pixels = side * side * 3
  const file = Buffer.alloc(headerBytes + pixels)
  file.write('BM', 0, 'latin1')
  file.writeUInt32LE(file.length, 2)
  file.writeUInt32LE(headerBytes, 10)
  file.writeUInt32LE(40, 14)
  file.writeInt32LE(side, 18)
  file.writeInt32LE(side, 22)
  file.writeUInt16LE(1, 26)
  file.writeUInt16LE(24, 28)
  file.writeUInt32LE(pixels, 34)
  let noise = 1
  for (let index = headerBytes; index < file.length; index++) {
    noise = (noise * 48_271) % 2_147_483_647
    file[index] = noise & 0xff
  }
  return file
}

describe('the decide tool', () => {
  it('is offered only while Pi has a decision model from a provider that is not hidden', async () => {
    expect((await startSession([])).tool()).toBeUndefined()
    vi.stubEnv(ENV_HIDE_PROVIDERS, 'typesafe')
    expect((await startSession([JEV])).tool()).toBeUndefined()
    expect((await startSession([JEV, DECIDE_DEFAULT_MODEL])).tool()?.parameters).toMatchObject({ properties: { model: { enum: [DECIDE_DEFAULT_MODEL] } } })
  })

  it('asks Roam Decide unless another model is named, and gives plain answers with the cost and the model that answered', async () => {
    const session = await startSession([JEV, DECIDE_DEFAULT_MODEL])
    expect(await session.decide({ state: { ticket: 'Lost phone' }, questions: QUESTIONS })).toEqual({
      content: [{ type: 'text', text: '{"urgent":false,"queue":"access"}' }],
      details: { model: DECIDE_DEFAULT_MODEL, answeredBy: 'qwen4-35b-a3b', answers: ANSWERS },
    })
    expect(session.usage).toEqual([{ kind: DECIDE_USAGE_KIND, provider: 'roam', model: 'qwen4-35b-a3b', usage: USAGE }])
    await session.decide({ state: {}, questions: QUESTIONS, model: JEV })
    expect(session.asked.map(({ model }) => `${model.provider}/${model.id}`)).toEqual([DECIDE_DEFAULT_MODEL, JEV])
    expect(session.asked[0]).toMatchObject({
      context: { state: { ticket: 'Lost phone' }, questions: { ...QUESTIONS, urgent: { ...QUESTIONS.urgent, criteria: { true: 'Yes.', false: 'No.' } } } },
      options: { sessionId: SESSION_ID },
    })
  })

  it('asks the first model there is without Roam Decide', async () => {
    const session = await startSession([JEV])
    await session.decide({ state: {}, questions: QUESTIONS })
    expect(session.asked[0]?.model).toEqual({ provider: 'typesafe', id: 'jev-latest' })
  })

  it('tells the agent why a decision failed, and keeps what it cost', async () => {
    const session = await startSession([DECIDE_DEFAULT_MODEL], { stopReason: 'error', errorMessage: 'status 429: usage exhausted', answers: {}, usage: USAGE })
    expect(await session.decide({ state: {}, questions: QUESTIONS })).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: `${DECIDE_TOOL}: ${DECIDE_DEFAULT_MODEL}: status 429: usage exhausted` }],
    })
    expect(session.usage).toEqual([{ kind: DECIDE_USAGE_KIND, provider: 'roam', model: 'decide', usage: USAGE }])
    await expect(session.decide({ state: {}, questions: { queue: { type: 'choice', instructions: 'Which?' } } })).rejects.toThrow('needs its options in criteria')
  })

  it('reads images by path, converting and shrinking one the model could not take, and refuses other files', async () => {
    writeFileSync(join(cwd, 'screen.bmp'), noiseBitmap(900))
    writeFileSync(join(cwd, 'notes.txt'), 'not an image')
    const session = await startSession([DECIDE_DEFAULT_MODEL])
    await session.decide({ state: {}, questions: QUESTIONS, images: ['screen.bmp'] })
    const [image] = session.asked[0]?.context.images ?? []
    expect(DECIDE_IMAGE_TYPES).toContain(image?.mimeType)
    expect(image?.data.length).toBeGreaterThan(0)
    expect(image?.data.length).toBeLessThanOrEqual(DECIDE_IMAGE_MAX_BASE64_BYTES)
    await expect(session.decide({ state: {}, questions: QUESTIONS, images: ['notes.txt'] })).rejects.toThrow('is not an image it can read')
  }, 30_000)
})
