import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AgentToolResult, ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BASH_EXIT_CUSTOM_TYPE, BASH_KILL_COMMAND, BASH_LOG_CAP_MARKER, BASH_STATUS_KEY, ENV_BASH_AUTO_BACKGROUND_SECONDS } from '../constants.js'
import { type BackgroundBashOptions, createBackgroundBash } from '../extensions/backgroundBash.js'

const SESSION_ID = 'sess-1'
const WAIT = { timeout: 5_000, interval: 20 }

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void

interface Session {
  readonly calls: string[]
  readonly entries: { customType: string; data: unknown }[]
  readonly messages: { message: { content: unknown; details: unknown }; options: unknown }[]
  readonly statuses: (string | undefined)[]
  logPath(processId: string): string
  command(name: string, args: string): Promise<void>
  run(tool: string, params: object, options?: { signal?: AbortSignal; onUpdate?: (partial: AgentToolResult<unknown>) => void }): Promise<AgentToolResult<unknown>>
  shutdown(): Promise<void>
}

let root: string
let savedThreshold: string | undefined
const sessions: Session[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-acp-background-bash-'))
  savedThreshold = process.env[ENV_BASH_AUTO_BACKGROUND_SECONDS]
})

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.shutdown()))
  rmSync(root, { recursive: true, force: true })
  if (savedThreshold === undefined) delete process.env[ENV_BASH_AUTO_BACKGROUND_SECONDS]
  else process.env[ENV_BASH_AUTO_BACKGROUND_SECONDS] = savedThreshold
})

async function startSession(threshold = '120', options: BackgroundBashOptions = {}, settings: object = {}): Promise<Session> {
  process.env[ENV_BASH_AUTO_BACKGROUND_SECONDS] = threshold
  const handlers = new Map<string, Handler>()
  const tools = new Map<string, ToolDefinition>()
  const commands = new Map<string, (args: string) => Promise<void>>()
  let runs = 0
  const session: Session = {
    calls: [],
    entries: [],
    messages: [],
    statuses: [],
    logPath: (processId) => join(root, 'session.bash', `${processId}.log`),
    command: async (name, args) => {
      const handler = commands.get(name)
      if (handler === undefined) throw new Error(`no command ${name}`)
      await handler(args)
    },
    run: (name, params, { signal, onUpdate } = {}) => {
      const tool = tools.get(name)
      if (tool === undefined) throw new Error(`no tool ${name}`)
      return tool.execute(`call-${name}-${runs++}`, params as never, signal, onUpdate, ctx)
    },
    shutdown: async () => {
      await handlers.get('session_shutdown')?.({ type: 'session_shutdown', reason: 'quit' }, ctx)
    },
  }
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerCommand: (name: string, options: { handler: (args: string) => Promise<void> }) => commands.set(name, options.handler),
    getSettings: () => settings,
    appendEntry: (customType: string, data: unknown) => {
      session.calls.push('appendEntry')
      session.entries.push({ customType, data })
    },
    sendMessage: (message: { content: unknown; details: unknown }, options: unknown) => {
      session.calls.push('sendMessage')
      session.messages.push({ message, options })
    },
  } as unknown as ExtensionAPI
  const ctx = {
    cwd: root,
    sessionManager: { getSessionFile: () => join(root, 'session.jsonl'), getSessionId: () => SESSION_ID },
    ui: { setStatus: (key: string, text: string | undefined) => key === BASH_STATUS_KEY && session.statuses.push(text) },
    model: undefined,
  } as unknown as ExtensionToolContext
  createBackgroundBash(pi, options)
  await handlers.get('session_start')?.({ type: 'session_start', reason: 'startup' }, ctx)
  sessions.push(session)
  return session
}

function textOf(result: AgentToolResult<unknown>): string {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
}

function lines(from: number, to: number): string {
  return Array.from({ length: to - from + 1 }, (_, index) => `${from + index}\n`).join('')
}

