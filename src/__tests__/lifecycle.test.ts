import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import * as acp from '@agentclientprotocol/sdk/unstable'
import type { AgentContext } from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AGENT_NAME,
  BASH_EXIT_CUSTOM_TYPE,
  bashLogDir,
  BUILTIN_COMMANDS,
  CURSOR_ID_PREFIX,
  FORK_INSTRUCTIONS_ENTRY_TYPE,
  FORK_INSTRUCTIONS_MAX_BYTES,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  PI_SESSION_ARG,
  PROTOCOL_VERSION,
  SESSION_LIST_PAGE_SIZE,
  SESSION_TITLE_MAX_CHARS,
  TERMINAL_LOG_POLL_MS,
  TERMINAL_REPLAY_BYTES_DEFAULT,
} from '../constants.js'
import { type ClientSink, v1ClientSink } from '../server/clientSink.js'
import { PiAcpServer } from '../server/PiAcpServer.js'
import { SessionConnection } from '../session/SessionConnection.js'
import { type SessionDirs, sessionDirForCwd } from '../session/sessionDirectory.js'
import {
  DEFAULT_TURN_USAGE,
  type FakePiSpec,
  makeFakePiClient,
  REVIEW_TEMPLATE_PATH,
  UNREAD_SOURCE_INFO,
} from './fixtures/fakePiClient.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const LAUNCH = { command: 'pi', args: ['--mode', 'rpc'], source: 'test' }
const MCP_EXTENSION_PATH = '/tmp/mcp-extension.mjs'
const TEMP_PREFIX = 'pi-acp-lifecycle-'
const HEADER_TIME = '2026-01-01T00:00:00.000Z'
const FILE_TIMESTAMP = '2026-01-01T00-00-00-000Z'
const CWD = '/workspace/project'
const OTHER_CWD = '/workspace/other'
const SESSION_ID = 'sess-1'
const MODEL = { provider: 'anthropic', id: 'claude-sonnet-5', name: 'Claude Sonnet 5' }
const COMMANDS = [{ name: 'review', description: 'Review code', source: 'prompt', sourceInfo: { path: REVIEW_TEMPLATE_PATH } }]
const HELLO_PROMPT = [{ type: 'text' as const, text: 'hi' }]
const INIT_REQUEST = { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }
const CURSORS_INIT_REQUEST = { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { session: { cursors: {} } } }
/** `acp.RequestError.resourceNotFound`; the SDK exports no code constant. */
const JSONRPC_RESOURCE_NOT_FOUND = -32_002

let root: string
let dirs: SessionDirs

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  dirs = { mode: 'perCwd', root }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

// ── Fixtures (Pi's own session file format) ───────────────────────────────────

function header(id: string, cwd: string): unknown {
  return { type: 'session', version: 3, id, timestamp: HEADER_TIME, cwd }
}

function sessionInfo(name: string): unknown {
  return { type: 'session_info', id: 'info', parentId: null, timestamp: HEADER_TIME, name }
}

function message(role: string, content: unknown, timestamp?: number): unknown {
  return {
    type: 'message',
    id: 'entry',
    parentId: null,
    timestamp: HEADER_TIME,
    message: { role, content, ...(timestamp === undefined ? {} : { timestamp }) },
  }
}

/** A message entry with a real place in the tree, for a cursor fork's cut. */
function treeMessage(id: string, parentId: string | null, role: string, content: string): unknown {
  return { type: 'message', id, parentId, timestamp: HEADER_TIME, message: { role, content } }
}

