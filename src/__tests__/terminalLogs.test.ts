import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TERMINAL_CHUNK_MAX_BYTES } from '../constants.js'
import { readLogForReplay, TerminalLogs } from '../session/terminalLogs.js'

const TEMP_PREFIX = 'pi-acp-terminal-logs-'
const SESSION_ID = 'sess-1'
const TERMINAL_ID = 'call-1'
// `€` is three bytes in UTF-8, so a small cap can cut it.
const EURO = '€'

let dir: string
let logPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX))
  logPath = join(dir, 'sh-1.log')
  writeFileSync(logPath, '')
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

function makeLogs(options: { chunkMaxBytes?: number; pollMs?: number } = {}) {
  const received: string[] = []
  const logs = new TerminalLogs({
    sessionId: () => SESSION_ID,
    onData: (terminalId, text) => received.push(`${terminalId}:${text}`),
    ...options,
  })
  return { logs, received }
}

describe('TerminalLogs', () => {
  it('polls on its own interval while a terminal is attached', async () => {
    const { logs, received } = makeLogs({ pollMs: 5 })
    logs.attach(TERMINAL_ID, logPath)
    appendFileSync(logPath, 'tick\n')
    await vi.waitFor(() => expect(received).toEqual([`${TERMINAL_ID}:tick\n`]))
    logs.detach(TERMINAL_ID)
  })

  it('sends what each poll finds appended, in order, and nothing for a quiet poll', () => {
    const { logs, received } = makeLogs()
    logs.attach(TERMINAL_ID, logPath)
    appendFileSync(logPath, 'one\n')
    logs.poll()
    logs.poll()
    appendFileSync(logPath, 'two\n')
    logs.poll()
    expect(received).toEqual([`${TERMINAL_ID}:one\n`, `${TERMINAL_ID}:two\n`])
    logs.detachAll()
  })

  it('holds back a character split across two reads and sends it whole', () => {
    const { logs, received } = makeLogs({ chunkMaxBytes: 4 })
    logs.attach(TERMINAL_ID, logPath)
    appendFileSync(logPath, `ab${EURO}`)
    logs.poll()
    logs.poll()
    expect(received).toEqual([`${TERMINAL_ID}:ab`, `${TERMINAL_ID}:${EURO}`])
    logs.detachAll()
  })

  it('ends a finished log in chunks of at most the cap, flushing an unfinished character, and detaches', () => {
    const { logs, received } = makeLogs({ chunkMaxBytes: 4 })
    logs.attach(TERMINAL_ID, logPath)
    appendFileSync(logPath, 'abcdefghij')
    appendFileSync(logPath, Buffer.from(EURO).subarray(0, 2))
    expect(logs.end(TERMINAL_ID)).toBe(true)
    expect(received).toEqual([`${TERMINAL_ID}:abcd`, `${TERMINAL_ID}:efgh`, `${TERMINAL_ID}:ij`, `${TERMINAL_ID}:�`])
    expect(logs.has(TERMINAL_ID)).toBe(false)
  })

  it('drains a log still being written without breaking a character the writer has not finished', () => {
    const { logs, received } = makeLogs()
    logs.attach(TERMINAL_ID, logPath)
    const euro = Buffer.from(EURO)
    appendFileSync(logPath, Buffer.concat([Buffer.from('a'), euro.subarray(0, 1)]))
    expect(logs.drain(TERMINAL_ID)).toBe(true)
    appendFileSync(logPath, euro.subarray(1))
    logs.poll()
    expect(received).toEqual([`${TERMINAL_ID}:a`, `${TERMINAL_ID}:${EURO}`])
    expect(logs.has(TERMINAL_ID)).toBe(true)
    logs.detachAll()
  })

  it('logs a log it cannot open once, and reports the terminal as not streamed', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { logs, received } = makeLogs()
    logs.attach(TERMINAL_ID, join(dir, 'missing.log'))
    expect(logs.has(TERMINAL_ID)).toBe(false)
    expect(logs.drain(TERMINAL_ID)).toBe(false)
    expect(received).toEqual([])
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0]?.[0]).toContain(`[${SESSION_ID}] terminal log: ${TERMINAL_ID}: open of`)
  })
})

describe('readLogForReplay', () => {
  it('returns the last lines in tail mode, a final newline ending the last line, and all of it in full mode', () => {
    writeFileSync(logPath, 'a\nb\nc\n')
    expect(readLogForReplay(logPath, { mode: 'tail', lines: 2 }, SESSION_ID)).toEqual(['b\nc\n'])
    expect(readLogForReplay(logPath, { mode: 'tail', lines: 5 }, SESSION_ID)).toEqual(['a\nb\nc\n'])
    expect(readLogForReplay(logPath, { mode: 'full' }, SESSION_ID)).toEqual(['a\nb\nc\n'])
    writeFileSync(logPath, 'a\nb\nc')
    expect(readLogForReplay(logPath, { mode: 'tail', lines: 2 }, SESSION_ID)).toEqual(['b\nc'])
  })

  it('stops at the bytes a tailer has sent, taking the last lines within them', () => {
    writeFileSync(logPath, 'a\nb\nc\n')
    expect(readLogForReplay(logPath, { mode: 'tail', lines: 1 }, SESSION_ID, 4)).toEqual(['b\n'])
    expect(readLogForReplay(logPath, { mode: 'full' }, SESSION_ID, 4)).toEqual(['a\nb\n'])
  })

  it('reads an empty log as no chunks and a missing one as undefined, quietly', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(readLogForReplay(logPath, { mode: 'full' }, SESSION_ID)).toEqual([])
    expect(readLogForReplay(join(dir, 'gone.log'), { mode: 'full' }, SESSION_ID)).toBeUndefined()
    expect(error).not.toHaveBeenCalled()
  })

  it('splits a log larger than the chunk cap on character boundaries', () => {
    // Two-byte characters with one ASCII byte in front, so every cap boundary cuts a character.
    const text = `x${'é'.repeat(TERMINAL_CHUNK_MAX_BYTES)}`
    writeFileSync(logPath, text)
    const chunks = readLogForReplay(logPath, { mode: 'full' }, SESSION_ID) ?? []
    expect(chunks).toHaveLength(3)
    expect(chunks.join('')).toBe(text)
    expect(chunks.join('')).not.toContain('�')
  })
})
