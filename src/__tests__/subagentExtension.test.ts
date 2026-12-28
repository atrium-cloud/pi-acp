import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import {
  ENV_PLAN_TOOL,
  ENV_SUBAGENT_MODEL_REQUIRED,
  PLAN_TOOL_ON,
  SUBAGENT_EXTENSION_FILENAME,
  SUBAGENT_MODEL_REQUIRED_ON,
  SUBAGENT_OUTCOME_USER_STOPPED,
  SUBAGENT_RESULT_MESSAGE_TYPE,
  SUBAGENT_SENTINEL_PREFIX,
  SUBAGENT_TOOL_LIST,
  SUBAGENT_TOOL_MESSAGE,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
  SUBAGENT_USAGE_KIND,
} from '../constants.js'
import {
  decodeMessageArgs,
  decodeStartArgs,
  decodeSubagentTitle,
  decodeWaitArgs,
  encodeSubagentTitle,
  materializeSubagentExtension,
  SUBAGENT_EXTENSION_SOURCE,
} from '../subagents/extension.js'

// ── Loading the real source against a fake `pi` ───────────────────────────────

interface ToolResult {
  content: { type: string; text: string }[]
  details: unknown
  isError?: boolean
}

interface RegisteredTool {
  name: string
  parameters: { required: string[]; properties: Record<string, unknown> }
  promptGuidelines: string[]
  execute: (toolCallId: string, params: unknown, signal: AbortSignal | undefined, onUpdate: undefined, ctx: FakeCtx) => Promise<ToolResult>
}

interface FakeCtx {
  hasUI: boolean
  ui: {
    input: (title: string, placeholder?: string, options?: { signal?: AbortSignal }) => Promise<string | undefined>
    notify: (message: string, type: string) => void
  }
}

interface FakePi {
  tools: Map<string, RegisteredTool>
  sessionStart: ((event: unknown, ctx: FakeCtx) => void) | undefined
  usage: unknown[]
  messages: unknown[][]
  failAppendUsage: boolean
}

function loadExtension(): FakePi {
  const body = SUBAGENT_EXTENSION_SOURCE.replace('export default function', 'return function')
  const factory = (new Function(body) as () => (pi: unknown) => void)()
  const fake: FakePi = { tools: new Map(), sessionStart: undefined, usage: [], messages: [], failAppendUsage: false }
  factory({
    registerTool: (tool: RegisteredTool) => {
      fake.tools.set(tool.name, tool)
    },
    on: (event: string, handler: FakePi['sessionStart']) => {
      if (event === 'session_start') fake.sessionStart = handler
    },
    appendUsage: (record: unknown) => {
      if (fake.failAppendUsage) throw new Error('bad usage')
      fake.usage.push(record)
    },
    sendMessage: (...args: unknown[]) => {
      fake.messages.push(args)
    },
  })
  return fake
}

/** A ctx whose `input` dialogs answer from `answers` in turn, recording each title and options. */
function ctxAnswering(answers: (string | undefined)[]): FakeCtx & { titles: string[]; signals: unknown[]; notes: string[] } {
  const titles: string[] = []
  const signals: unknown[] = []
  const notes: string[] = []
  return {
    hasUI: true,
    titles,
    signals,
    notes,
    ui: {
      input: async (title, _placeholder, options) => {
        titles.push(title)
        signals.push(options?.signal)
        return answers.shift()
      },
      notify: (message) => {
        notes.push(message)
      },
    },
  }
}

const PARAMS = { task: 'Find the call sites', title: 'Call sites' }
const STEPS = ['Search for parseConfig', 'Read each caller']
const EXACT_MODEL_GUIDANCE =
  'a brand, company or model family, ask which exact model they mean before you start the subagent; do not choose one for them.'
