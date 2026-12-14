import { createReadStream, createWriteStream, existsSync, readdirSync, type WriteStream } from 'node:fs'
import { appendFile, mkdir, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import {
  type AgentToolResult,
  type AgentToolUpdateCallback,
  type BashOperations,
  type BashToolDetails,
  type BashToolOptions,
  createBashToolDefinition,
  createLocalBashOperations,
  DEFAULT_MAX_BYTES,
  type ExtensionAPI,
  type ExtensionContext,
  truncateTail,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import {
  BASH_EXIT_CUSTOM_TYPE,
  BASH_EXIT_NOTICE_TAIL_LINES,
  BASH_KILL_COMMAND,
  BASH_LOG_CAP_MARKER,
  BASH_LOG_FILE_SUFFIX,
  BASH_LOG_MAX_BYTES_PER_PROCESS,
  BASH_LOG_MAX_BYTES_PER_SESSION,
  BASH_OUTPUT_PAGE_LINES_DEFAULT,
  BASH_OUTPUT_PAGE_LINES_MAX,
  BASH_PROCESS_ID_PATTERN,
  BASH_PROCESS_ID_PREFIX,
  BASH_STATUS_KEY,
  BASH_TOOL,
  BASH_TOOL_KILL,
  BASH_TOOL_LIST,
  BASH_TOOL_OUTPUT,
  BASH_TOOL_WAIT,
  BASH_WAIT_SECONDS_DEFAULT,
  BASH_WAIT_SECONDS_MAX,
  type BashExitEntry,
  bashLogDir,
  bashLogLine,
  LINE_FEED,
  MS_PER_SECOND,
  PI_BASH_ABORTED_STATUS,
  resolveBashAutoBackgroundSeconds,
} from '../constants.js'

/** Test seams only; production uses the constants. */
export interface BackgroundBashOptions {
  readonly maxLogBytesPerProcess?: number
  readonly maxLogBytesPerSession?: number
  readonly tempDir?: string
}

type ShellState = 'foreground' | 'background' | 'exited' | 'killed'
type BashResult = AgentToolResult<BashToolDetails | undefined>
/** A settled call; the built-in's rejection is caught here so nothing awaiting it can reject. */
type Outcome = { readonly result: BashResult } | { readonly error: string }

interface ShellIds {
  readonly logPath: string
  readonly processId: string
}
/** What every `bash` result and partial carries, for the adapter to stream the log. */
interface ShellDetails extends BashToolDetails, ShellIds {
  readonly background?: true
}

const HOME_DIR = '~'
const HOME_DIR_PREFIX = '~/'
const LINE_FEED_BYTE = LINE_FEED.charCodeAt(0)
const CAP_MARKER_BYTES = Buffer.from(`${LINE_FEED}${BASH_LOG_CAP_MARKER}${LINE_FEED}`)
const KILL_ARGS_MALFORMED = `${BASH_KILL_COMMAND}: the argument is not a JSON object with a non-empty string toolCallId`

class ShellProcess {
  readonly startedAt = Date.now()
  endedAt: number | undefined
  state: ShellState = 'foreground'
  exitCode: number | null = null
  /** The status line of a failure other than an abort, such as a timeout. */
  failure: string | undefined
  logBytes = 0
  logLines = 0
  logCapped = false
  /** The log's last bytes, bounded like Pi's own output tail. */
  private tail: Buffer = Buffer.alloc(0)
  private readonly log: WriteStream
  private logFinished: Promise<void> | undefined
  readonly settled: Promise<Outcome>

  constructor(
    readonly ids: ShellIds,
    readonly toolCallId: string,
    readonly command: string,
    readonly controller: AbortController,
    private readonly maxLogBytes: number,
    run: (shell: ShellProcess) => Promise<BashResult>,
  ) {
    this.log = createWriteStream(ids.logPath, { flags: 'a' })
    this.log.on('error', (error) => console.error(bashLogLine(`${ids.processId}: log write failed: ${error.message}`)))
    this.settled = run(this).then(
      (result) => this.end({ result }),
      (error: unknown) => this.end({ error: error instanceof Error ? error.message : String(error) }),
    )
  }

  get id(): string {
    return this.ids.processId
  }

  get logPath(): string {
    return this.ids.logPath
  }

  get running(): boolean {
    return this.state === 'foreground' || this.state === 'background'
  }

  /** Raw bytes up to the cap, then the marker once; output after the log finished is dropped. */
  append(data: Buffer): void {
    if (this.logCapped || this.logFinished !== undefined) return
    const room = this.maxLogBytes - this.logBytes
    if (data.length <= room) return this.write(data)
    this.write(data.subarray(0, room))
    this.write(CAP_MARKER_BYTES)
    this.logCapped = true
  }

  finishLog(): Promise<void> {
    this.logFinished ??= new Promise((resolve) => this.log.end(() => resolve()))
    return this.logFinished
  }

  /** The last lines of the log, at most BASH_EXIT_NOTICE_TAIL_LINES. */
  tailLines(): { readonly count: number; readonly text: string } {
    const text = this.tail.toString('utf8')
    const { content, outputLines } = truncateTail(text.endsWith(LINE_FEED) ? text.slice(0, -LINE_FEED.length) : text, {
      maxLines: BASH_EXIT_NOTICE_TAIL_LINES,
    })
    return { count: outputLines, text: content }
  }

  describe(): string {
    return `${this.id} ${this.status()}`
  }

  status(): string {
    switch (this.state) {
      case 'foreground':
      case 'background':
        return 'is running'
      case 'exited':
        if (this.exitCode !== null) return `exited with code ${this.exitCode}`
        return this.failure === undefined ? 'exited' : `exited (${this.failure})`
      case 'killed':
        return 'was killed'
    }
  }

  private write(data: Buffer): void {
    this.log.write(data)
    this.logBytes += data.length
    for (let at = data.indexOf(LINE_FEED_BYTE); at !== -1; at = data.indexOf(LINE_FEED_BYTE, at + 1)) this.logLines++
    const tail = data.length >= DEFAULT_MAX_BYTES ? data : Buffer.concat([this.tail, data])
    this.tail = tail.length > DEFAULT_MAX_BYTES ? tail.subarray(tail.length - DEFAULT_MAX_BYTES) : tail
  }

  private end(outcome: Outcome): Outcome {
    this.endedAt = Date.now()
    if ('result' in outcome) {
      this.state = 'exited'
      this.exitCode = exitCodeOf(outcome.result)
    } else if (outcome.error.endsWith(PI_BASH_ABORTED_STATUS)) {
      this.state = 'killed'
    } else {
      this.state = 'exited'
      // The status line only: the rest of Pi's message is command output.
      this.failure = lastLine(outcome.error)
    }
    return outcome
  }
}

/** One session's processes and its log directory, which earlier Pi processes of the session also wrote to. */
class ProcessTable {
  private readonly shells = new Map<string, ShellProcess>()
  /** Ids whose log is being prepared but whose record is not registered yet; never evicted. */
  private readonly reserved = new Set<string>()
  private nextNumber: number
  private shuttingDown = false

  constructor(
    readonly dir: string,
    private readonly limits: { readonly perProcess: number; readonly perSession: number },
    private readonly pi: ExtensionAPI,
    private readonly ui: ExtensionContext['ui'],
  ) {
    this.nextNumber = Math.max(0, ...this.logIds().map(idNumber)) + 1
  }

  reserveIds(): ShellIds {
    const processId = `${BASH_PROCESS_ID_PREFIX}${this.nextNumber++}`
    this.reserved.add(processId)
    return { processId, logPath: this.logPathOf(processId) }
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown
  }

  /** Deletes the oldest ended logs while the session is over its cap, then creates this one, so
   * the first partial names a file that exists. False once the session is shutting down. */
  async prepareLog(ids: ShellIds): Promise<boolean> {
    if (this.shuttingDown) return this.release(ids)
    await mkdir(this.dir, { recursive: true })
    const logs = (await Promise.all(this.logIds().map((id) => statLog(id, this.logPathOf(id))))).filter((log) => log !== undefined)
    let total = logs.reduce((sum, log) => sum + log.size, 0)
    for (const log of logs.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (total <= this.limits.perSession) break
      if (this.reserved.has(log.id) || this.shells.get(log.id)?.running === true) continue
      await rm(log.path, { force: true })
      this.shells.delete(log.id)
      total -= log.size
    }
    await appendFile(ids.logPath, '')
    return this.shuttingDown ? this.release(ids) : true
  }

  start(ids: ShellIds, toolCallId: string, command: string, controller: AbortController, run: (shell: ShellProcess) => Promise<BashResult>): ShellProcess {
    const shell = new ShellProcess(ids, toolCallId, command, controller, this.limits.perProcess, run)
    this.shells.set(shell.id, shell)
    this.reserved.delete(shell.id)
    return shell
  }

  background(shell: ShellProcess): void {
    shell.state = 'background'
    this.updateStatus()
    this.reportExit(shell).catch((error: unknown) => console.error(bashLogLine(`${shell.id}: exit report failed: ${String(error)}`)))
  }

  /** Aborts the running process a tool call started; one that ended or never ran is left alone. */
  kill(toolCallId: string): void {
    for (const shell of this.shells.values()) if (shell.toolCallId === toolCallId && shell.running) shell.controller.abort()
  }

  /** A record, a log left by an earlier Pi process of the session, or nothing. */
  find(id: string): ShellProcess | { readonly logPath: string } | undefined {
    if (!BASH_PROCESS_ID_PATTERN.test(id)) return undefined
    const shell = this.shells.get(id)
    if (shell !== undefined) return shell
    const logPath = this.logPathOf(id)
    return existsSync(logPath) ? { logPath } : undefined
  }

  list(): string[] {
    const now = Date.now()
    const shells = [...this.shells.values()]
      .sort((a, b) => idNumber(b.id) - idNumber(a.id))
      .map((shell) => {
        const exit = shell.exitCode === null ? '' : ` ${shell.exitCode}`
        return `${shell.id}  ${shell.state}${exit}  ${formatSeconds(now - shell.startedAt)}  ${shell.logLines} lines  ${firstLine(shell.command)}`
      })
    const ended = this.logIds()
      .filter((id) => !this.shells.has(id))
      .sort((a, b) => idNumber(b) - idNumber(a))
      .map((id) => `${id}  ended`)
    return [...shells, ...ended]
  }

  async stop(): Promise<void> {
    this.shuttingDown = true
    const shells = [...this.shells.values()]
    for (const shell of shells) if (shell.running) shell.controller.abort()
    await Promise.allSettled(shells.map((shell) => shell.settled))
    await Promise.all(shells.map((shell) => shell.finishLog()))
    this.ui.setStatus(BASH_STATUS_KEY, undefined)
  }

  private release(ids: ShellIds): false {
    this.reserved.delete(ids.processId)
    return false
  }

  private async reportExit(shell: ShellProcess): Promise<void> {
    await shell.settled
    if (this.shuttingDown) return
    this.updateStatus()
    if (shell.failure !== undefined) console.error(bashLogLine(`${shell.id}: ${shell.failure}`))
    await shell.finishLog()
    if (this.shuttingDown) return
    const entry: BashExitEntry = {
      processId: shell.id,
      toolCallId: shell.toolCallId,
      exitCode: shell.exitCode,
      killed: shell.state === 'killed',
      durationMs: (shell.endedAt ?? Date.now()) - shell.startedAt,
      logLines: shell.logLines,
      logCapped: shell.logCapped,
    }
    const content = `Background command ${shell.id} (${firstLine(shell.command)}) ${shell.status()} after ${formatSeconds(entry.durationMs)}. Last lines:\n${shell.tailLines().text}\nFull output: ${BASH_TOOL_OUTPUT} id=${shell.id}.`
    this.pi.appendEntry(BASH_EXIT_CUSTOM_TYPE, entry)
    this.pi.sendMessage({ customType: BASH_EXIT_CUSTOM_TYPE, content, display: true, details: entry }, { deliverAs: 'steer', triggerTurn: true })
  }

  private updateStatus(): void {
    const count = [...this.shells.values()].filter((shell) => shell.state === 'background').length
    this.ui.setStatus(BASH_STATUS_KEY, count > 0 ? `${count} running` : undefined)
  }

  private logPathOf(id: string): string {
    return join(this.dir, id + BASH_LOG_FILE_SUFFIX)
  }

  private logIds(): string[] {
    let names: string[]
    try {
      names = readdirSync(this.dir)
    } catch (error) {
      if (isNotFound(error)) return []
      throw error
    }
    return names
      .filter((name) => name.endsWith(BASH_LOG_FILE_SUFFIX))
      .map((name) => name.slice(0, -BASH_LOG_FILE_SUFFIX.length))
      .filter((id) => BASH_PROCESS_ID_PATTERN.test(id))
  }
}

export function createBackgroundBash(pi: ExtensionAPI, options: BackgroundBashOptions = {}): void {
  let table: ProcessTable | undefined
  // Hidden: the adapter sends it for an ACP `terminal/cancel`. A throw becomes an
  // extension error Pi logs, so the message never quotes the argument.
  pi.registerCommand(BASH_KILL_COMMAND, {
    description: 'Stop a background bash process by its tool call id',
    handler: async (args) => {
      table?.kill(parseKillArgs(args))
    },
  })
  pi.on('session_start', async (_event, ctx) => {
    await table?.stop()
    const thresholdSeconds = resolveBashAutoBackgroundSeconds(process.env)
    const dir = bashLogDir(ctx.sessionManager.getSessionFile(), ctx.sessionManager.getSessionId(), options.tempDir ?? tmpdir())
    const limits = {
      perProcess: options.maxLogBytesPerProcess ?? BASH_LOG_MAX_BYTES_PER_PROCESS,
      perSession: options.maxLogBytesPerSession ?? BASH_LOG_MAX_BYTES_PER_SESSION,
    }
    table = new ProcessTable(dir, limits, pi, ctx.ui)
    // The shell settings Pi passes its own bash (AgentSession `_buildRuntime`).
    const settings = pi.getSettings()
    const shellPath = expandHome(settings.shellPath)
    const shellOptions: BashToolOptions = {
      ...(settings.shellCommandPrefix === undefined ? {} : { commandPrefix: settings.shellCommandPrefix }),
      ...(shellPath === undefined ? {} : { shellPath }),
    }
    registerBash(pi, table, ctx.cwd, thresholdSeconds, shellOptions)
    registerCompanionTools(pi, table)
  })
  pi.on('session_shutdown', async () => {
    await table?.stop()
  })
}

export default function backgroundBash(pi: ExtensionAPI): void {
  createBackgroundBash(pi)
}

function registerBash(pi: ExtensionAPI, table: ProcessTable, cwd: string, thresholdSeconds: number, shellOptions: BashToolOptions): void {
  const base = createBashToolDefinition(cwd, shellOptions)
  const { shellPath } = shellOptions
  const local = createLocalBashOperations(shellPath === undefined ? {} : { shellPath })
  const parameters = Type.Object({
    ...base.parameters.properties,
    background: Type.Optional(Type.Boolean({ description: 'Run the command in the background and return at once' })),
  })
  const autoBackground = thresholdSeconds > 0 ? `A command still running after ${thresholdSeconds} seconds moves to the background on its own.` : undefined
  pi.registerTool<typeof parameters, ShellDetails>({
    ...base,
    name: BASH_TOOL,
    parameters,
    description: [
      base.description,
      'Set background to true to run a command in the background.',
      autoBackground,
      `A background command returns a process id; its full output stays readable with ${BASH_TOOL_OUTPUT}, and a message arrives when it exits.`,
    ].filter((line) => line !== undefined).join(' '),
    promptGuidelines: [
      ...(base.promptGuidelines ?? []),
      'Use `background: true` for servers, watchers and anything that never exits.',
      ...(autoBackground === undefined ? [] : [autoBackground]),
      'Never poll with `sleep`; a message arrives when a background command exits.',
      `Read long output with ${BASH_TOOL_OUTPUT} instead of rerunning the command.`,
    ],
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const { background, ...input } = params
      const ids = table.reserveIds()
      if (!(await table.prepareLog(ids))) return errorResult(`${BASH_TOOL}: the session is shutting down`, ids)
      onUpdate?.({ content: [], details: ids })
      const controller = new AbortController()
      const unlink = linkAbort(signal, controller)
      // A definition per call, so its `exec` knows its own record; calls run concurrently.
      const shell = table.start(ids, toolCallId, input.command, controller, (shell) => {
        const operations: BashOperations = {
          exec: (command, execCwd, execOptions) =>
            local.exec(command, execCwd, {
              ...execOptions,
              signal: controller.signal,
              onData: (data) => {
                shell.append(data)
                if (shell.state === 'foreground') execOptions.onData(data)
              },
            }),
        }
        const forward: AgentToolUpdateCallback<BashToolDetails | undefined> = (partial) => {
          if (shell.state === 'foreground') onUpdate?.({ ...partial, details: { ...partial.details, ...ids } })
        }
        return createBashToolDefinition(cwd, { ...shellOptions, operations }).execute(toolCallId, input, controller.signal, forward, ctx)
      })
      const delaySeconds = background === true ? 0 : thresholdSeconds
      const timed = background === true || thresholdSeconds > 0
      const outcome = timed ? await settledWithin(shell.settled, delaySeconds * MS_PER_SECOND) : await shell.settled
      unlink()
      // The state check covers a call that settled between the timer and this line; a call being
      // cancelled is never promoted, so it ends as the foreground error result.
      const cancelled = controller.signal.aborted || table.isShuttingDown
      if (outcome === undefined && shell.state === 'foreground' && !cancelled) {
        table.background(shell)
        const tail = shell.tailLines()
        const why = background === true ? 'started in the background' : `still running after ${thresholdSeconds} s`
        const text = `Running in the background as ${shell.id} (${why}). Output so far, last ${tail.count} lines:\n${tail.text}\nYou will get a message when it exits. Use ${BASH_TOOL_OUTPUT}, ${BASH_TOOL_WAIT} or ${BASH_TOOL_KILL} with this id.`
        return { content: [{ type: 'text', text }], details: { ...ids, background: true }, isError: false }
      }
      const settled = await shell.settled
      await shell.finishLog()
      if ('error' in settled) return errorResult(settled.error, ids)
      return { ...settled.result, details: { ...settled.result.details, ...ids } }
    },
  })
}

function registerCompanionTools(pi: ExtensionAPI, table: ProcessTable): void {
  const id = Type.String({ description: `A process id from ${BASH_TOOL}, such as ${BASH_PROCESS_ID_PREFIX}1` })
  const unknown = (tool: string, processId: string): AgentToolResult<undefined> => textResult(`${tool}: no process ${processId} in this session`, true)

  pi.registerTool({
    name: BASH_TOOL_OUTPUT,
    label: BASH_TOOL_OUTPUT,
    description: `Read lines of a ${BASH_TOOL} process's full output log. Without offset, returns the last lines. With pattern, only lines matching that JavaScript regular expression count.`,
    parameters: Type.Object({
      id,
      offset: Type.Optional(Type.Integer({ minimum: 1, description: 'First line to return, 1-based over the matching lines' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, description: `Lines to return (default ${BASH_OUTPUT_PAGE_LINES_DEFAULT}, at most ${BASH_OUTPUT_PAGE_LINES_MAX})` })),
      pattern: Type.Optional(Type.String({ description: 'JavaScript regular expression a line must match' })),
    }),
    async execute(_toolCallId, params) {
      const found = table.find(params.id)
      if (found === undefined) return unknown(BASH_TOOL_OUTPUT, params.id)
      let filter: RegExp | undefined
      try {
        filter = params.pattern === undefined ? undefined : new RegExp(params.pattern)
      } catch (error) {
        return textResult(`${BASH_TOOL_OUTPUT}: invalid pattern ${JSON.stringify(params.pattern)}: ${String(error)}`, true)
      }
      const limit = Math.min(params.limit ?? BASH_OUTPUT_PAGE_LINES_DEFAULT, BASH_OUTPUT_PAGE_LINES_MAX)
      const page = await readPage(found.logPath, filter, params.offset, limit)
      // Each line terminated, so Pi counts a blank last line like any other; untruncated content
      // comes back verbatim with that terminator, truncated content joined without it.
      const body = truncateTail(page.lines.map((line) => line + LINE_FEED).join(''))
      const text = body.truncated ? body.content : body.content.slice(0, -LINE_FEED.length)
      const last = page.first + page.lines.length - 1
      const range = page.lines.length === 0 ? '0-0' : `${last - body.outputLines + 1}-${last}`
      const matching = filter === undefined ? '' : ` (matching ${page.matching})`
      const state = found instanceof ShellProcess ? found.state : 'ended'
      return textResult(`Lines ${range} of ${page.total}${matching} for ${params.id}, ${state}\n${text}`)
    },
  })

  pi.registerTool({
    name: BASH_TOOL_WAIT,
    label: BASH_TOOL_WAIT,
    description: `Wait for a ${BASH_TOOL} process to end, up to timeout seconds (default ${BASH_WAIT_SECONDS_DEFAULT}, at most ${BASH_WAIT_SECONDS_MAX}). Returns its state and last lines; stopping the wait never stops the process.`,
    parameters: Type.Object({ id, timeout: Type.Optional(Type.Number({ minimum: 0, description: 'Seconds to wait' })) }),
    async execute(_toolCallId, params, signal) {
      const found = table.find(params.id)
      if (found === undefined) return unknown(BASH_TOOL_WAIT, params.id)
      if (!(found instanceof ShellProcess)) return textResult(`${params.id} ended`)
      const seconds = Math.min(params.timeout ?? BASH_WAIT_SECONDS_DEFAULT, BASH_WAIT_SECONDS_MAX)
      if (found.running) await settledWithin(found.settled, seconds * MS_PER_SECOND, signal)
      return textResult(stateWithTail(found))
    },
  })

  pi.registerTool({
    name: BASH_TOOL_KILL,
    label: BASH_TOOL_KILL,
    description: `Stop a ${BASH_TOOL} process and return its final state.`,
    parameters: Type.Object({ id }),
    async execute(_toolCallId, params) {
      const found = table.find(params.id)
      if (found === undefined) return unknown(BASH_TOOL_KILL, params.id)
      if (!(found instanceof ShellProcess)) return textResult(`${params.id} ended`)
      if (found.running) {
        found.controller.abort()
        await found.settled
      }
      return textResult(stateWithTail(found))
    },
  })

  pi.registerTool({
    name: BASH_TOOL_LIST,
    label: BASH_TOOL_LIST,
    description: `List this session's ${BASH_TOOL} processes, newest first: id, state, exit code, age, log lines and command.`,
    parameters: Type.Object({}),
    async execute() {
      const lines = table.list()
      return textResult(lines.length === 0 ? 'No processes in this session.' : lines.join(LINE_FEED))
    },
  })
}

/** One streaming pass: the last `limit` lines, or `limit` lines from the 1-based `offset`. */
async function readPage(
  path: string,
  filter: RegExp | undefined,
  offset: number | undefined,
  limit: number,
): Promise<{ readonly lines: string[]; readonly first: number; readonly total: number; readonly matching: number }> {
  const lines: string[] = []
  let total = 0
  let matching = 0
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    total++
    if (filter !== undefined && !filter.test(line)) continue
    matching++
    if (offset === undefined) lines[(matching - 1) % limit] = line
    else if (matching >= offset && matching < offset + limit) lines.push(line)
  }
  if (offset !== undefined) return { lines, first: offset, total, matching }
  const start = matching > limit ? matching % limit : 0
  return { lines: [...lines.slice(start), ...lines.slice(0, start)], first: Math.max(1, matching - limit + 1), total, matching }
}