function writeSession(cwd: string, id: string, entries: readonly unknown[] = []): string {
  const dir = sessionDirForCwd(root, cwd)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${FILE_TIMESTAMP}_${id}.jsonl`)
  writeFileSync(path, [header(id, cwd), ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  return path
}

function makeSpec(overrides: Partial<FakePiSpec> = {}): FakePiSpec {
  return {
    state: { sessionId: SESSION_ID, thinkingLevel: 'low', model: MODEL },
    models: [MODEL],
    levels: ['low'],
    commands: COMMANDS,
    ...overrides,
  }
}

function makeServer(spec: FakePiSpec = makeSpec()): {
  fake: ReturnType<typeof makeFakePiClient>
  server: PiAcpServer
  sink: ClientSink
  notify: ReturnType<typeof vi.fn>
} {
  const fake = makeFakePiClient(spec)
  const server = new PiAcpServer({
    launch: LAUNCH,
    rpcTimeoutMs: 1_000,
    sessionDirs: dirs,
    mcpExtensionPath: MCP_EXTENSION_PATH,
    hiddenCommands: new Set(),
    logStartupTiming: false,
    createPiClient: fake.createPiClient,
  })
  const notify = vi.fn(async () => {})
  return { fake, server, sink: v1ClientSink({ notify } as unknown as AgentContext), notify }
}

async function startSession(server: PiAcpServer, sink: ClientSink, cwd = CWD): Promise<void> {
  await server.newSession({ params: { cwd, mcpServers: [] }, sink })
}

/** Lets the deferred `available_commands_update` macrotask run. */
async function flushAnnouncements(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

// ── session/list ──────────────────────────────────────────────────────────────

describe('session/list', () => {
  function writeNumbered(count: number): void {
    for (let index = 0; index < count; index++) {
      writeSession(CWD, `s${index}`, [message('user', 'hi', index + 1)])
    }
  }

  it('pages by offset and omits nextCursor on the last page', async () => {
    const extra = 5
    writeNumbered(SESSION_LIST_PAGE_SIZE + extra)
    const { server } = makeServer()

    const first = await server.listSessions({ params: { cwd: CWD } })
    expect(first.sessions).toHaveLength(SESSION_LIST_PAGE_SIZE)
    expect(first.nextCursor).toBe(String(SESSION_LIST_PAGE_SIZE))
    // Newest first: the highest message timestamp leads.
    expect(first.sessions[0]?.sessionId).toBe(`s${SESSION_LIST_PAGE_SIZE + extra - 1}`)

    const second = await server.listSessions({ params: { cwd: CWD, cursor: String(SESSION_LIST_PAGE_SIZE) } })
    expect(second.sessions).toHaveLength(extra)
    expect('nextCursor' in second).toBe(false)
    expect(second.sessions.map((session) => session.sessionId)).not.toContain(first.sessions[0]?.sessionId)
  })

  it('omits nextCursor when the store holds exactly one full page', async () => {
    writeNumbered(SESSION_LIST_PAGE_SIZE)
    const { server } = makeServer()

    const response = await server.listSessions({ params: { cwd: CWD } })
    expect(response.sessions).toHaveLength(SESSION_LIST_PAGE_SIZE)
    expect('nextCursor' in response).toBe(false)
  })

  it('returns an empty last page for a cursor past the end', async () => {
    writeNumbered(2)
    const { server } = makeServer()

    const response = await server.listSessions({ params: { cwd: CWD, cursor: '99' } })
    expect(response.sessions).toEqual([])
    expect('nextCursor' in response).toBe(false)
  })

  it('rejects a relative cwd and a non-numeric cursor', async () => {
    const { server } = makeServer()
    await expect(server.listSessions({ params: { cwd: 'relative/path' } })).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
    })
    await expect(server.listSessions({ params: { cursor: 'opaque' } })).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
    })
    await expect(server.listSessions({ params: { cursor: '-1' } })).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
    })
  })

  it('titles from the name, else the bounded first line, else null', async () => {
    const longLine = 'x'.repeat(SESSION_TITLE_MAX_CHARS + 10)
    writeSession(CWD, 'named', [sessionInfo('Renamed session'), message('user', 'ignored', 3_000)])
    writeSession(CWD, 'derived', [message('user', `first line\nsecond line`, 2_000)])
    writeSession(CWD, 'long', [message('user', longLine, 1_000)])
    writeSession(CWD, 'bare', [])
    const { server } = makeServer()

    const sessions = await server.listSessions({ params: { cwd: CWD } })
    const titles = new Map(sessions.sessions.map((session) => [session.sessionId, session.title]))
    expect(titles.get('named')).toBe('Renamed session')
    expect(titles.get('derived')).toBe('first line')
    expect(titles.get('long')).toBe('x'.repeat(SESSION_TITLE_MAX_CHARS))
    expect(titles.get('bare')).toBeNull()
  })

  it('reports the cwd and the last activity as an ISO timestamp', async () => {
    writeSession(CWD, SESSION_ID, [message('user', 'hi', 5_000)])
    const { server } = makeServer()

    const response = await server.listSessions({ params: { cwd: CWD } })
    expect(response.sessions).toEqual([
      { sessionId: SESSION_ID, cwd: CWD, title: 'hi', updatedAt: new Date(5_000).toISOString() },
    ])
  })
})

// ── session/resume ────────────────────────────────────────────────────────────

describe('session/resume', () => {
  it('opens the stored file with --session and answers with the config options', async () => {
    const path = writeSession(CWD, SESSION_ID, [message('user', 'earlier', 1_000)])
    const { fake, server, sink, notify } = makeServer()

    const response = await server.resumeSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })

    expect(response.configOptions?.map((option) => option.id)).toEqual(['model', 'thought_level'])
    expect(fake.spawns).toEqual([{ cwd: CWD, args: [PI_SESSION_ARG, path] }])
    await flushAnnouncements()
    expect(notify).toHaveBeenCalledWith(acp.methods.client.session.update, {
      sessionId: SESSION_ID,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [...BUILTIN_COMMANDS, { name: 'review', description: 'Review code' }],
      },
    })
  })

  it('fails fast and stops the subprocess when Pi reports another session id', async () => {
    writeSession(CWD, 'stored-id')
    const { fake, server, sink } = makeServer()

    await expect(
      server.resumeSession({ params: { sessionId: 'stored-id', cwd: CWD }, sink }),
    ).rejects.toMatchObject({ code: JSONRPC_INTERNAL_ERROR })
    expect(fake.wasStopped()).toBe(true)
  })

  it('reports an unknown session as resource_not_found', async () => {
    const { fake, server, sink } = makeServer()
    await expect(server.resumeSession({ params: { sessionId: 'absent', cwd: CWD }, sink })).rejects.toMatchObject({
      code: JSONRPC_RESOURCE_NOT_FOUND,
    })
    expect(fake.spawns).toEqual([])
  })

  it('refuses a session whose header cwd is another directory, before spawning', async () => {
    // Placed in this cwd's directory (the encoding is lossy) but owned by another.
    const dir = sessionDirForCwd(root, CWD)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${FILE_TIMESTAMP}_${SESSION_ID}.jsonl`), `${JSON.stringify(header(SESSION_ID, OTHER_CWD))}\n`)
    const { fake, server, sink } = makeServer()

    await expect(server.resumeSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
      message: expect.stringContaining(OTHER_CWD),
    })
    expect(fake.spawns).toEqual([])
  })

  it('refuses a session stored under another cwd directory as belonging elsewhere, not as missing', async () => {
    writeSession(OTHER_CWD, SESSION_ID)
    const { fake, server, sink } = makeServer()

    await expect(server.resumeSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
      message: expect.stringContaining(OTHER_CWD),
    })
    expect(fake.spawns).toEqual([])
  })

  it('rejects a relative cwd without reading the store', async () => {
    const { fake, server, sink } = makeServer()
    await expect(
      server.resumeSession({ params: { sessionId: SESSION_ID, cwd: 'relative/path' }, sink }),
    ).rejects.toMatchObject({ code: JSONRPC_INVALID_PARAMS })
    expect(fake.spawns).toEqual([])
  })

  it('reuses a live session and re-announces its commands instead of opening a second subprocess', async () => {
    writeSession(CWD, SESSION_ID)
    const { fake, server, sink, notify } = makeServer()
    await startSession(server, sink)
    await flushAnnouncements()
    notify.mockClear()

    const response = await server.resumeSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })

    expect(response.configOptions).toBeDefined()
    expect(fake.spawns).toHaveLength(1)
    await flushAnnouncements()
    expect(notify).toHaveBeenCalledWith(
      acp.methods.client.session.update,
      expect.objectContaining({ update: expect.objectContaining({ sessionUpdate: 'available_commands_update' }) }),
    )
  })

  it('refuses to resume a live session into a different cwd', async () => {
    const { server, sink } = makeServer()
    await startSession(server, sink)

    await expect(
      server.resumeSession({ params: { sessionId: SESSION_ID, cwd: OTHER_CWD }, sink }),
    ).rejects.toMatchObject({ code: JSONRPC_INVALID_PARAMS, message: expect.stringContaining(CWD) })
  })
})

