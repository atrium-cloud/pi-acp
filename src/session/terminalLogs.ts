import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

import { LINE_FEED, TERMINAL_CHUNK_MAX_BYTES, TERMINAL_LOG_POLL_MS, type TerminalReplay, terminalLogLine } from '../constants.js'
import { asMessage } from '../server/errors.js'

const LINE_FEED_BYTE = LINE_FEED.charCodeAt(0)

interface Tail {
  readonly logPath: string
  readonly fd: number
  offset: number
  /** Holds back a character split across two reads, so every chunk decodes on its own. */
  readonly decoder: StringDecoder
}

export interface TerminalLogsOptions {
  /** Read at use: a session learns its id only once Pi starts. */
  readonly sessionId: () => string
  readonly onData: (terminalId: string, text: string) => void
  readonly pollMs?: number
  readonly chunkMaxBytes?: number
}

/** Tails the output logs of running shell calls and hands out their new text.
 * Reads are synchronous, so a drain lands before whatever its caller sends next. */
export class TerminalLogs {
  private readonly tails = new Map<string, Tail>()
  private readonly sessionId: () => string
  private readonly onData: (terminalId: string, text: string) => void
  private readonly pollMs: number
  private readonly chunkMaxBytes: number
  private timer: NodeJS.Timeout | null = null

  constructor(options: TerminalLogsOptions) {
    this.sessionId = options.sessionId
    this.onData = options.onData
    this.pollMs = options.pollMs ?? TERMINAL_LOG_POLL_MS
    this.chunkMaxBytes = options.chunkMaxBytes ?? TERMINAL_CHUNK_MAX_BYTES
  }

  /** Starts tailing from the first byte; a log that cannot be opened is logged and left unattached. */
  attach(terminalId: string, logPath: string): void {
    if (this.tails.has(terminalId)) return
    let fd: number
    try {
      fd = openSync(logPath, 'r')
    } catch (error) {
      this.logFailure(terminalId, `open of ${logPath} failed`, error)
      return
    }
    this.tails.set(terminalId, { logPath, fd, offset: 0, decoder: new StringDecoder('utf8') })
    if (this.timer === null) {
      this.timer = setInterval(() => this.poll(), this.pollMs)
      this.timer.unref()
    }
  }

  has(terminalId: string): boolean {
    return this.tails.has(terminalId)
  }

  /** Sends at most one chunk of new output per terminal. */
  poll(): void {
    for (const [terminalId, tail] of this.tails) this.readChunk(terminalId, tail)
  }

  /** Sends the rest of the log, an unfinished character's bytes included. False
   * when the terminal is not attached or its log failed, so nothing was streamed whole. */
  drain(terminalId: string): boolean {
    const tail = this.tails.get(terminalId)
    if (tail === undefined) return false
    for (;;) {
      const bytesRead = this.readChunk(terminalId, tail)
      if (bytesRead === undefined) return false
      if (bytesRead === 0) break
    }
    const rest = tail.decoder.end()
    if (rest !== '') this.onData(terminalId, rest)
    return true
  }

  detach(terminalId: string): void {
    const tail = this.tails.get(terminalId)
    if (tail === undefined) return
    this.tails.delete(terminalId)
    closeSync(tail.fd)
    if (this.tails.size === 0 && this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  detachAll(): void {
    for (const terminalId of [...this.tails.keys()]) this.detach(terminalId)
  }

  /** The bytes read, or undefined once a failed read has detached the terminal. */
  private readChunk(terminalId: string, tail: Tail): number | undefined {
    let chunk: Buffer
    try {
      const available = fstatSync(tail.fd).size - tail.offset
      if (available <= 0) return 0
      const buffer = Buffer.allocUnsafe(Math.min(available, this.chunkMaxBytes))
      chunk = buffer.subarray(0, readSync(tail.fd, buffer, 0, buffer.length, tail.offset))
    } catch (error) {
      this.logFailure(terminalId, `read of ${tail.logPath} failed`, error)
      this.detach(terminalId)
      return undefined
    }
    tail.offset += chunk.length
    const text = tail.decoder.write(chunk)
    if (text !== '') this.onData(terminalId, text)
    return chunk.length
  }

  private logFailure(terminalId: string, what: string, error: unknown): void {
    console.error(terminalLogLine(this.sessionId(), `${terminalId}: ${what}, the call ends on Pi's result text: ${asMessage(error)}`))
  }
}

/** A log as replay chunks of at most `TERMINAL_CHUNK_MAX_BYTES`: all of it, or
 * its last lines. Undefined when it is gone (quietly) or unreadable (logged). */
export function readLogForReplay(path: string, replay: TerminalReplay, sessionId: string): string[] | undefined {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch (error) {
    if (!isMissing(error)) console.error(terminalLogLine(sessionId, `replay open of ${path} failed: ${asMessage(error)}`))
    return undefined
  }
  try {
    const size = fstatSync(fd).size
    const decoder = new StringDecoder('utf8')
    const chunks: string[] = []
    let offset = replay.mode === 'full' ? 0 : tailStart(fd, size, replay.lines)
    while (offset < size) {
      const buffer = Buffer.allocUnsafe(Math.min(size - offset, TERMINAL_CHUNK_MAX_BYTES))
      const bytesRead = readSync(fd, buffer, 0, buffer.length, offset)
      if (bytesRead === 0) break
      offset += bytesRead
      const text = decoder.write(buffer.subarray(0, bytesRead))
      if (text !== '') chunks.push(text)
    }
    const rest = decoder.end()
    if (rest !== '') chunks.push(rest)
    return chunks
  } catch (error) {
    console.error(terminalLogLine(sessionId, `replay read of ${path} failed: ${asMessage(error)}`))
    return undefined
  } finally {
    closeSync(fd)
  }
}

/** The offset of the last `lines` lines, scanned backwards in blocks so a large
 * log is never read whole. A final newline ends the last line rather than starting another. */
function tailStart(fd: number, size: number, lines: number): number {
  const buffer = Buffer.allocUnsafe(Math.min(size, TERMINAL_CHUNK_MAX_BYTES))
  let newlines = 0
  for (let end = size; end > 0; ) {
    const start = Math.max(0, end - buffer.length)
    // A log that shrank under the scan yields fewer bytes; only those are scanned.
    const bytesRead = readSync(fd, buffer, 0, end - start, start)
    for (let index = bytesRead - 1; index >= 0; index--) {
      if (buffer[index] !== LINE_FEED_BYTE || start + index === size - 1) continue
      if (++newlines === lines) return start + index + 1
    }
    end = start
  }
  return 0
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}
