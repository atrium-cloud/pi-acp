import { describe, expect, it } from 'vitest'

import { SteerLedger } from '../session/steerLedger.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const ACP_STEER = { name: 'acp steer' }
const ACP_TEXT = 'also check b.txt'
const EXTENSION_TEXT = 'extension: lint found 2 issues'

/** Pi reports a user message: it starts, then its stored report goes out. */
function report(ledger: SteerLedger<object>): object | undefined {
  ledger.userMessageStarted()
  return ledger.takeLanded()
}

describe('SteerLedger', () => {
  it("attributes a landing to the steer that queued it, and an extension's landing to none", () => {
    const ledger = new SteerLedger<object>()
    expect(ledger.update([EXTENSION_TEXT], [])).toBe('explained')
    ledger.send(ACP_STEER, ACP_TEXT)
    ledger.update([EXTENSION_TEXT, ACP_TEXT], [])
    ledger.acked(ACP_STEER, 'queued')

    ledger.update([ACP_TEXT], [])
    expect(report(ledger)).toBeUndefined()
    ledger.update([], [])
    expect(report(ledger)).toBe(ACP_STEER)
    expect(report(ledger)).toBeUndefined()
  })

  it('takes the entry with the sent text as the steer\'s own, else the last one appended while it was unacked', () => {
    const ledger = new SteerLedger<object>()
    ledger.send(ACP_STEER, ACP_TEXT)
    ledger.update([ACP_TEXT], [])
    ledger.update([ACP_TEXT], [EXTENSION_TEXT])
    ledger.acked(ACP_STEER, 'queued')
    const skill = { name: 'skill steer' }
    ledger.send(skill, '/skill:review')
    ledger.update([ACP_TEXT], [EXTENSION_TEXT, 'extension: queued first'])
    ledger.update([ACP_TEXT, '<skill name="review">'], [EXTENSION_TEXT, 'extension: queued first'])
    ledger.acked(skill, 'queued')

    ledger.update([], [])
    expect(ledger.cleared([ACP_TEXT, '<skill name="review">'], [EXTENSION_TEXT, 'extension: queued first'])).toEqual([ACP_STEER, skill])
  })

  it("removes the first entry with a landing's text, as Pi does, when an extension queued the same text first", () => {
    const ledger = new SteerLedger<object>()
    ledger.update([ACP_TEXT], [])
    ledger.send(ACP_STEER, ACP_TEXT)
    ledger.update([ACP_TEXT, ACP_TEXT], [])
    ledger.acked(ACP_STEER, 'queued')

    ledger.update([ACP_TEXT], [])
    expect(report(ledger)).toBeUndefined()
    ledger.update([], [])
    expect(report(ledger)).toBe(ACP_STEER)
  })

  it('releases a steer an input handler took, or that failed, so nothing lands for it', () => {
    const ledger = new SteerLedger<object>()
    ledger.send(ACP_STEER, ACP_TEXT)
    ledger.update([], [EXTENSION_TEXT])
    ledger.acked(ACP_STEER, 'handled')
    const failed = { name: 'failed steer' }
    ledger.send(failed, ACP_TEXT)
    ledger.update([ACP_TEXT], [EXTENSION_TEXT])
    ledger.failed(failed)

    ledger.update([], [EXTENSION_TEXT])
    expect(report(ledger)).toBeUndefined()
    ledger.update([], [])
    expect(report(ledger)).toBeUndefined()
  })

  it("resolves a lone entry's ambiguous emptying through the clear's ack, so a later message lands nothing", () => {
    const ledger = new SteerLedger<object>()
    ledger.send(ACP_STEER, ACP_TEXT)
    ledger.update([ACP_TEXT], [])
    ledger.acked(ACP_STEER, 'queued')

    ledger.update([], [])
    expect(ledger.cleared([ACP_TEXT], [])).toEqual([ACP_STEER])
    expect(report(ledger)).toBeUndefined()
  })

  it('loses the steers a queue update it cannot explain leaves unplaced', () => {
    const ledger = new SteerLedger<object>()
    ledger.send(ACP_STEER, ACP_TEXT)
    ledger.update([ACP_TEXT], [])
    ledger.acked(ACP_STEER, 'queued')

    expect(ledger.update(['unrelated', 'other'], [])).toBe('unexplained')
    ledger.update([], [])
    expect(ledger.cleared(['unrelated', 'other'], [])).toEqual([])
  })
})