// ── session/load ──────────────────────────────────────────────────────────────

describe('session/load', () => {
  const HISTORY = [
    { role: 'user', content: 'what changed?', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'the parser' }], timestamp: 2 },
  ]

  it('sends every replayed update before the response', async () => {
    writeSession(CWD, SESSION_ID, [message('user', 'what changed?', 1_000)])
    const fake = makeFakePiClient(makeSpec({ messages: HISTORY }))
    const server = new PiAcpServer({
      launch: LAUNCH,
      rpcTimeoutMs: 1_000,
      sessionDirs: dirs,
      mcpExtensionPath: MCP_EXTENSION_PATH,
      hiddenCommands: new Set(),
      logStartupTiming: false,
      createPiClient: fake.createPiClient,
    })
    const app = server.register(acp.agent({ name: AGENT_NAME }))

    const timeline: string[] = []
    const response = await acp
      .client({ name: 'test-client' })
      .onNotification(acp.methods.client.session.update, (context) => {
        timeline.push(context.params.update.sessionUpdate)
      })
      .connectWith(app, async (context) => {
        await context.request(acp.methods.agent.initialize, INIT_REQUEST)
        const loaded = await context.request(acp.methods.agent.session.load, {
          sessionId: SESSION_ID,
          cwd: CWD,
          mcpServers: [],
        })
        timeline.push('response')
        return loaded
      })

    expect(timeline.slice(0, 3)).toEqual(['user_message_chunk', 'agent_message_chunk', 'response'])
    expect(response.configOptions?.map((option) => option.id)).toEqual(['model', 'thought_level'])
    expect(fake.spawns[0]?.args).toContain(PI_SESSION_ARG)
  })

  it('replays from the live subprocess without opening a second one', async () => {
    const { fake, server, sink, notify } = makeServer(makeSpec({ messages: HISTORY }))
    await startSession(server, sink)
    await flushAnnouncements()
    notify.mockClear()

    await server.loadSession({ params: { sessionId: SESSION_ID, cwd: CWD, mcpServers: [] }, sink })

    expect(fake.spawns).toHaveLength(1)
    expect(notify.mock.calls.map((call) => (call[1] as acp.SessionNotification).update.sessionUpdate)).toEqual([
      'user_message_chunk',
      'agent_message_chunk',
    ])
  })

  it('replays a shell call from its log, as many last lines as the server is set to', async () => {
    const logPath = join(root, 'sh-1.log')
    writeFileSync(logPath, 'compiling\nbuilt\n')
    const messages = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'sh', name: 'bash', arguments: { command: 'make' } }], timestamp: 1 },
      { role: 'toolResult', toolCallId: 'sh', toolName: 'bash', content: [{ type: 'text', text: 'built\n' }], details: { logPath, processId: 'sh-1' }, isError: false, timestamp: 2 },
    ]
    const fake = makeFakePiClient(makeSpec({ messages }))
    const server = new PiAcpServer({
      launch: LAUNCH,
      rpcTimeoutMs: 1_000,
      sessionDirs: dirs,
      mcpExtensionPath: MCP_EXTENSION_PATH,
      hiddenCommands: new Set(),
      logStartupTiming: false,
      createPiClient: fake.createPiClient,
      terminalReplay: { mode: 'tail', lines: 1, bytes: TERMINAL_REPLAY_BYTES_DEFAULT },
    })
    const notify = vi.fn(async () => {})
    const sink = v1ClientSink({ notify } as unknown as AgentContext)
    await startSession(server, sink)
    await flushAnnouncements()
    notify.mockClear()

    await server.loadSession({ params: { sessionId: SESSION_ID, cwd: CWD, mcpServers: [] }, sink })

    expect((notify.mock.calls[1] as unknown[] | undefined)?.[1]).toEqual({
      sessionId: SESSION_ID,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'sh', _meta: { terminal_output: { terminal_id: 'sh', data: 'built\n' } } },
    })
    // No backgrounded call and no cursors, so the session tree is never read.
    expect(fake.calls.some((call) => call['type'] === 'get_entries')).toBe(false)
  })

  it('replays a backgrounded shell call with the exit its entry stored', async () => {
    const logPath = join(root, 'sh-1.log')
    writeFileSync(logPath, 'listening\n')
    const details = { logPath, processId: 'sh-1', background: true }
    const messages = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'sh', name: 'bash', arguments: { command: 'serve' } }], timestamp: 1 },
      { role: 'toolResult', toolCallId: 'sh', toolName: 'bash', content: [{ type: 'text', text: 'Running in the background as sh-1' }], details, isError: false, timestamp: 2 },
    ]
    const exit = { processId: 'sh-1', toolCallId: 'sh', exitCode: 0, killed: false, durationMs: 1_000, logLines: 1, logCapped: false }
    const entries = [{ type: 'custom', customType: BASH_EXIT_CUSTOM_TYPE, data: exit, id: 'exit', parentId: null, timestamp: HEADER_TIME }]
    const { server, sink, notify } = makeServer(makeSpec({ messages, entries }))
    await startSession(server, sink)
    await flushAnnouncements()
    notify.mockClear()

    await server.loadSession({ params: { sessionId: SESSION_ID, cwd: CWD, mcpServers: [] }, sink })

    expect((notify.mock.calls.at(-1) as unknown[] | undefined)?.[1]).toEqual({
      sessionId: SESSION_ID,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'sh', _meta: { terminal_exit: { terminal_id: 'sh', exit_code: 0, signal: null } } },
    })
  })

  describe('of a live session with a running background terminal', () => {
    const CALL = { toolCallId: 'sh', toolName: 'bash', args: { command: 'serve' } }
    const EURO = Buffer.from('€')

    /** Prompts a turn whose shell call moves to the background with `one\n` in its log. */
    async function liveBackgroundSession() {
      const logPath = join(root, 'sh-1.log')
      writeFileSync(logPath, 'one\n')
      const details = { logPath, processId: 'sh-1' }
      const result = { content: [{ type: 'text', text: 'Running in the background as sh-1' }], details: { ...details, background: true } }
      const messages = [
        { role: 'assistant', content: [{ type: 'toolCall', id: CALL.toolCallId, name: CALL.toolName, arguments: CALL.args }], timestamp: 1 },
        { role: 'toolResult', toolCallId: CALL.toolCallId, toolName: CALL.toolName, ...result, isError: false, timestamp: 2 },
      ]
      const onPrompt: FakePiSpec['onPrompt'] = (emit) => {
        emit({ type: 'agent_start' } as never)
        emit({ type: 'tool_execution_start', ...CALL } as never)
        emit({ type: 'tool_execution_update', ...CALL, partialResult: { content: [], details } } as never)
        emit({ type: 'tool_execution_end', ...CALL, result, isError: false } as never)
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
        emit({ type: 'agent_settled', aborted: false } as never)
      }
      const live = makeServer(makeSpec({ messages, onPrompt }))
      await startSession(live.server, live.sink)
      await live.server.prompt({ params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT }, signal: new AbortController().signal, sink: live.sink })
      const load = () => live.server.loadSession({ params: { sessionId: SESSION_ID, cwd: CWD, mcpServers: [] }, sink: live.sink })
      return { ...live, logPath, result, load }
    }

    const terminalUpdates = (notify: ReturnType<typeof vi.fn>) =>
      (notify.mock.calls as unknown[][])
        .map((call) => (call[1] as { update: { sessionUpdate: string; toolCallId?: string; _meta?: Record<string, { data?: string }> } }).update)
        .filter((update) => update.toolCallId === CALL.toolCallId)

    /** The terminal as the client holds it: a snapshot replaces, a delta appends. */
    function clientTerminal(notify: ReturnType<typeof vi.fn>): string {
      let text = ''
      for (const update of terminalUpdates(notify)) {
        const snapshot = update._meta?.['terminal_output']?.data
        if (snapshot !== undefined) text = snapshot
        text += update._meta?.['terminal_output_delta']?.data ?? ''
      }
      return text
    }

    it('rebuilds the terminal exactly from the replay and the deltas after it', async () => {
      const { notify, logPath, load } = await liveBackgroundSession()
      // The tailer sends `two\n` and keeps back the first byte of a split character.
      appendFileSync(logPath, Buffer.concat([Buffer.from('two\n'), EURO.subarray(0, 1)]))
      await vi.waitFor(() => expect(clientTerminal(notify)).toBe('one\ntwo\n'))
      appendFileSync(logPath, Buffer.concat([EURO.subarray(1), Buffer.from('three\n')]))

      await load()
      appendFileSync(logPath, 'four\n')

      await vi.waitFor(() => expect(clientTerminal(notify)).toBe(readFileSync(logPath, 'utf8')))
      expect(clientTerminal(notify)).toBe('one\ntwo\n€three\nfour\n')
    })

    it('sends the output and exit that land during the replay after its frames, the exit once', async () => {
      const { fake, notify, logPath, result, load } = await liveBackgroundSession()
      notify.mockClear()
      const exit = { processId: 'sh-1', toolCallId: CALL.toolCallId, exitCode: 0, killed: false, durationMs: 1_000, logLines: 2, logCapped: false }
      let first = true
      notify.mockImplementation(async () => {
        if (!first) return
        first = false
        appendFileSync(logPath, 'two\n')
        // Long enough for the tailer's poll to come round while the replay is out.
        await new Promise((resolve) => setTimeout(resolve, TERMINAL_LOG_POLL_MS * 2))
        fake.emit({ type: 'entry_appended', entry: { type: 'custom', customType: BASH_EXIT_CUSTOM_TYPE, data: exit, id: 'exit', parentId: null, timestamp: HEADER_TIME } } as never)
      })

      await load()

      const meta = (key: string, value: unknown) => ({ sessionUpdate: 'tool_call_update', toolCallId: CALL.toolCallId, _meta: { [key]: value } })
      expect(terminalUpdates(notify)).toEqual([
        expect.objectContaining({ sessionUpdate: 'tool_call' }),
        meta('terminal_output', { terminal_id: CALL.toolCallId, data: 'one\n' }),
        { sessionUpdate: 'tool_call_update', toolCallId: CALL.toolCallId, status: 'completed', rawOutput: result, _meta: { acpStack: { backgrounded: true } } },
        meta('terminal_output_delta', { terminal_id: CALL.toolCallId, data: 'two\n' }),
        meta('terminal_exit', { terminal_id: CALL.toolCallId, exit_code: 0, signal: null }),
      ])
    })
  })

  describe('for a client that handles cursors', () => {
    // Pi replays the stored message objects themselves, which is what ids a replayed prompt.
    const STORED_TREE = [
      { type: 'message', id: 'u1', parentId: null, timestamp: HEADER_TIME, message: HISTORY[0] },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: HEADER_TIME, message: HISTORY[1] },
    ]
    const promptTurn: NonNullable<FakePiSpec['onPrompt']> = (emit) => {
      emit({ type: 'agent_start' } as never)
      emit({ type: 'message_end', message: { role: 'user', content: 'hi' } } as never)
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello' } } as never)
      emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
      emit({ type: 'agent_settled', aborted: false } as never)
    }

    async function loadWithCursors(entries: () => readonly unknown[]) {
      const sessionFile = writeSession(CWD, SESSION_ID, STORED_TREE)
      const spec = makeSpec({ messages: HISTORY, entries, onPrompt: promptTurn })
      const scenario = makeServer({ ...spec, state: { ...spec.state, sessionFile } })
      scenario.server.initialize(CURSORS_INIT_REQUEST)
      await scenario.server.loadSession({ params: { sessionId: SESSION_ID, cwd: CWD, mcpServers: [] }, sink: scenario.sink })
      const updates = () => scenario.notify.mock.calls.map((call) => (call[1] as acp.SessionNotification).update)
      return { ...scenario, updates }
    }

    it('sends the cursor before each user message right after its chunks', async () => {
      const { updates } = await loadWithCursors(() => STORED_TREE)

      expect(updates().slice(0, 3)).toEqual([
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'what changed?' }, messageId: 'u1' },
        {
          sessionUpdate: 'cursor_update',
          cursorId: `${CURSOR_ID_PREFIX}u1`,
          capabilities: { fork: {} },
          anchor: { type: 'user_message', messageId: 'u1', position: 'before' },
        },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the parser' }, messageId: expect.any(String) },
      ])
    })

    it("anchors the first live prompt's cursor after the last replayed message", async () => {
      let entries: readonly unknown[] = STORED_TREE
      const { server, sink, updates } = await loadWithCursors(() => entries)
      const replayedReply = updates().find((update) => update.sessionUpdate === 'agent_message_chunk')
      entries = [...STORED_TREE, treeMessage('u2', 'a1', 'user', 'hi'), treeMessage('a2', 'u2', 'assistant', 'Hello')]

      await server.prompt({ params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT }, signal: new AbortController().signal, sink })

      expect(updates().filter((update) => update.sessionUpdate === 'cursor_update').at(-1)).toEqual({
        sessionUpdate: 'cursor_update',
        cursorId: `${CURSOR_ID_PREFIX}u2`,
        capabilities: { fork: {} },
        anchor: { type: 'agent_message', messageId: (replayedReply as { messageId: string }).messageId, position: 'after' },
      })
    })
  })
})

