import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

import { LINE_FEED, TERMINAL_CHUNK_MAX_BYTES, TERMINAL_LOG_POLL_MS, type TerminalReplay, terminalLogLine } from '../constants.js'
import { asMessage } from '../server/errors.js'

const LINE_FEED_BYTE = LINE_FEED.charCodeAt(0)
// UTF-8: a continuation byte is 10xxxxxx; a lead byte's high bits give its sequence length.
const UTF8_CONTINUATION_MASK = 0xc0
const UTF8_CONTINUATION_BITS = 0x80
const UTF8_LEAD_TWO = 0xc0
const UTF8_LEAD_THREE = 0xe0
const UTF8_LEAD_FOUR = 0xf0
const UTF8_MAX_SEQUENCE_BYTES = 4

interface Tail {
  readonly logPath: string
  readonly fd: number
  /** Always on a character boundary: the bytes of a split character are read again
   * with the rest of it, so this is exactly where the text sent so far ends. */
  offset: number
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
  private pauses = 0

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
    this.tails.set(terminalId, { logPath, fd, offset: 0 })
    if (this.timer === null) {
      this.timer = setInterval(() => this.poll(), this.pollMs)
      this.timer.unref()
    }
  }

  has(terminalId: string): boolean {
    return this.tails.has(terminalId)
  }

  /** Where the text sent so far from the log at `logPath` ends, while it is tailed. */
  sentBytes(logPath: string): number | undefined {
    for (const tail of this.tails.values()) if (tail.logPath === logPath) return tail.offset
    return undefined
  }

  /** Polling stops until every pause is resumed; a drain or an end still reads. */
  pause(): void {
    this.pauses++
  }

  resume(): void {
    this.pauses--
  }

  get paused(): boolean {
    return this.pauses > 0
  }

  /** Sends at most one chunk of new output per terminal, and nothing while paused. */
  poll(): void {
    if (this.paused) return
    for (const [terminalId, tail] of this.tails) this.readChunk(terminalId, tail)
  }

  /** Sends everything written so far, holding back an unfinished character for
   * the writer still running. False when the terminal is not attached or its log failed. */
  drain(terminalId: string): boolean {
    const tail = this.tails.get(terminalId)
    if (tail === undefined) return false
    for (;;) {
      const bytesRead = this.readChunk(terminalId, tail)
      if (bytesRead === undefined) return false
      if (bytesRead === 0) return true
    }
  }

  /** Sends the rest of a finished log, an unfinished character's bytes included,
   * and detaches. False when nothing was streamed whole. */
  end(terminalId: string): boolean {
    const tail = this.tails.get(terminalId)
    const drained = this.drain(terminalId) && tail !== undefined && this.readChunk(terminalId, tail, true) !== undefined
    this.detach(terminalId)
    return drained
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

  /** The bytes sent, or undefined once a failed read has detached the terminal.
   * A split character waits for its rest unless the log is `final`. */
  private readChunk(terminalId: string, tail: Tail, final = false): number | undefined {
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
    const sent = final ? chunk.length : wholeCharacterBytes(chunk)
    tail.offset += sent
    if (sent > 0) this.onData(terminalId, chunk.toString('utf8', 0, sent))
    return sent
  }

  private logFailure(terminalId: string, what: string, error: unknown): void {
    console.error(terminalLogLine(this.sessionId(), `${terminalId}: ${what}, the call ends on Pi's result text: ${asMessage(error)}`))
  }
}

/** The length of `bytes` without a trailing character that is cut short. */
function wholeCharacterBytes(bytes: Buffer): number {
  for (let back = 1; back < UTF8_MAX_SEQUENCE_BYTES && back <= bytes.length; back++) {
    const byte = bytes[bytes.length - back] ?? 0
    if ((byte & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_BITS) continue
    const length = byte >= UTF8_LEAD_FOUR ? 4 : byte >= UTF8_LEAD_THREE ? 3 : byte >= UTF8_LEAD_TWO ? 2 : 1
    return length > back ? bytes.length - back : bytes.length
  }
  return bytes.length
}

/** A log as replay chunks of at most `TERMINAL_CHUNK_MAX_BYTES`: all of it, or
 * its tail, up to `endBytes` when given (a tailed log's sent text). Undefined
 * when it is gone (quietly) or unreadable (logged). */
export function readLogForReplay(path: string, replay: TerminalReplay, sessionId: string, endBytes?: number): string[] | undefined {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch (error) {
    if (!isMissing(error)) console.error(terminalLogLine(sessionId, `replay open of ${path} failed: ${asMessage(error)}`))
    return undefined
  }
  try {
    const size = Math.min(fstatSync(fd).size, endBytes ?? Number.POSITIVE_INFINITY)
    const decoder = new StringDecoder('utf8')
    const chunks: string[] = []
    let offset = replay.mode === 'full' ? 0 : tailStart(fd, size, replay.lines, replay.bytes)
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

/** Where Pi's `truncateTail` would start: the last whole lines within both caps,
 * or, when the last line alone is over `bytes`, its tail from a character boundary.
 * Scanned backwards in blocks so a large log is never read whole. A final newline
 * ends the last line rather than starting another, and counts toward neither cap. */
function tailStart(fd: number, size: number, lines: number, bytes: number): number {
  const buffer = Buffer.allocUnsafe(Math.min(size, TERMINAL_CHUNK_MAX_BYTES))
  let contentEnd = size
  let newlines = 0
  let fitting: number | undefined
  for (let end = size; end > 0; ) {
    const start = Math.max(0, end - buffer.length)
    // A log that shrank under the scan yields fewer bytes; only those are scanned.
    const bytesRead = readSync(fd, buffer, 0, end - start, start)
    if (end === size && start + bytesRead === size && buffer[bytesRead - 1] === LINE_FEED_BYTE) contentEnd = size - 1
    for (let index = bytesRead - 1; index >= 0; index--) {
      const at = start + index
      if (buffer[index] !== LINE_FEED_BYTE || at >= contentEnd) continue
      if (contentEnd - (at + 1) > bytes) return fitting ?? characterStart(fd, contentEnd - bytes, size)
      fitting = at + 1
      if (++newlines === lines) return fitting
    }
    end = start
  }
  if (contentEnd <= bytes) return 0
  return fitting ?? characterStart(fd, contentEnd - bytes, size)
}

/** `offset`, moved past continuation bytes to the next character's first byte. */
function characterStart(fd: number, offset: number, size: number): number {
  const bytes = Buffer.allocUnsafe(UTF8_MAX_SEQUENCE_BYTES)
  const bytesRead = readSync(fd, bytes, 0, Math.min(bytes.length, size - offset), offset)
  let skipped = 0
  while (skipped < bytesRead && ((bytes[skipped] ?? 0) & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_BITS) skipped++
  return offset + skipped
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}