describe('background bash: foreground calls', () => {
  it('returns Pi truncated text while the log keeps every line', async () => {
    const session = await startSession()
    const partials: AgentToolResult<unknown>[] = []
    let logExisted = false
    const onUpdate = (partial: AgentToolResult<unknown>): void => {
      if (partials.push(partial) === 1) logExisted = existsSync(session.logPath('sh-1'))
    }
    const result = await session.run('bash', { command: 'seq 1 5000' }, { onUpdate })
    const ids = { logPath: session.logPath('sh-1'), processId: 'sh-1' }
    expect(partials[0]).toEqual({ content: [], details: ids })
    expect(logExisted).toBe(true)
    expect(textOf(result)).toContain('[Showing lines 3001-5000 of 5000.')
    expect(result.details).toMatchObject({ ...ids, truncation: { truncated: true } })
    expect(readFileSync(ids.logPath, 'utf8')).toBe(lines(1, 5000))
  })

  it('returns a failure as an error result with its details', async () => {
    const session = await startSession()
    const result = await session.run('bash', { command: 'echo oops; exit 3' })
    expect(result).toMatchObject({ isError: true, details: { processId: 'sh-1' } })
    expect(textOf(result)).toBe('oops\n\n\nCommand exited with code 3')
  })

  it('returns an abort through the turn signal as an error result, not a throw', async () => {
    const session = await startSession()
    const turn = new AbortController()
    setTimeout(() => turn.abort(), 100)
    const result = await session.run('bash', { command: 'echo started; sleep 60' }, { signal: turn.signal })
    expect(result).toMatchObject({ isError: true, details: { processId: 'sh-1', logPath: session.logPath('sh-1') } })
    expect(textOf(result)).toMatch(/Command aborted$/)
  })

  it('runs every command after the shell command prefix setting, like Pi bash', async () => {
    const session = await startSession('120', {}, { shellCommandPrefix: 'export GREETING=hello' })
    expect(textOf(await session.run('bash', { command: 'echo "$GREETING"' }))).toBe('hello\n')
  })

  it('keeps two concurrent calls in their own logs', async () => {
    const session = await startSession()
    const [slow, fast] = await Promise.all([
      session.run('bash', { command: 'echo slow; sleep 0.2; echo slower' }),
      session.run('bash', { command: 'echo fast' }),
    ])
    expect(slow.details).toMatchObject({ processId: 'sh-1' })
    expect(fast.details).toMatchObject({ processId: 'sh-2' })
    expect(readFileSync(session.logPath('sh-1'), 'utf8')).toBe('slow\nslower\n')
    expect(readFileSync(session.logPath('sh-2'), 'utf8')).toBe('fast\n')
  })
})