/** Resolves with the outcome, or undefined when `ms` pass or `signal` aborts first. */
function settledWithin(settled: Promise<Outcome>, ms: number, signal?: AbortSignal): Promise<Outcome | undefined> {
  return new Promise((resolve) => {
    const done = (outcome: Outcome | undefined): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      resolve(outcome)
    }
    const stop = (): void => done(undefined)
    const timer = setTimeout(stop, ms)
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted === true) stop()
    void settled.then(done)
  })
}

function linkAbort(signal: AbortSignal | undefined, controller: AbortController): () => void {
  if (signal === undefined) return () => undefined
  const abort = (): void => controller.abort()
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  return () => signal.removeEventListener('abort', abort)
}

function parseKillArgs(args: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(args)
  } catch {
    throw new Error(KILL_ARGS_MALFORMED)
  }
  const toolCallId = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['toolCallId'] : undefined
  if (typeof toolCallId !== 'string' || toolCallId === '') throw new Error(KILL_ARGS_MALFORMED)
  return toolCallId
}

function stateWithTail(shell: ShellProcess): string {
  const tail = shell.tailLines()
  return `${shell.describe()}. Last ${tail.count} lines:\n${tail.text}`
}

function exitCodeOf(result: BashResult): number | null {
  const structured = result.structuredContent
  if (typeof structured !== 'object' || structured === null || !('exit_code' in structured)) return null
  const code = structured['exit_code']
  return typeof code === 'number' ? code : null
}