// ── session/fork ──────────────────────────────────────────────────────────────

describe('session/fork', () => {
  /** A UUIDv7 in canonical form: version 7 and the RFC variant nibbles pinned. */
  const MINTED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  const TOOL_CALL = { type: 'toolCall', id: 'call', parentId: null, timestamp: HEADER_TIME, toolName: 'bash' }
  const SETTLED_TURN = [message('user', 'settled', 1_000), message('assistant', 'answered', 2_000)]
  const EXTENSION_COMMAND = { name: 'extcmd', description: 'ext', source: 'extension', sourceInfo: UNREAD_SOURCE_INFO }

  /** Pi's report of the in-flight prompt, the point at which its user entry lands. */
  const reportPrompt: NonNullable<FakePiSpec['onPrompt']> = (emit) =>
    emit({ type: 'message_end', message: { role: 'user', content: 'in flight', timestamp: 3_000 } } as never)

  /** The file a spawn opened with `--session`, plus the cwd it ran in. */
  function forkSpawn(fake: ReturnType<typeof makeFakePiClient>, index: number): { cwd: string; path: string } {
    const spawn = fake.spawns[index]
    if (spawn === undefined) throw new Error(`no spawn at index ${index}`)
    const path = spawn.args[spawn.args.indexOf(PI_SESSION_ARG) + 1]
    if (path === undefined) throw new Error(`the spawn at index ${index} carries no session file`)
    return { cwd: spawn.cwd, path }
  }

  function readEntries(path: string): Array<Record<string, unknown>> {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  it('writes the fork file, opens it with --session, and registers the new session', async () => {
    const parentPath = writeSession(CWD, SESSION_ID, [
      sessionInfo('Parent name'),
      message('user', 'earlier', 1_000),
      message('assistant', 'done', 2_000),
    ])
    const { fake, server, sink, notify } = makeServer(makeSpec({ sessionIdFromSessionFile: true }))

    const response = await server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })

    expect(response.sessionId).toMatch(MINTED_ID)
    expect(response.configOptions?.map((option) => option.id)).toEqual(['model', 'thought_level'])

    const spawn = forkSpawn(fake, 0)
    expect(spawn.cwd).toBe(CWD)
    expect(spawn.path.startsWith(sessionDirForCwd(root, CWD))).toBe(true)
    expect(basename(spawn.path).endsWith(`_${response.sessionId}.jsonl`)).toBe(true)

    // The whole tree is copied verbatim, so the fork carries the parent's name.
    const entries = readEntries(spawn.path)
    expect(entries[0]).toMatchObject({ id: response.sessionId, cwd: CWD, parentSession: parentPath })
    expect(entries.slice(1)).toEqual([
      sessionInfo('Parent name'),
      message('user', 'earlier', 1_000),
      message('assistant', 'done', 2_000),
    ])

    await flushAnnouncements()
    expect(notify).toHaveBeenCalledWith(acp.methods.client.session.update, {
      sessionId: response.sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [...BUILTIN_COMMANDS, { name: 'review', description: 'Review code' }],
      },
    })
    await expect(server.closeSession({ params: { sessionId: response.sessionId } })).resolves.toEqual({})
  })

  it('forks into another cwd, landing the file under that cwd directory', async () => {
    const parentPath = writeSession(CWD, SESSION_ID, [message('user', 'earlier', 1_000)])
    const { fake, server, sink } = makeServer(makeSpec({ sessionIdFromSessionFile: true }))

    const response = await server.forkSession({ params: { sessionId: SESSION_ID, cwd: OTHER_CWD }, sink })

    const spawn = forkSpawn(fake, 0)
    expect(spawn.cwd).toBe(OTHER_CWD)
    expect(spawn.path.startsWith(sessionDirForCwd(root, OTHER_CWD))).toBe(true)
    expect(readEntries(spawn.path)[0]).toEqual({
      type: 'session',
      version: 3,
      id: response.sessionId,
      timestamp: expect.any(String),
      cwd: OTHER_CWD,
      parentSession: parentPath,
    })
  })

  it('forks a live parent from its last settled turn, leaving the in-flight one out', async () => {
    const { fake, server, sink } = makeServer(makeSpec({ sessionIdFromSessionFile: true, onPrompt: reportPrompt }))
    await startSession(server, sink)
    writeSession(CWD, SESSION_ID, [...SETTLED_TURN, message('user', 'in flight', 3_000), TOOL_CALL])

    const turn = server.prompt({
      params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT },
      signal: new AbortController().signal,
      sink,
    })
    await Promise.resolve()
    await server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })

    expect(readEntries(forkSpawn(fake, 1).path).slice(1)).toEqual(SETTLED_TURN)

    await expect(server.closeSession({ params: { sessionId: SESSION_ID } })).resolves.toEqual({})
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
  })

  // Pi appends the prompt's user entry only once it reports the user message, so
  // until then the last user entry on disk opens a settled turn.
  it('keeps every settled entry of a live parent whose running turn Pi has not reported a prompt for', async () => {
    const { fake, server, sink } = makeServer(
      makeSpec({ sessionIdFromSessionFile: true, onPrompt: (emit) => emit({ type: 'agent_start' } as never) }),
    )
    await startSession(server, sink)
    writeSession(CWD, SESSION_ID, SETTLED_TURN)

    const turn = server.prompt({
      params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT },
      signal: new AbortController().signal,
      sink,
    })
    await Promise.resolve()
    await server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })

    expect(readEntries(forkSpawn(fake, 1).path).slice(1)).toEqual(SETTLED_TURN)

    await expect(server.closeSession({ params: { sessionId: SESSION_ID } })).resolves.toEqual({})
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it('reads the turn state before the file, so a prompt Pi reports in between is in the snapshot it cuts', async () => {
    const { fake, server, sink } = makeServer(makeSpec({ sessionIdFromSessionFile: true }))
    await startSession(server, sink)
    const parentPath = writeSession(CWD, SESSION_ID, SETTLED_TURN)

    const turn = server.prompt({
      params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT },
      signal: new AbortController().signal,
      sink,
    })
    const readFlag = Object.getOwnPropertyDescriptor(SessionConnection.prototype, 'hasUnsettledTurnInStore')?.get
    if (readFlag === undefined) throw new Error('SessionConnection has no hasUnsettledTurnInStore getter')
    // Pi appends the prompt and then reports it, landing between the fork's two reads.
    const flag = vi
      .spyOn(SessionConnection.prototype, 'hasUnsettledTurnInStore', 'get')
      .mockImplementationOnce(function (this: SessionConnection) {
        appendFileSync(parentPath, `${JSON.stringify(message('user', 'in flight', 3_000))}\n`)
        reportPrompt(fake.emit)
        return readFlag.call(this)
      })
    await server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })
    flag.mockRestore()

    expect(readEntries(forkSpawn(fake, 1).path).slice(1)).toEqual(SETTLED_TURN)

    await expect(server.closeSession({ params: { sessionId: SESSION_ID } })).resolves.toEqual({})
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it('keeps the whole turn of a live parent that settled while its prompt still reads usage', async () => {
    let statsRequested!: () => void
    const requested = new Promise<void>((resolve) => {
      statsRequested = resolve
    })
    let releaseStats!: () => void
    const released = new Promise<void>((resolve) => {
      releaseStats = resolve
    })
    const { fake, server, sink } = makeServer(
      makeSpec({
        sessionIdFromSessionFile: true,
        onPrompt: (emit) => {
          emit({ type: 'agent_start' } as never)
          reportPrompt(emit)
          emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
          emit({ type: 'agent_settled', aborted: false } as never)
        },
        // Read 0 is the turn's baseline; only the end-of-turn read is held.
        onSessionStats: (read) => {
          if (read === 0) return Promise.resolve()
          statsRequested()
          return released
        },
      }),
    )
    await startSession(server, sink)
    const whole = [...SETTLED_TURN, message('user', 'in flight', 3_000), message('assistant', 'done', 4_000)]
    writeSession(CWD, SESSION_ID, whole)

    const turn = server.prompt({
      params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT },
      signal: new AbortController().signal,
      sink,
    })
    await requested
    await server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })

    expect(readEntries(forkSpawn(fake, 1).path).slice(1)).toEqual(whole)

    releaseStats()
    await expect(turn).resolves.toEqual({ stopReason: 'end_turn', usage: DEFAULT_TURN_USAGE })
  })

  it('keeps every settled entry of a live parent waiting out an extension command that runs no turn', async () => {
    const { fake, server, sink } = makeServer(
      makeSpec({ sessionIdFromSessionFile: true, commands: [...COMMANDS, EXTENSION_COMMAND] }),
    )
    await startSession(server, sink)
    writeSession(CWD, SESSION_ID, SETTLED_TURN)

    const turn = server.prompt({
      params: { sessionId: SESSION_ID, prompt: [{ type: 'text', text: `/${EXTENSION_COMMAND.name}` }] },
      signal: new AbortController().signal,
      sink,
    })
    await Promise.resolve()
    await server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })

    expect(readEntries(forkSpawn(fake, 1).path).slice(1)).toEqual(SETTLED_TURN)

    await expect(server.closeSession({ params: { sessionId: SESSION_ID } })).resolves.toEqual({})
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
  })

  it('reports an unknown parent, and a parent Pi never flushed, as resource_not_found', async () => {
    const { fake, server, sink } = makeServer()

    await expect(server.forkSession({ params: { sessionId: 'absent', cwd: CWD }, sink })).rejects.toMatchObject({
      code: JSONRPC_RESOURCE_NOT_FOUND,
    })

    await startSession(server, sink)
    await expect(server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })).rejects.toMatchObject({
      code: JSONRPC_RESOURCE_NOT_FOUND,
    })
    expect(fake.spawns).toHaveLength(1)
  })

  it('rejects a relative cwd without reading the store', async () => {
    const { fake, server, sink } = makeServer()
    await expect(
      server.forkSession({ params: { sessionId: SESSION_ID, cwd: 'relative/path' }, sink }),
    ).rejects.toMatchObject({ code: JSONRPC_INVALID_PARAMS })
    expect(fake.spawns).toEqual([])
  })

  it('fails fast, stops the subprocess and removes the fork file when Pi opens the fork under another id', async () => {
    writeSession(CWD, SESSION_ID, [message('user', 'earlier', 1_000)])
    const { fake, server, sink } = makeServer()

    await expect(server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD }, sink })).rejects.toMatchObject({
      code: JSONRPC_INTERNAL_ERROR,
    })
    expect(fake.wasStopped()).toBe(true)
    expect(existsSync(forkSpawn(fake, 0).path)).toBe(false)
  })

  // ── Cursor forks ────────────────────────────────────────────────────────────

  // A Pi-side fork left u2/a2 abandoned; the active branch retried from a1.
  const FIRST_PROMPT = treeMessage('u1', null, 'user', 'first')
  const FIRST_ANSWER = treeMessage('a1', 'u1', 'assistant', 'answer one')
  const PARENT_TREE = [
    FIRST_PROMPT,
    FIRST_ANSWER,
    treeMessage('u2', 'a1', 'user', 'abandoned'),
    treeMessage('a2', 'u2', 'assistant', 'abandoned answer'),
    treeMessage('u3', 'a1', 'user', 'retry'),
    treeMessage('a3', 'u3', 'assistant', 'answer three'),
  ]

  function forkAt(server: PiAcpServer, sink: ClientSink, cursorId: string | null) {
    return server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD, cursorId }, sink })
  }

  it('keeps only the ancestor path before the user message a cursor names', async () => {
    writeSession(CWD, SESSION_ID, PARENT_TREE)
    const { fake, server, sink } = makeServer(makeSpec({ sessionIdFromSessionFile: true }))

    const response = await forkAt(server, sink, `${CURSOR_ID_PREFIX}u3`)

    expect(readEntries(forkSpawn(fake, 0).path).slice(1)).toEqual([FIRST_PROMPT, FIRST_ANSWER])
    await expect(server.closeSession({ params: { sessionId: response.sessionId } })).resolves.toEqual({})
  })

  it('copies the whole tree for a null cursor id', async () => {
    writeSession(CWD, SESSION_ID, PARENT_TREE)
    const { fake, server, sink } = makeServer(makeSpec({ sessionIdFromSessionFile: true }))

    const response = await forkAt(server, sink, null)

    expect(readEntries(forkSpawn(fake, 0).path).slice(1)).toEqual(PARENT_TREE)
    await expect(server.closeSession({ params: { sessionId: response.sessionId } })).resolves.toEqual({})
  })

  it('returns the cursor id before the prompt just stored on its response, and forks at it', async () => {
    // The client holds nothing of the earlier turn, so no cursor_update can anchor.
    const storedTree = [FIRST_PROMPT, FIRST_ANSWER, treeMessage('u2', 'a1', 'user', 'in flight')]
    const parentPath = writeSession(CWD, SESSION_ID, storedTree)
    const spec = makeSpec({
      sessionIdFromSessionFile: true,
      entries: storedTree,
      onPrompt: (emit) => {
        emit({ type: 'agent_start' } as never)
        reportPrompt(emit)
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
        emit({ type: 'agent_settled', aborted: false } as never)
      },
    })
    const { fake, server, sink } = makeServer({ ...spec, state: { ...spec.state, sessionFile: parentPath } })
    server.initialize(CURSORS_INIT_REQUEST)
    await startSession(server, sink)

    const response = await server.prompt({ params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT }, signal: new AbortController().signal, sink })
    expect(response._meta).toEqual({ acpStack: { promptCursorId: `${CURSOR_ID_PREFIX}u2` } })

    await forkAt(server, sink, `${CURSOR_ID_PREFIX}u2`)
    expect(readEntries(forkSpawn(fake, 1).path).slice(1)).toEqual([FIRST_PROMPT, FIRST_ANSWER])
  })

  it('forks a cursor fork again at a prompt its parent announced', async () => {
    writeSession(CWD, SESSION_ID, [...PARENT_TREE, treeMessage('u4', 'a3', 'user', 'fourth'), treeMessage('a4', 'u4', 'assistant', 'answer four')])
    const { fake, server, sink } = makeServer(makeSpec({ sessionIdFromSessionFile: true }))

    const child = await forkAt(server, sink, `${CURSOR_ID_PREFIX}u4`)
    await server.forkSession({ params: { sessionId: child.sessionId, cwd: CWD, cursorId: `${CURSOR_ID_PREFIX}u3` }, sink })

    expect(readEntries(forkSpawn(fake, 1).path).slice(1)).toEqual([FIRST_PROMPT, FIRST_ANSWER])
  })

  it.each([
    ['names no entry', `${CURSOR_ID_PREFIX}absent`],
    ['lacks the cursor prefix', 'u3'],
    ['names an assistant entry', `${CURSOR_ID_PREFIX}a1`],
    ['names a prompt on an abandoned branch', `${CURSOR_ID_PREFIX}u2`],
  ])('rejects a cursor id that %s, writing no fork file and spawning nothing', async (_case, cursorId) => {
    const parentPath = writeSession(CWD, SESSION_ID, PARENT_TREE)
    const { fake, server, sink } = makeServer(makeSpec({ sessionIdFromSessionFile: true }))

    await expect(forkAt(server, sink, cursorId)).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
      message: expect.stringContaining(cursorId),
    })
    expect(readdirSync(sessionDirForCwd(root, CWD))).toEqual([basename(parentPath)])
    expect(fake.spawns).toEqual([])
  })

  // ── Fork instructions ───────────────────────────────────────────────────────

  const INSTRUCTIONS = 'This is a side session. Read, search and answer by default.'

  function forkWithInstructions(server: PiAcpServer, sink: ClientSink, forkInstructions: unknown) {
    return server.forkSession({ params: { sessionId: SESSION_ID, cwd: CWD, _meta: { acpStack: { forkInstructions } } }, sink })
  }

  it('ends the fork with the instructions as a hidden entry under its leaf, which a replay leaves out', async () => {
    writeSession(CWD, SESSION_ID, PARENT_TREE)
    // What Pi answers for the fork: the active branch, then the instructions as a custom message.
    const spec = makeSpec({
      sessionIdFromSessionFile: true,
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: [{ type: 'text', text: 'answer one' }] },
        { role: 'user', content: 'retry' },
        { role: 'assistant', content: [{ type: 'text', text: 'answer three' }] },
        { role: 'custom', customType: FORK_INSTRUCTIONS_ENTRY_TYPE, content: INSTRUCTIONS, display: false, timestamp: 1 },
      ] as never,
      entries: () => readEntries(forkSpawn(fake, 0).path).slice(1),
    })
    const { fake, server, sink, notify } = makeServer(spec)
    server.initialize(CURSORS_INIT_REQUEST)

    const fork = await forkWithInstructions(server, sink, INSTRUCTIONS)
    expect(readEntries(forkSpawn(fake, 0).path).slice(1)).toEqual([
      ...PARENT_TREE,
      {
        type: 'custom_message',
        customType: FORK_INSTRUCTIONS_ENTRY_TYPE,
        content: INSTRUCTIONS,
        display: false,
        id: expect.any(String),
        parentId: 'a3',
        timestamp: expect.any(String),
      },
    ])

    await flushAnnouncements()
    notify.mockClear()
    await server.loadSession({ params: { sessionId: fork.sessionId, cwd: CWD, mcpServers: [] }, sink })
    const updates = notify.mock.calls.map((call) => (call[1] as acp.SessionNotification).update)
    expect(updates.map((update) => update.sessionUpdate)).toEqual([
      'user_message_chunk',
      'cursor_update',
      'agent_message_chunk',
      'user_message_chunk',
      'cursor_update',
      'agent_message_chunk',
    ])
    expect(updates.flatMap((update) => (update.sessionUpdate === 'cursor_update' ? [update.cursorId] : []))).toEqual([
      `${CURSOR_ID_PREFIX}u1`,
      `${CURSOR_ID_PREFIX}u3`,
    ])
  })

  it.each([
    ['empty', ''],
    ['null', null],
  ])('writes no entry for %s instructions', async (_case, forkInstructions) => {
    writeSession(CWD, SESSION_ID, PARENT_TREE)
    const { fake, server, sink } = makeServer(makeSpec({ sessionIdFromSessionFile: true }))

    await forkWithInstructions(server, sink, forkInstructions)

    expect(readEntries(forkSpawn(fake, 0).path).slice(1)).toEqual(PARENT_TREE)
  })

  it.each([
    ['are not a string', 42],
    ['exceed the byte limit', 'é'.repeat(FORK_INSTRUCTIONS_MAX_BYTES / 2 + 1)],
  ])('rejects instructions that %s, writing no fork file and spawning nothing', async (_case, forkInstructions) => {
    const parentPath = writeSession(CWD, SESSION_ID, PARENT_TREE)
    const { fake, server, sink } = makeServer(makeSpec({ sessionIdFromSessionFile: true }))

    await expect(forkWithInstructions(server, sink, forkInstructions)).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
      message: expect.stringContaining('forkInstructions'),
    })
    expect(readdirSync(sessionDirForCwd(root, CWD))).toEqual([basename(parentPath)])
    expect(fake.spawns).toEqual([])
  })
})