describe('background bash: background processes', () => {
  it('moves a command past the threshold to the background, then reports its exit as an entry and a message', async () => {
    const session = await startSession('1')
    // Runs until the test releases it, so the threshold has no race margin.
    const release = join(root, 'release')
    const command = `echo start; until [ -e '${release}' ]; do sleep 0.05; done; echo done`
    const result = await session.run('bash', { command })
    expect(result).toEqual({
      content: [
        {
          type: 'text',
          text: 'Running in the background as sh-1 (still running after 1 s). Output so far, last 1 lines:\nstart\nYou will get a message when it exits. Use bash_output, bash_wait or bash_kill with this id.',
        },
      ],
      details: { logPath: session.logPath('sh-1'), processId: 'sh-1', background: true },
      isError: false,
    })
    expect(session.statuses).toEqual(['1 running'])
    writeFileSync(release, '')
    await vi.waitFor(() => expect(session.messages).toHaveLength(1), WAIT)
    expect(session.calls).toEqual(['appendEntry', 'sendMessage'])
    expect(session.entries[0]).toEqual({
      customType: BASH_EXIT_CUSTOM_TYPE,
      data: { processId: 'sh-1', toolCallId: 'call-bash-0', exitCode: 0, killed: false, durationMs: expect.any(Number), logLines: 2, logCapped: false },
    })
    expect(session.messages[0]?.options).toEqual({ deliverAs: 'steer', triggerTurn: true })
    const content = String(session.messages[0]?.message.content)
    expect(content.startsWith(`Background command sh-1 (${command}) exited with code 0 after `)).toBe(true)
    expect(content.endsWith(' s. Last lines:\nstart\ndone\nFull output: bash_output id=sh-1.')).toBe(true)
    expect(session.statuses).toEqual(['1 running', undefined])
  })

  it('pages a background log by offset, limit and pattern', async () => {
    const session = await startSession()
    const started = await session.run('bash', { command: 'seq 1 500', background: true })
    expect(textOf(started)).toMatch(/^Running in the background as sh-1 \(started in the background\)/)
    await session.run('bash_wait', { id: 'sh-1' })
    expect(textOf(await session.run('bash_output', { id: 'sh-1' }))).toBe(`Lines 301-500 of 500 for sh-1, exited\n${lines(301, 500).trimEnd()}`)
    expect(textOf(await session.run('bash_output', { id: 'sh-1', offset: 10, limit: 3 }))).toBe('Lines 10-12 of 500 for sh-1, exited\n10\n11\n12')
    expect(textOf(await session.run('bash_output', { id: 'sh-1', pattern: '^4\\d$' }))).toBe(
      `Lines 1-10 of 500 (matching 10) for sh-1, exited\n${lines(40, 49).trimEnd()}`,
    )
    const invalid = await session.run('bash_output', { id: 'sh-1', pattern: '(' })
    expect(invalid.isError).toBe(true)
    expect(textOf(invalid)).toMatch(/^bash_output: invalid pattern "\("/)
  })

  it('counts blank lines in a page header like any other line', async () => {
    const session = await startSession()
    await session.run('bash', { command: 'echo' })
    await session.run('bash', { command: "printf 'foo\\n\\n'" })
    expect(textOf(await session.run('bash_output', { id: 'sh-1' }))).toBe('Lines 1-1 of 1 for sh-1, exited\n')
    expect(textOf(await session.run('bash_output', { id: 'sh-2' }))).toBe('Lines 1-2 of 2 for sh-2, exited\nfoo\n')
  })

  it('never moves a call whose turn is already cancelled to the background', async () => {
    const session = await startSession()
    const turn = new AbortController()
    turn.abort()
    const result = await session.run('bash', { command: 'sleep 60', background: true }, { signal: turn.signal })
    expect(result).toMatchObject({ isError: true, details: { processId: 'sh-1' } })
    expect(textOf(result)).toMatch(/Command aborted$/)
    expect(session.calls).toEqual([])
  })

  it('kills a background process and reports it killed', async () => {
    const session = await startSession()
    await session.run('bash', { command: 'sleep 60', background: true })
    expect(textOf(await session.run('bash_kill', { id: 'sh-1' }))).toMatch(/^sh-1 was killed\./)
    await vi.waitFor(() => expect(session.entries).toHaveLength(1), WAIT)
    expect(session.entries[0]?.data).toMatchObject({ exitCode: null, killed: true })
  })

  it('kills a background process by its tool call id through the hidden command, leaving others and ended ones alone', async () => {
    const logged = vi.spyOn(console, 'error')
    const session = await startSession()
    await session.run('bash', { command: 'sleep 60', background: true })
    await session.run('bash', { command: 'sleep 60', background: true })
    await session.command(BASH_KILL_COMMAND, JSON.stringify({ toolCallId: 'call-bash-0' }))
    await vi.waitFor(() => expect(session.entries).toHaveLength(1), WAIT)
    expect(session.entries[0]?.data).toMatchObject({ processId: 'sh-1', toolCallId: 'call-bash-0', exitCode: null, killed: true })
    await session.command(BASH_KILL_COMMAND, JSON.stringify({ toolCallId: 'call-bash-0' }))
    await session.command(BASH_KILL_COMMAND, JSON.stringify({ toolCallId: 'call-unknown' }))
    await expect(session.command(BASH_KILL_COMMAND, 'private-argument')).rejects.toThrow(/^pi-acp-bash-kill: the argument is not a JSON object/)
    expect(textOf(await session.run('bash_list', {}))).toMatch(/^sh-2 {2}background {2}.+\nsh-1 {2}killed {2}/)
    expect(logged).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  it('waits for a process up to the timeout, then until it ends', async () => {
    const session = await startSession()
    await session.run('bash', { command: 'sleep 1; echo finished', background: true })
    expect(textOf(await session.run('bash_wait', { id: 'sh-1', timeout: 0.1 }))).toMatch(/^sh-1 is running\./)
    expect(textOf(await session.run('bash_wait', { id: 'sh-1', timeout: 5 }))).toBe('sh-1 exited with code 0. Last 1 lines:\nfinished')
  })

  it('applies a model-given timeout in the background and reports only its status line', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const session = await startSession()
    await session.run('bash', { command: 'echo private-output; sleep 5', timeout: 1, background: true })
    await vi.waitFor(() => expect(session.messages).toHaveLength(1), WAIT)
    expect(session.entries[0]?.data).toMatchObject({ exitCode: null, killed: false })
    expect(session.messages[0]?.message.content).toMatch(/^Background command sh-1 \(.+\) exited \(Command timed out after 1 seconds\) after /)
    expect(textOf(await session.run('bash_wait', { id: 'sh-1' }))).toMatch(/^sh-1 exited \(Command timed out after 1 seconds\)\./)
    expect(logged.mock.calls).toEqual([[expect.stringMatching(/background bash: sh-1: Command timed out after 1 seconds$/)]])
    logged.mockRestore()
  })

  it('stops running processes at session shutdown without an entry or a message', async () => {
    const session = await startSession()
    await session.run('bash', { command: 'sleep 60', background: true })
    await session.shutdown()
    expect(textOf(await session.run('bash_list', {}))).toMatch(/^sh-1 {2}killed {2}/)
    expect(session.calls).toEqual([])
    expect(session.statuses).toEqual(['1 running', undefined])
    expect(textOf(await session.run('bash', { command: 'echo late' }))).toBe('bash: the session is shutting down')
    expect(existsSync(session.logPath('sh-2'))).toBe(false)
  })
})

describe('background bash: log limits and relaunch', () => {
  it('stops one log at its cap with a single marker while the process runs to its exit', async () => {
    const maxLogBytesPerProcess = 1_000
    const session = await startSession('120', { maxLogBytesPerProcess })
    await session.run('bash', { command: 'seq 1 2000', background: true })
    await vi.waitFor(() => expect(session.entries).toHaveLength(1), WAIT)
    expect(session.entries[0]?.data).toMatchObject({ exitCode: 0, logCapped: true })
    const log = readFileSync(session.logPath('sh-1'), 'utf8')
    expect(log.split(BASH_LOG_CAP_MARKER)).toHaveLength(2)
    expect(statSync(session.logPath('sh-1')).size).toBe(maxLogBytesPerProcess + Buffer.byteLength(`\n${BASH_LOG_CAP_MARKER}\n`))
  })

  it('deletes the oldest ended log over the session cap and keeps a running one', async () => {
    const session = await startSession('120', { maxLogBytesPerSession: 100 })
    await session.run('bash', { command: 'seq 1 100' })
    await session.run('bash', { command: 'seq 101 200; sleep 60', background: true })
    await vi.waitFor(() => expect(readFileSync(session.logPath('sh-2'), 'utf8')).toBe(lines(101, 200)), WAIT)
    await session.run('bash', { command: 'echo next' })
    expect(existsSync(session.logPath('sh-1'))).toBe(false)
    expect(existsSync(session.logPath('sh-2'))).toBe(true)
    expect(textOf(await session.run('bash_output', { id: 'sh-1' }))).toBe('bash_output: no process sh-1 in this session')
  })

  it('continues ids after a relaunch and serves the earlier logs as ended', async () => {
    const first = await startSession()
    await first.run('bash', { command: 'echo before' })
    await first.shutdown()
    const second = await startSession()
    expect((await second.run('bash', { command: 'echo after' })).details).toMatchObject({ processId: 'sh-2' })
    expect(textOf(await second.run('bash_output', { id: 'sh-1' }))).toBe('Lines 1-1 of 1 for sh-1, ended\nbefore')
    expect(textOf(await second.run('bash_list', {}))).toMatch(/^sh-2 {2}exited 0 {2}.+ {2}1 lines {2}echo after\nsh-1 {2}ended$/)
    const traversal = await second.run('bash_output', { id: '../x' })
    expect({ isError: traversal.isError, text: textOf(traversal) }).toEqual({ isError: true, text: 'bash_output: no process ../x in this session' })
  })
})