function textResult(text: string, isError = false): AgentToolResult<undefined> {
  return { content: [{ type: 'text', text }], details: undefined, isError }
}

function errorResult(text: string, ids: ShellIds): AgentToolResult<ShellIds> {
  return { content: [{ type: 'text', text }], details: ids, isError: true }
}

async function statLog(
  id: string,
  path: string,
): Promise<{ readonly id: string; readonly path: string; readonly size: number; readonly mtimeMs: number } | undefined> {
  try {
    const { size, mtimeMs } = await stat(path)
    return { id, path, size, mtimeMs }
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function idNumber(id: string): number {
  return Number(id.slice(BASH_PROCESS_ID_PREFIX.length))
}

function firstLine(text: string): string {
  return text.split(LINE_FEED, 1)[0] ?? ''
}

// Pi's settings getter expands `~` with an internal helper that `getSettings()` bypasses,
// and `getShellConfig` uses a custom shell path as given.
function expandHome(path: string | undefined): string | undefined {
  if (path === HOME_DIR) return homedir()
  return path?.startsWith(HOME_DIR_PREFIX) === true ? join(homedir(), path.slice(HOME_DIR_PREFIX.length)) : path
}

function lastLine(text: string): string {
  return text.slice(text.lastIndexOf(LINE_FEED) + 1)
}

function formatSeconds(ms: number): string {
  return `${(ms / MS_PER_SECOND).toFixed(1)} s`
}