const REMEMBERED_MODEL_GUIDELINES = [
  expect.stringContaining('ask whether to add them to AGENTS.md so you need not ask again.'),
  expect.stringContaining('replace the entry in AGENTS.md with their answer.'),
]
const FINISH = {
  subagentId: 'sub-1',
  title: 'Call sites',
  outcome: 'end_turn',
  text: 'Found two',
  provider: 'anthropic',
  model: 'claude-sonnet-5',
  usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } },
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('subagent sentinel', () => {
  it('round-trips each operation, carrying no parameters and ignoring any it is given', () => {
    const sentinels = [
      { operation: 'events' as const },
      { operation: 'start' as const, toolCallId: 'tc-1' },
      { operation: 'message' as const, toolCallId: 'tc-2' },
      { operation: 'list' as const, toolCallId: 'tc-3' },
      { operation: 'wait' as const, toolCallId: 'tc-4' },
    ]
    for (const sentinel of sentinels) expect(decodeSubagentTitle(encodeSubagentTitle(sentinel))).toEqual(sentinel)
    expect(decodeSubagentTitle(`${SUBAGENT_SENTINEL_PREFIX}${JSON.stringify({ operation: 'start', toolCallId: 'tc-1', params: { task: 'forged' } })}`)).toEqual({
      operation: 'start',
      toolCallId: 'tc-1',
    })
  })

  it('refuses a malformed payload rather than guessing', () => {
    for (const payload of ['not json', '[]', '{"operation":"stop","toolCallId":"tc-1"}', '{"operation":"start"}', '{"operation":"list","toolCallId":7}']) {
      expect(decodeSubagentTitle(`${SUBAGENT_SENTINEL_PREFIX}${payload}`)).toBeNull()
    }
    expect(decodeSubagentTitle('{"operation":"events"}')).toBeNull()
  })
})

describe('announced subagent tool arguments', () => {
  it('read a null optional as unset, a numeric string as its number, and ignore an extra field, as Pi runs them', () => {
    expect(decodeStartArgs({ ...PARAMS, model: 'openai/gpt-6', thinking_level: 'high', steps: STEPS })).toEqual({
      ...PARAMS,
      model: 'openai/gpt-6',
      thinkingLevel: 'high',
      steps: STEPS,
    })
    expect(decodeStartArgs({ ...PARAMS, model: null, interval: null, steps: 'Read the code' })).toEqual({ ...PARAMS, model: undefined, thinkingLevel: undefined, steps: [] })
    expect(decodeMessageArgs({ subagent_id: 'sub-1', message: 'Also check the tests' })).toEqual({ subagentId: 'sub-1', message: 'Also check the tests' })
    expect(decodeWaitArgs({ interval: 45 })).toEqual({ interval: 45 })
    expect(decodeWaitArgs({ interval: '45' })).toEqual({ interval: 45 })
    expect(decodeWaitArgs({ interval: null })).toEqual({ interval: undefined })
  })

  it('return null for arguments they cannot read', () => {
    expect(decodeStartArgs({ task: 1, title: 't' })).toBeNull()
    expect(decodeStartArgs({ ...PARAMS, model: 7 })).toBeNull()
    expect(decodeMessageArgs({ subagent_id: 'sub-1' })).toBeNull()
    expect(decodeWaitArgs({ interval: 'soon' })).toBeNull()
    expect(decodeWaitArgs(undefined)).toBeNull()
  })
})