// ── session/close ─────────────────────────────────────────────────────────────

describe('session/close', () => {
  it('resolves a prompt in flight as cancelled and drops the session', async () => {
    const { fake, server, sink } = makeServer(
      makeSpec({ onPrompt: (emit) => emit({ type: 'agent_start' } as never) }),
    )
    await startSession(server, sink)

    const turn = server.prompt({
      params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT },
      signal: new AbortController().signal,
      sink,
    })
    await Promise.resolve()
    await expect(server.closeSession({ params: { sessionId: SESSION_ID } })).resolves.toEqual({})

    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
    expect(fake.wasStopped()).toBe(true)
    await expect(
      server.prompt({ params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT }, signal: new AbortController().signal, sink }),
    ).rejects.toMatchObject({ code: JSONRPC_INVALID_PARAMS, message: expect.stringContaining('unknown session') })
  })

  it('rejects an unknown session with invalid params', async () => {
    const { server } = makeServer()
    await expect(server.closeSession({ params: { sessionId: 'absent' } })).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
    })
  })
})

// ── session/delete ────────────────────────────────────────────────────────────

describe('session/delete', () => {
  it('unlinks the stored file', async () => {
    const path = writeSession(CWD, SESSION_ID, [message('user', 'hi', 1_000)])
    const { server } = makeServer()

    await expect(server.deleteSession({ params: { sessionId: SESSION_ID } })).resolves.toEqual({})
    expect(existsSync(path)).toBe(false)
  })

  it("removes the session's bash log directory with its file", async () => {
    const path = writeSession(CWD, SESSION_ID, [message('user', 'hi', 1_000)])
    const logDir = bashLogDir(path, SESSION_ID, tmpdir())
    mkdirSync(logDir)
    writeFileSync(join(logDir, 'sh-1.log'), 'out\n')
    const { server } = makeServer()

    await server.deleteSession({ params: { sessionId: SESSION_ID } })
    expect(existsSync(logDir)).toBe(false)
  })

  it('closes a live session before unlinking', async () => {
    const path = writeSession(CWD, SESSION_ID)
    const { fake, server, sink } = makeServer()
    await startSession(server, sink)

    await server.deleteSession({ params: { sessionId: SESSION_ID } })

    expect(fake.wasStopped()).toBe(true)
    expect(existsSync(path)).toBe(false)
    await expect(
      server.prompt({ params: { sessionId: SESSION_ID, prompt: HELLO_PROMPT }, signal: new AbortController().signal, sink }),
    ).rejects.toMatchObject({ code: JSONRPC_INVALID_PARAMS })
  })

  it('closes a live session that has no file and answers {}', async () => {
    const { fake, server, sink } = makeServer()
    await startSession(server, sink)

    await expect(server.deleteSession({ params: { sessionId: SESSION_ID } })).resolves.toEqual({})
    expect(fake.wasStopped()).toBe(true)
    // Dropped: close is invalid_params on an unregistered session.
    await expect(server.closeSession({ params: { sessionId: SESSION_ID } })).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
    })
  })

  it('surfaces an ambiguous id as an internal error naming the candidates', async () => {
    const first = writeSession(CWD, SESSION_ID)
    const second = writeSession(OTHER_CWD, SESSION_ID)
    const { fake, server, sink } = makeServer()
    await startSession(server, sink)
    const app = server.register(acp.agent({ name: AGENT_NAME }))

    const error = await acp.client({ name: 'test-client' }).connectWith(app, async (context) => {
      await context.request(acp.methods.agent.initialize, INIT_REQUEST)
      return await context
        .request(acp.methods.agent.session.delete, { sessionId: SESSION_ID })
        .then(() => undefined, (caught: unknown) => caught)
    })

    expect(error).toMatchObject({ code: JSONRPC_INTERNAL_ERROR })
    expect((error as Error).message).toContain('matches 2 session files')
    expect(existsSync(first) && existsSync(second)).toBe(true)
    expect(fake.wasStopped()).toBe(false)
    await expect(server.closeSession({ params: { sessionId: SESSION_ID } })).resolves.toEqual({})
  })
})
