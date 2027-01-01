import * as acp from '@agentclientprotocol/sdk/unstable'
import type { AgentContext, SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import { AGENT_NAME, AGENT_START_GRACE_MS, CURSOR_ID_PREFIX, PROMPT_KEY_COMMAND, PROMPT_KEY_ENTRY_TYPE } from '../constants.js'
import { v1ClientSink } from '../server/clientSink.js'
import { PiAcpServer } from '../server/PiAcpServer.js'
import { establishSession } from '../session/sessionSetup.js'
import type { SessionConnection, UserMessageHook } from '../session/SessionConnection.js'
import { extensionMeta } from '../turn/mappers.js'
import type { FlattenedPrompt } from '../turn/promptContent.js'
import { DEFAULT_TURN_USAGE, type FakePiSpec, makeFakePiClient, UNREAD_SOURCE_INFO } from './fixtures/fakePiClient.js'

const LAUNCH = { command: 'pi', args: ['--mode', 'rpc'], source: 'test' }
const ABS_CWD = '/tmp/pi-acp-session'
const MCP_EXTENSION_PATH = '/tmp/mcp-extension.mjs'
const HELLO: FlattenedPrompt = { message: 'hi', images: [], firstText: 'hi' }
/** Pi's session totals either side of a turn; `total` is the sum, as Pi reports it. */
const TOKENS_BEFORE_TURN = { input: 1_200, output: 300, cacheRead: 8_000, cacheWrite: 2_000, total: 11_500 }
const TOKENS_AFTER_TURN = { input: 1_450, output: 380, cacheRead: 14_500, cacheWrite: 2_600, total: 18_930 }
const TURN_USAGE = { inputTokens: 250, outputTokens: 80, cachedReadTokens: 6_500, cachedWriteTokens: 600, totalTokens: 7_430 }
const USAGE_UPDATE = { sessionUpdate: 'usage_update', used: 1234, size: 200_000, cost: { amount: 0.05, currency: 'USD' } }
type Emit = Parameters<NonNullable<FakePiSpec['onPrompt']>>[0]

function baseSpec(onPrompt?: FakePiSpec['onPrompt']): FakePiSpec {
  return {
    state: { sessionId: 'sess-1', thinkingLevel: 'low', model: { provider: 'anthropic', id: 'claude-sonnet-5', name: 'Claude Sonnet 5' } },
    models: [{ provider: 'anthropic', id: 'claude-sonnet-5', name: 'Claude Sonnet 5' }],
    levels: ['low'],
    commands: [],
    ...(onPrompt ? { onPrompt } : {}),
  }
}

async function connect(spec: FakePiSpec, clientSupportsCursors = false): Promise<{
  fake: ReturnType<typeof makeFakePiClient>
  connection: SessionConnection
  notify: ReturnType<typeof vi.fn>
}> {
  const fake = makeFakePiClient(spec)
  const notify = vi.fn(async () => {})
  const notifier = { notify } as unknown as AgentContext
  const established = await establishSession({ cwd: ABS_CWD, mcpServers: [] }, {
    launch: LAUNCH,
    rpcTimeoutMs: 1_000,
    sink: v1ClientSink(notifier),
    clientSupportsNotices: false,
    clientSupportsCursors,
    mcpExtensionPath: MCP_EXTENSION_PATH,
    hiddenCommands: new Set(),
    logStartupTiming: false,
    createPiClient: fake.createPiClient,
  })
  return { fake, connection: established.connection, notify }
}

const fullTurn = (emit: Emit): void => {
  emit({ type: 'agent_start' } as never)
  emit({ type: 'message_end', message: { role: 'user', content: 'hi' } } as never)
  emit({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello' } } as never)
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
  emit({ type: 'agent_settled', aborted: false } as never)
}

const ANY_USAGE_UPDATE = expect.objectContaining({ update: expect.objectContaining({ sessionUpdate: 'usage_update' }) })

/** The stats reads and the prompt, in the order they reached Pi. */
function meteringOrder(fake: ReturnType<typeof makeFakePiClient>): unknown[] {
  return fake.calls.map((call) => call['type']).filter((type) => type === 'get_session_stats' || type === 'prompt')
}

describe('SessionConnection.runPrompt', () => {
  it('registers the turn before sending, so a synchronous agent_start is not missed', async () => {
    const { connection, notify } = await connect(baseSpec(fullTurn))
    const outcome = await connection.runPrompt(HELLO, new AbortController().signal)
    expect(outcome.stopReason).toBe('end_turn')
    expect(notify).toHaveBeenCalledWith(acp.methods.client.session.update, {
      sessionId: 'sess-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } },
    })
  })

  it('emits a usage_update from end-of-turn context stats, with no turn cost when the session cost held', async () => {
    const { connection, notify } = await connect(baseSpec(fullTurn))
    await connection.runPrompt(HELLO, new AbortController().signal)
    expect(notify).toHaveBeenCalledWith(acp.methods.client.session.update, { sessionId: 'sess-1', update: USAGE_UPDATE })
  })

  it("carries the turn's cost when the session cost rose across it", async () => {
    const spec: FakePiSpec = { ...baseSpec(fullTurn), stats: (read) => ({ cost: read === 0 ? 0.5 : 0.75 }) }
    const { connection, notify } = await connect(spec)
    await connection.runPrompt(HELLO, new AbortController().signal)
    expect(notify).toHaveBeenCalledWith(acp.methods.client.session.update, {
      sessionId: 'sess-1',
      update: {
        ...USAGE_UPDATE,
        cost: { amount: 0.75, currency: 'USD' },
        _meta: extensionMeta({ turnCost: { amount: 0.25, currency: 'USD' } }),
      },
    })
  })

  it("returns the growth of Pi's session totals across the turn as its usage", async () => {
    const spec: FakePiSpec = {
      ...baseSpec(fullTurn),
      stats: (read) => ({ tokens: read === 0 ? TOKENS_BEFORE_TURN : TOKENS_AFTER_TURN }),
    }
    const { connection } = await connect(spec)
    const outcome = await connection.runPrompt(HELLO, new AbortController().signal)
    expect(outcome.usage).toEqual(TURN_USAGE)
  })

  it('reads the baseline totals before the prompt reaches Pi', async () => {
    const { fake, connection } = await connect(baseSpec(fullTurn))
    await connection.runPrompt(HELLO, new AbortController().signal)
    expect(meteringOrder(fake)).toEqual(['get_session_stats', 'prompt', 'get_session_stats'])
  })

  it('keeps the stop reason and the usage_update without a turn cost but reports no usage when the baseline read fails', async () => {
    const spec: FakePiSpec = {
      ...baseSpec(fullTurn),
      stats: (read) => ({ cost: read === 0 ? 0.5 : 0.75 }),
      onSessionStats: async (read) => {
        if (read === 0) throw new Error('fake pi: get_session_stats failed')
      },
    }
    const { connection, notify } = await connect(spec)
    const outcome = await connection.runPrompt(HELLO, new AbortController().signal)
    expect(outcome).toEqual({ stopReason: 'end_turn', usage: undefined })
    expect(notify).toHaveBeenCalledWith(acp.methods.client.session.update, {
      sessionId: 'sess-1',
      update: { ...USAGE_UPDATE, cost: { amount: 0.75, currency: 'USD' } },
    })
  })

  it('keeps the stop reason but reports no usage when the end-of-turn read fails', async () => {
    const spec: FakePiSpec = {
      ...baseSpec(fullTurn),
      onSessionStats: async (read) => {
        if (read === 1) throw new Error('fake pi: get_session_stats failed')
      },
    }
    const { connection, notify } = await connect(spec)
    const outcome = await connection.runPrompt(HELLO, new AbortController().signal)
    expect(outcome).toEqual({ stopReason: 'end_turn', usage: undefined })
    expect(notify).not.toHaveBeenCalledWith(acp.methods.client.session.update, ANY_USAGE_UPDATE)
  })

  it('returns usage but skips the usage_update when post-compaction context tokens are null', async () => {
    const spec: FakePiSpec = { ...baseSpec(fullTurn), stats: { cost: 0.1, contextUsage: { tokens: null, contextWindow: 1_000, percent: null } } }
    const { connection, notify } = await connect(spec)
    const outcome = await connection.runPrompt(HELLO, new AbortController().signal)
    expect(outcome.usage).toEqual(DEFAULT_TURN_USAGE)
    expect(notify).not.toHaveBeenCalledWith(acp.methods.client.session.update, ANY_USAGE_UPDATE)
  })

  it("carries a skipped update's cost into the next turn's cost", async () => {
    // Two turns, each a baseline read then an end-of-turn read; the first ends right after a compaction.
    const spec: FakePiSpec = {
      ...baseSpec(fullTurn),
      stats: (read) => ({
        cost: read === 0 ? 0.5 : read === 3 ? 1 : 0.75,
        ...(read === 1 ? { contextUsage: { tokens: null, contextWindow: 200_000, percent: null } } : {}),
      }),
    }
    const { connection, notify } = await connect(spec)
    await connection.runPrompt(HELLO, new AbortController().signal)
    expect(notify).not.toHaveBeenCalledWith(acp.methods.client.session.update, ANY_USAGE_UPDATE)
    await connection.runPrompt(HELLO, new AbortController().signal)
    expect(notify).toHaveBeenCalledWith(acp.methods.client.session.update, {
      sessionId: 'sess-1',
      update: {
        ...USAGE_UPDATE,
        cost: { amount: 1, currency: 'USD' },
        _meta: extensionMeta({ turnCost: { amount: 0.5, currency: 'USD' } }),
      },
    })
  })

  it("carries the cost of a turn whose end-of-turn read failed into the next turn's cost", async () => {
    const spec: FakePiSpec = {
      ...baseSpec(fullTurn),
      stats: (read) => ({ cost: read === 0 ? 0.5 : read === 3 ? 1 : 0.75 }),
      onSessionStats: async (read) => {
        if (read === 1) throw new Error('fake pi: get_session_stats failed')
      },
    }
    const { connection, notify } = await connect(spec)
    await connection.runPrompt(HELLO, new AbortController().signal)
    expect(notify).not.toHaveBeenCalledWith(acp.methods.client.session.update, ANY_USAGE_UPDATE)
    await connection.runPrompt(HELLO, new AbortController().signal)
    expect(notify).toHaveBeenCalledWith(acp.methods.client.session.update, {
      sessionId: 'sess-1',
      update: {
        ...USAGE_UPDATE,
        cost: { amount: 1, currency: 'USD' },
        _meta: extensionMeta({ turnCost: { amount: 0.5, currency: 'USD' } }),
      },
    })
  })

  it('titles a nameless session from the first prompt', async () => {
    const { fake, connection } = await connect(baseSpec(fullTurn))
    await connection.runPrompt({ message: 'Fix the login bug', images: [], firstText: 'Fix the login bug' }, new AbortController().signal)
    expect(fake.calls.find((call) => call['type'] === 'set_session_name')).toMatchObject({ name: 'Fix the login bug' })
  })

  it('titles from the first text block, not a leading resource header', async () => {
    const { fake, connection } = await connect(baseSpec(fullTurn))
    await connection.runPrompt(
      { message: 'file:///repo/notes.md:\nnotes\nSummarize this', images: [], firstText: 'Summarize this' },
      new AbortController().signal,
    )
    expect(fake.calls.find((call) => call['type'] === 'set_session_name')).toMatchObject({ name: 'Summarize this' })
  })

  it('does not title a resource-only prompt', async () => {
    const { fake, connection } = await connect(baseSpec(fullTurn))
    await connection.runPrompt({ message: 'file:///repo/notes.md:\nnotes', images: [], firstText: '' }, new AbortController().signal)
    expect(fake.calls.some((call) => call['type'] === 'set_session_name')).toBe(false)
  })

  it('does not title a session that already has a name', async () => {
    const spec = baseSpec(fullTurn)
    spec.state.sessionName = 'Existing name'
    const { fake, connection } = await connect(spec)
    await connection.runPrompt(HELLO, new AbortController().signal)
    expect(fake.calls.some((call) => call['type'] === 'set_session_name')).toBe(false)
  })

  it('does not title from an image-only prompt with an empty message', async () => {
    const { fake, connection } = await connect(baseSpec(fullTurn))
    await connection.runPrompt({ message: '', images: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }], firstText: '' }, new AbortController().signal)
    expect(fake.calls.some((call) => call['type'] === 'set_session_name')).toBe(false)
  })

  it('refuses a second concurrent turn', async () => {
    const { fake, connection } = await connect(baseSpec((emit) => emit({ type: 'agent_start' } as never)))
    const first = connection.runPrompt(HELLO, new AbortController().signal)
    await Promise.resolve()
    await expect(connection.runPrompt(HELLO, new AbortController().signal)).rejects.toMatchObject({ code: -32_600 })
    fake.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
    fake.emit({ type: 'agent_settled', aborted: false } as never)
    await expect(first).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('resolves cancelled with the usage of the turn it cut short when the prompt signal aborts', async () => {
    const { fake, connection } = await connect(baseSpec((emit) => emit({ type: 'agent_start' } as never)))
    const controller = new AbortController()
    const turn = connection.runPrompt(HELLO, controller.signal)
    await Promise.resolve()
    controller.abort()
    fake.emit({ type: 'agent_settled', aborted: false } as never)
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled', usage: DEFAULT_TURN_USAGE })
    expect(fake.calls.map((call) => call['type'])).toContain('abort')
  })

  it('resolves cancelled without sending when the signal is already aborted', async () => {
    const { fake, connection } = await connect(baseSpec(fullTurn))
    const controller = new AbortController()
    controller.abort()
    await expect(connection.runPrompt(HELLO, controller.signal)).resolves.toEqual({ stopReason: 'cancelled', usage: undefined })
    expect(meteringOrder(fake)).toEqual([])
  })

  it('fails the in-flight turn when the subprocess dies', async () => {
    const { fake, connection } = await connect(baseSpec((emit) => emit({ type: 'agent_start' } as never)))
    const turn = connection.runPrompt(HELLO, new AbortController().signal)
    await Promise.resolve()
    fake.exit(new Error('pi exited: code 2, signal null'))
    await expect(turn).rejects.toThrow(/pi exited: code 2/)
  })

  it('rejects a failed preflight and clears the active turn', async () => {
    const { connection } = await connect({ ...baseSpec(fullTurn), preflightFails: true })
    await expect(connection.runPrompt(HELLO, new AbortController().signal)).rejects.toThrow(/preflight/)
    // The turn was deregistered on the throw: the retry hits the preflight error
    // again, not "a turn is already in progress" (-32600).
    await expect(connection.runPrompt(HELLO, new AbortController().signal)).rejects.toThrow(/preflight/)
  })

  it('rejects once the session is dead', async () => {
    const { connection } = await connect(baseSpec())
    connection.handleExit(new Error('pi exited: code 1'))
    await expect(connection.runPrompt(HELLO, new AbortController().signal)).rejects.toThrow(/pi exited: code 1/)
  })
})

// ── Prompt cursors ────────────────────────────────────────────────────────────

const SESSION_FILE = '/tmp/pi-acp-sessions/2026-01-01T00-00-00-000Z_sess-1.jsonl'
const userEntry = (id: string, parentId: string | null): unknown => ({
  type: 'message',
  id,
  parentId,
  message: { role: 'user', content: 'hi' },
})
const assistantEntry = (id: string, parentId: string): unknown => ({
  type: 'message',
  id,
  parentId,
  message: { role: 'assistant', content: 'Hello' },
})
const FIRST_TURN_ENTRIES = [userEntry('u1', null), assistantEntry('a1', 'u1')]
const SECOND_TURN_ENTRIES = [...FIRST_TURN_ENTRIES, userEntry('u2', 'a1'), assistantEntry('a2', 'u2')]

/** A reply with two anchorable messages: a thought, then the text after it. */
const thinkingTurn = (emit: Emit): void => {
  emit({ type: 'agent_start' } as never)
  emit({ type: 'message_end', message: { role: 'user', content: 'hi' } } as never)
  emit({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Hmm' } } as never)
  emit({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Hello' } } as never)
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
  emit({ type: 'agent_settled', aborted: false } as never)
}

const withoutUserMessage = (emit: Emit): void => {
  emit({ type: 'agent_start' } as never)
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted' } } as never)
  emit({ type: 'agent_settled', aborted: false } as never)
}

function sentUpdates(notify: ReturnType<typeof vi.fn>): SessionUpdate[] {
  const calls = notify.mock.calls as [string, acp.SessionNotification][]
  return calls.filter(([method]) => method === acp.methods.client.session.update).map(([, params]) => params.update)
}

function cursorUpdates(notify: ReturnType<typeof vi.fn>): SessionUpdate[] {
  return sentUpdates(notify).filter((update) => update.sessionUpdate === 'cursor_update')
}

describe('prompt cursors', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** Two prompts on a persisted session; Pi's tree grows by one exchange between them. */
  async function runTwoPrompts(options: {
    clientSupportsCursors: boolean
    secondTurn?: (emit: Emit) => void
    thirdTurn?: (emit: Emit) => void
    failOn?: string
  }) {
    let entries: readonly unknown[] = FIRST_TURN_ENTRIES
    const turns = [thinkingTurn, options.secondTurn ?? fullTurn, options.thirdTurn ?? fullTurn]
    let prompts = 0
    const spec = baseSpec((emit) => turns[prompts++]?.(emit))
    spec.state.sessionFile = SESSION_FILE
    const session = await connect(
      { ...spec, entries: () => entries, ...(options.failOn === undefined ? {} : { failOn: options.failOn }) },
      options.clientSupportsCursors,
    )
    await session.connection.runPrompt(HELLO, new AbortController().signal)
    const afterFirst = sentUpdates(session.notify)
    entries = SECOND_TURN_ENTRIES
    const second = await session.connection.runPrompt(HELLO, new AbortController().signal)
    return { ...session, afterFirst, second }
  }

  it("announces no cursor for the first prompt and one after its reply's last message for the second", async () => {
    const { notify, afterFirst } = await runTwoPrompts({ clientSupportsCursors: true })

    const firstReply = afterFirst.find((update) => update.sessionUpdate === 'agent_message_chunk')
    expect(firstReply).toMatchObject({ messageId: expect.any(String) })
    expect(afterFirst.filter((update) => update.sessionUpdate === 'cursor_update')).toEqual([])
    expect(cursorUpdates(notify)).toEqual([
      {
        sessionUpdate: 'cursor_update',
        cursorId: `${CURSOR_ID_PREFIX}u2`,
        capabilities: { fork: {} },
        anchor: { type: 'agent_message', messageId: (firstReply as { messageId: string }).messageId, position: 'after' },
      },
    ])
  })

  it('sends no message ids or cursors and reads no entries for a client without cursors', async () => {
    const { fake, notify } = await runTwoPrompts({ clientSupportsCursors: false })

    expect(cursorUpdates(notify)).toEqual([])
    expect(sentUpdates(notify).filter((update) => 'messageId' in update)).toEqual([])
    expect(fake.calls.map((call) => call['type'])).not.toContain('get_entries')
  })

  it('announces no cursor for a prompt cancelled before Pi reported its user message', async () => {
    const { fake, notify, second } = await runTwoPrompts({ clientSupportsCursors: true, secondTurn: withoutUserMessage })

    expect(second.stopReason).toBe('cancelled')
    expect(cursorUpdates(notify)).toEqual([])
    // The one lookup is the first prompt's.
    expect(fake.calls.filter((call) => call['type'] === 'get_entries')).toHaveLength(1)
  })

  it('withholds the cursor of a prompt that follows one cancelled before any output', async () => {
    const outputlessTurn = (emit: Emit): void => {
      emit({ type: 'agent_start' } as never)
      emit({ type: 'message_end', message: { role: 'user', content: 'hi' } } as never)
      emit({ type: 'agent_settled', aborted: true } as never)
    }
    const { connection, notify, afterFirst, second } = await runTwoPrompts({
      clientSupportsCursors: true,
      secondTurn: outputlessTurn,
      thirdTurn: fullTurn,
    })
    expect(second.stopReason).toBe('cancelled')

    await connection.runPrompt(HELLO, new AbortController().signal)

    // The third prompt lies after the unseen second, not after the first reply.
    const firstReply = afterFirst.find((update) => update.sessionUpdate === 'agent_message_chunk')
    expect(cursorUpdates(notify)).toEqual([
      {
        sessionUpdate: 'cursor_update',
        cursorId: `${CURSOR_ID_PREFIX}u2`,
        capabilities: { fork: {} },
        anchor: { type: 'agent_message', messageId: (firstReply as { messageId: string }).messageId, position: 'after' },
      },
    ])
  })

  it('resolves the turn without a cursor when get_entries fails', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { notify, second } = await runTwoPrompts({ clientSupportsCursors: true, failOn: 'get_entries' })

    expect(second).toEqual({ stopReason: 'end_turn', usage: DEFAULT_TURN_USAGE })
    expect(cursorUpdates(notify)).toEqual([])
    // One line per prompt, since each lookup failed.
    expect(errorLog).toHaveBeenCalledTimes(2)
    expect(String(errorLog.mock.calls[1]?.[0])).toMatch(/failed to resolve the prompt's cursor: fake pi: get_entries failed/)
  })
})

const COMMAND_PROMPT: FlattenedPrompt = { message: '/extcmd', images: [], firstText: '/extcmd' }

describe('prompt dispositions', () => {
  it('resolves end_turn at once for a prompt Pi handled, with no title or usage', async () => {
    const { fake, connection } = await connect({ ...baseSpec(), promptDisposition: 'handled' })

    const outcome = await connection.runPrompt(COMMAND_PROMPT, new AbortController().signal)

    expect(outcome).toEqual({ stopReason: 'end_turn', usage: undefined })
    expect(fake.calls.map((call) => call['type'])).not.toContain('set_session_name')
    // The baseline goes out before Pi says whether a run starts; nothing is read after.
    expect(meteringOrder(fake)).toEqual(['get_session_stats', 'prompt'])
  })

  it('resolves cancelled for a handled prompt cancelled while its ack was in flight', async () => {
    const controller = new AbortController()
    const { fake, connection } = await connect({
      ...baseSpec(() => controller.abort()),
      promptDisposition: 'handled',
    })

    const outcome = await connection.runPrompt(COMMAND_PROMPT, controller.signal)

    expect(outcome).toEqual({ stopReason: 'cancelled', usage: undefined })
    expect(fake.calls.map((call) => call['type'])).toContain('abort')
  })

  it('rejects a prompt Pi queued with an internal error and frees the session', async () => {
    const { connection } = await connect({ ...baseSpec(), promptDisposition: 'queued' })
    const queued = { code: -32_603, message: expect.stringMatching(/queued/) }
    await expect(connection.runPrompt(HELLO, new AbortController().signal)).rejects.toMatchObject(queued)
    // Not "a turn is already in progress" (-32600): the failed turn was released.
    await expect(connection.runPrompt(HELLO, new AbortController().signal)).rejects.toMatchObject(queued)
  })

  describe('with a started prompt that stays silent', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('fails it with a protocol error once the grace window passes', async () => {
      const { connection } = await connect(baseSpec())
      const settled = connection.runPrompt(HELLO, new AbortController().signal).then(
        () => undefined,
        (error: unknown) => error,
      )
      // Zero first, so the ack resolves and arms the timer before the clock moves.
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(AGENT_START_GRACE_MS)
      expect(await settled).toMatchObject({ code: -32_603, message: expect.stringMatching(/no turn/) })
    })
  })
})

describe('the prompt insertion hook', () => {
  /** The hook's insertions and the updates sent, in the order they happened. */
  function timeline(notify: ReturnType<typeof vi.fn>, onUserMessage: Mock<UserMessageHook>): string[] {
    const updates = notify.mock.calls.map((call, index) => ({
      order: notify.mock.invocationCallOrder[index] ?? 0,
      entry: (call[1] as acp.SessionNotification).update.sessionUpdate,
    }))
    const insertions = onUserMessage.mock.calls.map(([insertion], index) => ({
      order: onUserMessage.mock.invocationCallOrder[index] ?? 0,
      entry: insertion,
    }))
    return [...updates, ...insertions].sort((left, right) => left.order - right.order).map(({ entry }) => entry)
  }

  it("fires 'stored' once Pi reports the user message, ahead of the reply", async () => {
    const onUserMessage = vi.fn<UserMessageHook>()
    const { fake, connection, notify } = await connect(baseSpec((emit) => emit({ type: 'agent_start' } as never)))

    const turn = connection.runPrompt(HELLO, new AbortController().signal, onUserMessage)
    await Promise.resolve()
    expect(onUserMessage).not.toHaveBeenCalled()
    fake.emit({ type: 'message_end', message: { role: 'user', content: 'hi' } } as never)
    expect(onUserMessage.mock.calls).toEqual([['stored', undefined]])
    fake.emit({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello' } } as never)
    fake.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
    fake.emit({ type: 'agent_settled', aborted: false } as never)
    await turn

    expect(timeline(notify, onUserMessage)).toEqual(['stored', 'agent_message_chunk', 'usage_update'])
  })

  it("fires 'unstored' once for a built-in, ahead of its reply", async () => {
    const onUserMessage = vi.fn<UserMessageHook>()
    const { connection, notify } = await connect(baseSpec())

    await connection.runPrompt({ message: '/session', images: [], firstText: '/session' }, new AbortController().signal, onUserMessage)

    expect(timeline(notify, onUserMessage)).toEqual(['unstored', 'agent_message_chunk'])
  })

  it("fires 'unstored' once for a prompt an extension command handled", async () => {
    const onUserMessage = vi.fn<UserMessageHook>()
    const { connection } = await connect({ ...baseSpec(), promptDisposition: 'handled' })

    await connection.runPrompt(COMMAND_PROMPT, new AbortController().signal, onUserMessage)

    expect(onUserMessage.mock.calls).toEqual([['unstored', undefined]])
  })

  it('fires nothing for a prompt cancelled before it was sent', async () => {
    const onUserMessage = vi.fn<UserMessageHook>()
    const { connection } = await connect(baseSpec(fullTurn))
    const controller = new AbortController()
    controller.abort()

    await connection.runPrompt(HELLO, controller.signal, onUserMessage)

    expect(onUserMessage).not.toHaveBeenCalled()
  })
})

describe('prompt keys and user message entry ids', () => {
  const KEY = 'key-7f3a'
  const userAt = (id: string, parentId: string | null, content: string, timestamp: number): unknown => ({
    type: 'message',
    id,
    parentId,
    message: { role: 'user', content, timestamp },
  })
  const keyEntry = (id: string, parentId: string, key: string, messageId: string, sessionId = 'sess-1'): unknown => ({
    type: 'custom',
    customType: PROMPT_KEY_ENTRY_TYPE,
    data: { key, messageId, sessionId },
    id,
    parentId,
  })

  it('sends the key command and stores its entry where Pi appends it', async () => {
    const tree: unknown[] = [userAt('u1', null, 'hi', 1)]
    const { fake, connection } = await connect({ ...baseSpec(), entries: () => tree, appendEntry: (entry) => tree.push(entry) })

    await connection.recordPromptKey(KEY, 'u1')

    expect(fake.calls.at(-1)).toEqual({ type: 'prompt', message: `/${PROMPT_KEY_COMMAND} {"key":"${KEY}","messageId":"u1","sessionId":"sess-1"}` })
    expect(tree.at(-1)).toMatchObject({ customType: PROMPT_KEY_ENTRY_TYPE, data: { key: KEY, messageId: 'u1', sessionId: 'sess-1' }, parentId: 'u1' })
  })

  it('fails the key record without sending anything when Pi does not list the key command', async () => {
    const { fake, connection } = await connect(baseSpec())
    const callsBefore = fake.calls.length

    await expect(connection.recordPromptKey(KEY, 'u1')).rejects.toThrow(
      'prompt key record: Pi did not list the key command, so the prompt key extension is not loaded',
    )
    expect(fake.calls.length).toBe(callsBefore)
  })

  it('fails the key record when Pi acks the command handled without reporting its entry', async () => {
    const tree: unknown[] = [userAt('u1', null, 'hi', 1)]
    const { connection } = await connect({ ...baseSpec(), entries: () => tree, appendEntry: (entry) => tree.push(entry), keyCommandThrows: true })

    await expect(connection.recordPromptKey(KEY, 'u1')).rejects.toThrow('prompt key record: Pi ran the key command without storing its entry')
    expect(tree).toHaveLength(1)
  })

  it('fails the key record when Pi does not handle the command as an extension command', async () => {
    const keyCommand = { name: PROMPT_KEY_COMMAND, source: 'extension', sourceInfo: UNREAD_SOURCE_INFO }
    const { connection } = await connect({ ...baseSpec(), commands: [keyCommand] })

    await expect(connection.recordPromptKey(KEY, 'u1')).rejects.toThrow(
      'prompt key record: Pi answered the key command "started", so the prompt key extension is not loaded',
    )
  })

  it('reads the stored keys whose message is on the current branch', async () => {
    // Leaf k4: u2 and its keys sit on a sibling branch the leaf does not reach.
    const entries = [
      userAt('u1', null, 'first', 1),
      keyEntry('k1', 'u1', 'kept', 'u1'),
      assistantEntry('a1', 'k1'),
      userAt('u2', 'a1', 'abandoned', 2),
      keyEntry('k2', 'u2', 'off-branch', 'u2'),
      userAt('u3', 'a1', 'current', 3),
      keyEntry('k3', 'u3', 'cut-message', 'u2'),
      keyEntry('k4', 'k3', 'latest', 'u3'),
    ]
    const { connection } = await connect({ ...baseSpec(), entries })

    expect(await connection.storedPromptKeys()).toEqual(new Map([['kept', 'u1'], ['latest', 'u3']]))
  })

  it('reads no key a fork inherited from the session it was forked from', async () => {
    const entries = [userAt('u1', null, 'hi', 1), keyEntry('k1', 'u1', 'inherited', 'u1', 'sess-parent')]
    const { connection } = await connect({ ...baseSpec(), entries })

    expect(await connection.storedPromptKeys()).toEqual(new Map())
  })

  it('picks the entry storing the reported message, though a later one is reported during the read and an earlier one has its text', async () => {
    const reported = { role: 'user', content: 'hi', timestamp: 2 }
    let emitLater: Emit | undefined
    let entryId: Promise<string> | undefined
    // Pi answers the read, then reports a steered message it had not stored yet.
    const snapshot = [userAt('u1', null, 'hi', 1), assistantEntry('a1', 'u1'), userAt('u2', 'a1', 'hi', 2)]
    const { fake, connection } = await connect({
      ...baseSpec((emit) => {
        emitLater = emit
        emit({ type: 'agent_start' } as never)
        emit({ type: 'message_end', message: reported } as never)
      }),
      entries: () => {
        emitLater?.({ type: 'message_end', message: { role: 'user', content: 'also this', timestamp: 3 } } as never)
        emitLater = undefined
        return snapshot
      },
    })

    const turn = connection.runPrompt(HELLO, new AbortController().signal, () => {
      entryId ??= connection.reportedUserEntryId()
    })
    await vi.waitFor(() => expect(entryId).toBeDefined())
    expect(await entryId).toBe('u2')
    fake.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
    fake.emit({ type: 'agent_settled', aborted: false } as never)
    await turn
  })

  it('names no entry when the read predates the reported message, rather than the last user entry', async () => {
    let failure: Promise<unknown> | undefined
    const { fake, connection } = await connect({
      ...baseSpec((emit) => {
        emit({ type: 'agent_start' } as never)
        emit({ type: 'message_end', message: { role: 'user', content: 'hi', timestamp: 2 } } as never)
      }),
      entries: [userAt('u1', null, 'hi', 1), assistantEntry('a1', 'u1')],
    })

    const turn = connection.runPrompt(HELLO, new AbortController().signal, () => {
      failure ??= connection.reportedUserEntryId().catch((error: unknown) => error)
    })
    await vi.waitFor(() => expect(failure).toBeDefined())
    expect(await failure).toMatchObject({ message: "user entry id read: no single entry on Pi's branch stores the user message Pi reported last" })
    fake.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
    fake.emit({ type: 'agent_settled', aborted: false } as never)
    await turn
  })
})

describe('session/prompt over the wire', () => {
  it("streams a chunk and returns end_turn with the turn's usage", async () => {
    const fake = makeFakePiClient(baseSpec(fullTurn))
    const server = new PiAcpServer({
      launch: LAUNCH,
      rpcTimeoutMs: 1_000,
      sessionDirs: { mode: 'flat', dir: '/tmp/pi-acp-sessions' },
      mcpExtensionPath: MCP_EXTENSION_PATH,
      hiddenCommands: new Set(),
      logStartupTiming: false,
      createPiClient: fake.createPiClient,
    })
    const app = server.register(acp.agent({ name: AGENT_NAME }))

    const chunks: acp.SessionNotification[] = []
    const result = await acp
      .client({ name: 'test-client' })
      .onNotification(acp.methods.client.session.update, (context) => {
        chunks.push(context.params)
      })
      .connectWith(app, async (context) => {
        await context.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} })
        const created = await context.request(acp.methods.agent.session.new, { cwd: ABS_CWD, mcpServers: [] })
        return context.request(acp.methods.agent.session.prompt, {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: 'hi' }],
        })
      })

    expect(result).toEqual({ stopReason: 'end_turn', usage: DEFAULT_TURN_USAGE })
    expect(chunks).toContainEqual({
      sessionId: 'sess-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } },
    })
  })
})