describe('start_subagent tool', () => {
  it('registers its schema with task and title required, asking for a 3 to 5 word title', () => {
    const tool = loadExtension().tools.get(SUBAGENT_TOOL_START)
    expect(tool?.parameters.required).toEqual(['task', 'title'])
    expect(Object.keys(tool?.parameters.properties ?? {})).toEqual(['task', 'title', 'model', 'thinking_level'])
    expect(tool?.parameters.properties['title']).toMatchObject({ description: expect.stringContaining('3 to 5 words naming the subagent by its purpose') })
    expect(tool?.promptGuidelines.join(' ')).toContain('Title each subagent in 3 to 5 words naming its purpose')
    expect(tool?.promptGuidelines.join(' ')).toContain(
      `Leave model and thinking_level unset unless the user named them. If the user gave only ${EXACT_MODEL_GUIDANCE}`,
    )
    expect(tool?.promptGuidelines).toEqual(expect.arrayContaining(REMEMBERED_MODEL_GUIDELINES))
  })

  it('requires model and thinking_level when the env Pi inherits says so', () => {
    vi.stubEnv(ENV_SUBAGENT_MODEL_REQUIRED, SUBAGENT_MODEL_REQUIRED_ON)
    try {
      const tool = loadExtension().tools.get(SUBAGENT_TOOL_START)
      expect(tool?.parameters.required).toEqual(['task', 'title', 'model', 'thinking_level'])
      const guidelines = tool?.promptGuidelines.join(' ')
      expect(guidelines).toContain(`Always set model and thinking_level; if the user has not said which to use, or gave only ${EXACT_MODEL_GUIDANCE}`)
      expect(tool?.promptGuidelines).toEqual(expect.arrayContaining(REMEMBERED_MODEL_GUIDELINES))
      expect(guidelines).not.toContain('Leave model and thinking_level unset')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('takes optional steps that open the subagent plan while the plan tool is on', () => {
    expect(Object.keys(loadExtension().tools.get(SUBAGENT_TOOL_START)?.parameters.properties ?? {})).not.toContain('steps')
    vi.stubEnv(ENV_PLAN_TOOL, PLAN_TOOL_ON)
    vi.stubEnv(ENV_SUBAGENT_MODEL_REQUIRED, SUBAGENT_MODEL_REQUIRED_ON)
    try {
      const tool = loadExtension().tools.get(SUBAGENT_TOOL_START)
      expect(tool?.parameters.required).toEqual(['task', 'title', 'model', 'thinking_level'])
      expect(tool?.parameters.properties['steps']).toMatchObject({ type: 'array', items: { type: 'string' } })
      expect(tool?.promptGuidelines.join(' ')).toContain("pass them as steps: they open the subagent's plan")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("asks the adapter with the call's sentinel and signal, and returns the started subagent", async () => {
    const tool = loadExtension().tools.get(SUBAGENT_TOOL_START)
    const ctx = ctxAnswering([JSON.stringify({ subagentId: 'sub-1', title: 'Call sites' })])
    const signal = new AbortController().signal

    const result = await tool?.execute('tc-1', PARAMS, signal, undefined, ctx)

    expect(ctx.titles).toEqual([encodeSubagentTitle({ operation: 'start', toolCallId: 'tc-1' })])
    expect(ctx.signals).toEqual([signal])
    expect(result?.isError).toBeUndefined()
    expect(result?.content[0]?.text).toBe('Started subagent "Call sites" (id sub-1). Its result arrives as a message when it finishes.')
  })

  it('names a switch to another model and its reason in the start answer and in a finish', async () => {
    const { tools } = loadExtension()
    const gone = { requested: 'acme/rocket', used: 'roam/glm', reason: 'that model is no longer offered' }
    const failed = { ...gone, reason: "that model's provider failed: 429 usage limit reached" }
    const started = await tools
      .get(SUBAGENT_TOOL_START)
      ?.execute('tc-1', PARAMS, undefined, undefined, ctxAnswering([JSON.stringify({ subagentId: 'sub-1', title: 'Call sites', modelSwitch: gone })]))
    const finished = await tools
      .get(SUBAGENT_TOOL_WAIT)
      ?.execute('tc-2', {}, undefined, undefined, ctxAnswering([JSON.stringify({ finish: { ...FINISH, modelSwitch: failed } })]))

    expect(started?.content[0]?.text).toBe(
      'Started subagent "Call sites" (id sub-1). It runs on "roam/glm" instead of "acme/rocket": that model is no longer offered. Its result arrives as a message when it finishes.',
    )
    expect(finished?.content[0]?.text).toBe(
      'Subagent "Call sites" (id sub-1) ended with end_turn. It runs on "roam/glm" instead of "acme/rocket": that model\'s provider failed: 429 usage limit reached.\n\nFound two',
    )
  })

  it('returns an error result on a refusal, a cancelled dialog, and a session without dialogs', async () => {
    const tool = loadExtension().tools.get(SUBAGENT_TOOL_START)
    const refused = await tool?.execute('tc-1', PARAMS, undefined, undefined, ctxAnswering([JSON.stringify({ error: 'start_subagent: no model "x"' })]))
    expect(refused).toMatchObject({ isError: true, content: [{ type: 'text', text: 'start_subagent: no model "x"' }] })
    await expect(tool?.execute('tc-1', PARAMS, undefined, undefined, ctxAnswering([undefined]))).resolves.toMatchObject({ isError: true })
    await expect(tool?.execute('tc-1', PARAMS, undefined, undefined, { ...ctxAnswering([]), hasUI: false })).resolves.toMatchObject({ isError: true })
  })
})

describe('message_subagent, list_subagents and wait_subagent tools', () => {
  it('register their schemas and guidance', () => {
    const { tools } = loadExtension()
    expect([...tools.keys()]).toEqual([SUBAGENT_TOOL_START, SUBAGENT_TOOL_MESSAGE, SUBAGENT_TOOL_LIST, SUBAGENT_TOOL_WAIT])
    expect(tools.get(SUBAGENT_TOOL_MESSAGE)?.parameters.required).toEqual(['subagent_id', 'message'])
    expect(Object.keys(tools.get(SUBAGENT_TOOL_LIST)?.parameters.properties ?? {})).toEqual([])
    expect(Object.keys(tools.get(SUBAGENT_TOOL_WAIT)?.parameters.properties ?? {})).toEqual(['interval'])
    expect(tools.get(SUBAGENT_TOOL_WAIT)?.promptGuidelines.join(' ')).toContain('otherwise end the turn')
  })

  it("return the adapter's text and details for a message and a list", async () => {
    const { tools } = loadExtension()
    const details = { subagentId: 'sub-1', title: 'Call sites', delivery: 'steered' }
    const ctx = ctxAnswering([JSON.stringify({ text: 'Delivered.', details }), JSON.stringify({ text: 'No subagents.', details: { subagents: [] } })])

    const message = await tools.get(SUBAGENT_TOOL_MESSAGE)?.execute('tc-1', { subagent_id: 'sub-1', message: 'More' }, undefined, undefined, ctx)
    const list = await tools.get(SUBAGENT_TOOL_LIST)?.execute('tc-2', {}, undefined, undefined, ctx)

    expect(ctx.titles.map(decodeSubagentTitle)).toEqual([
      { operation: 'message', toolCallId: 'tc-1' },
      { operation: 'list', toolCallId: 'tc-2' },
    ])
    expect(message).toEqual({ content: [{ type: 'text', text: 'Delivered.' }], details })
    expect(list).toEqual({ content: [{ type: 'text', text: 'No subagents.' }], details: { subagents: [] } })
  })

  it('records a waited finish as usage and words it as the channel does, and returns a snapshot or a refusal as is', async () => {
    const pi = loadExtension()
    const wait = pi.tools.get(SUBAGENT_TOOL_WAIT)
    const snapshot = { text: 'Still running.', details: { subagents: [] } }
    const ctx = ctxAnswering([JSON.stringify({ finish: FINISH }), JSON.stringify(snapshot), JSON.stringify({ error: 'wait_subagent: another call is waiting' })])

    const finished = await wait?.execute('tc-1', {}, undefined, undefined, ctx)
    const progress = await wait?.execute('tc-2', { interval: 60 }, undefined, undefined, ctx)
    const refused = await wait?.execute('tc-3', {}, undefined, undefined, ctx)

    expect(decodeSubagentTitle(ctx.titles[1] ?? '')).toEqual({ operation: 'wait', toolCallId: 'tc-2' })
    expect(finished).toEqual({ content: [{ type: 'text', text: 'Subagent "Call sites" (id sub-1) ended with end_turn.\n\nFound two' }], details: FINISH })
    expect(pi.usage).toEqual([{ kind: SUBAGENT_USAGE_KIND, provider: 'anthropic', model: 'claude-sonnet-5', usage: FINISH.usage, note: 'sub-1' }])
    expect(pi.messages).toEqual([])
    expect(progress).toEqual({ content: [{ type: 'text', text: 'Still running.' }], details: snapshot.details })
    expect(refused).toMatchObject({ isError: true, content: [{ type: 'text', text: 'wait_subagent: another call is waiting' }] })
  })
})

describe('subagent event channel', () => {
  it('records each finished subagent as usage and hands it to the agent, starting a turn as the event says, until a cancel', async () => {
    const pi = loadExtension()
    const failed = { ...FINISH, subagentId: 'sub-2', outcome: 'error', error: 'provider overloaded', text: '', usage: null }
    // The quiet one still records its usage.
    const ctx = ctxAnswering([JSON.stringify({ ...FINISH, triggerTurn: false }), JSON.stringify({ ...failed, triggerTurn: true }), undefined])

    pi.sessionStart?.({}, ctx)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(ctx.titles).toEqual([0, 1, 2].map(() => encodeSubagentTitle({ operation: 'events' })))
    expect(pi.usage).toEqual([{ kind: SUBAGENT_USAGE_KIND, provider: 'anthropic', model: 'claude-sonnet-5', usage: FINISH.usage, note: 'sub-1' }])
    expect(pi.messages).toEqual([
      [
        { customType: SUBAGENT_RESULT_MESSAGE_TYPE, content: 'Subagent "Call sites" (id sub-1) ended with end_turn.\n\nFound two', display: true, details: FINISH },
        { triggerTurn: false, deliverAs: 'followUp' },
      ],
      [
        { customType: SUBAGENT_RESULT_MESSAGE_TYPE, content: 'Subagent "Call sites" (id sub-2) ended with error: provider overloaded.', display: true, details: failed },
        { triggerTurn: true, deliverAs: 'followUp' },
      ],
    ])
  })

  it('words a subagent the user stopped as stopped, apart from its output so far', async () => {
    const pi = loadExtension()
    const stopped = { ...FINISH, outcome: SUBAGENT_OUTCOME_USER_STOPPED, text: 'Read two files' }
    const ctx = ctxAnswering([JSON.stringify({ ...stopped, text: '', triggerTurn: false }), JSON.stringify({ ...stopped, triggerTurn: false }), undefined])

    pi.sessionStart?.({}, ctx)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(pi.messages.map(([message]) => (message as { content: string }).content)).toEqual([
      'Subagent "Call sites" (id sub-1) was stopped by the user before it finished.',
      'Subagent "Call sites" (id sub-1) was stopped by the user before it finished.\n\nIts output before the stop:\n\nRead two files',
    ])
  })

  it('notifies a failed delivery and keeps serving', async () => {
    const pi = loadExtension()
    pi.failAppendUsage = true
    const ctx = ctxAnswering([JSON.stringify(FINISH), undefined])

    pi.sessionStart?.({}, ctx)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(ctx.notes).toEqual(['subagent events: delivering a finished subagent failed: bad usage'])
    expect(ctx.titles).toHaveLength(2)
  })
})

describe('materializeSubagentExtension', () => {
  it('writes an .mjs module matching the source that imports as native ESM', async () => {
    const path = materializeSubagentExtension()
    expect(basename(path)).toBe(SUBAGENT_EXTENSION_FILENAME)
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(SUBAGENT_EXTENSION_SOURCE)
    expect(SUBAGENT_EXTENSION_SOURCE).not.toContain('pi-coding-agent')
    const extension = (await import(/* @vite-ignore */ pathToFileURL(path).href)) as { default: unknown }
    expect(typeof extension.default).toBe('function')
    rmSync(path, { force: true })
  })
})
