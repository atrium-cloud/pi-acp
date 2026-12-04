import type { SteerDisposition } from '../pi/types.js'

/** An entry of Pi's steering or follow-up queue, with the ACP steer that queued
 * it; an extension's has none. */
interface QueuedEntry<Owner> {
  readonly text: string
  owner: Owner | undefined
}

/** The ACP steer sent and not acked yet, with the entry taken as its own. */
interface Sending<Owner> {
  readonly owner: Owner
  readonly text: string
  claimed: QueuedEntry<Owner> | undefined
}

type ListChange =
  | { readonly kind: 'same' }
  | { readonly kind: 'appended'; readonly texts: readonly string[] }
  | { readonly kind: 'removed'; readonly index: number }
  | { readonly kind: 'other' }

/** Whether a `queue_update` read as an append, a single removal or an emptying. */
export type QueueReading = 'explained' | 'unexplained'

/** Mirrors Pi's two user message queues from their `queue_update`s, so a queued
 * message that lands is attributed to the ACP steer that queued it, never to
 * one an extension queued. */
export class SteerLedger<Owner> {
  private steering: QueuedEntry<Owner>[] = []
  private followUp: QueuedEntry<Owner>[] = []
  private sending: Sending<Owner> | undefined
  /** Taken off a queue alone: Pi reports it as its next user message, unless a clear took it. */
  private departed: QueuedEntry<Owner> | undefined
  /** The departed entry once its user message started. */
  private arriving: QueuedEntry<Owner> | undefined
  /** Off the queues in one emptying, so a clear removed them; its ack names them. */
  private removed: QueuedEntry<Owner>[] = []

  /** Called before the `steer` goes out: Pi queues its entry ahead of the ack. */
  send(owner: Owner, text: string): void {
    if (this.sending !== undefined) throw new Error('steer ledger: a steer was sent while another one is unacked')
    this.sending = { owner, text, claimed: undefined }
  }

  acked(owner: Owner, disposition: SteerDisposition): void {
    switch (disposition) {
      case 'queued':
        this.settleSending(owner, true)
        return
      case 'handled':
        // An extension's input handler consumed it, so nothing it queued is its own.
        this.settleSending(owner, false)
        return
    }
  }

  failed(owner: Owner): void {
    this.settleSending(owner, false)
  }

  update(steering: readonly string[], followUp: readonly string[]): QueueReading {
    const steeringChange = compare(this.steering, steering)
    const followUpChange = compare(this.followUp, followUp)
    if (steeringChange.kind === 'same' && followUpChange.kind === 'same') return 'explained'
    if (steeringChange.kind === 'removed' && followUpChange.kind === 'same') {
      this.depart(this.steering, steeringChange.index)
      return 'explained'
    }
    if (followUpChange.kind === 'removed' && steeringChange.kind === 'same') {
      this.depart(this.followUp, followUpChange.index)
      return 'explained'
    }
    if (steering.length === 0 && followUp.length === 0) {
      this.removed.push(...this.steering.splice(0), ...this.followUp.splice(0))
      return 'explained'
    }
    if (isGrowth(steeringChange) && isGrowth(followUpChange)) {
      this.append(this.steering, steeringChange)
      this.append(this.followUp, followUpChange)
      return 'explained'
    }
    const sending = this.sending
    if (sending?.claimed !== undefined && this.isQueued(sending.claimed)) sending.claimed = undefined
    this.steering = steering.map((text) => ({ text, owner: undefined }))
    this.followUp = followUp.map((text) => ({ text, owner: undefined }))
    return 'unexplained'
  }

  userMessageStarted(): void {
    this.arriving = this.departed
    this.departed = undefined
  }

  /** The ACP steer whose entry the user message Pi just reported is; undefined
   * for a message an extension queued or one that came from no queue. */
  takeLanded(): Owner | undefined {
    const owner = this.arriving?.owner
    this.arriving = undefined
    return owner
  }

  /** Takes the entries a `clear_queue` ack lists back out, matching each text
   * from the most recent end; returns the ACP steers among them, in queue order. */
  cleared(steering: readonly string[], followUp: readonly string[]): Owner[] {
    const pool = this.departed === undefined ? [...this.removed] : [...this.removed, this.departed]
    const taken = new Set<QueuedEntry<Owner>>()
    for (const text of [...steering, ...followUp]) {
      for (let index = pool.length - 1; index >= 0; index--) {
        const entry = pool[index]
        if (entry === undefined || entry.text !== text || taken.has(entry)) continue
        taken.add(entry)
        break
      }
    }
    this.removed = this.removed.filter((entry) => !taken.has(entry))
    if (this.departed !== undefined && taken.has(this.departed)) this.departed = undefined
    return pool.flatMap((entry) => (taken.has(entry) && entry.owner !== undefined ? [entry.owner] : []))
  }

  /** The subprocess went away with its queues. */
  reset(): void {
    this.steering = []
    this.followUp = []
    this.sending = undefined
    this.departed = undefined
    this.arriving = undefined
    this.removed = []
  }

  private settleSending(owner: Owner, keep: boolean): void {
    const sending = this.sending
    if (sending === undefined || sending.owner !== owner) return
    this.sending = undefined
    if (!keep && sending.claimed !== undefined && sending.claimed.owner === owner) sending.claimed.owner = undefined
  }

  /** Pi removes the first entry with the landing message's text. */
  private depart(list: QueuedEntry<Owner>[], index: number): void {
    const text = list[index]?.text
    const first = list.findIndex((entry) => entry.text === text)
    const [entry] = list.splice(first, 1)
    if (this.departed !== undefined) this.removed.push(this.departed)
    this.departed = entry
  }

  /** Of the entries appended while a steer is unacked, the one with its text is
   * its own, else the last one. */
  private append(list: QueuedEntry<Owner>[], change: Extract<ListChange, { kind: 'same' | 'appended' }>): void {
    if (change.kind === 'same') return
    for (const text of change.texts) {
      const entry: QueuedEntry<Owner> = { text, owner: undefined }
      list.push(entry)
      this.claim(entry)
    }
  }

  private claim(entry: QueuedEntry<Owner>): void {
    const sending = this.sending
    if (sending === undefined) return
    const current = sending.claimed
    if (current !== undefined && (current.text === sending.text || !this.isQueued(current))) return
    if (current !== undefined) current.owner = undefined
    entry.owner = sending.owner
    sending.claimed = entry
  }

  private isQueued(entry: QueuedEntry<Owner>): boolean {
    return this.steering.includes(entry) || this.followUp.includes(entry)
  }
}

function compare<Owner>(entries: readonly QueuedEntry<Owner>[], texts: readonly string[]): ListChange {
  const prefix = commonPrefix(entries, texts)
  if (entries.length === texts.length) return prefix === texts.length ? { kind: 'same' } : { kind: 'other' }
  if (texts.length > entries.length) {
    return prefix === entries.length ? { kind: 'appended', texts: texts.slice(prefix) } : { kind: 'other' }
  }
  if (texts.length !== entries.length - 1) return { kind: 'other' }
  const rest = entries.slice(prefix + 1)
  return rest.every((entry, index) => entry.text === texts[prefix + index]) ? { kind: 'removed', index: prefix } : { kind: 'other' }
}

function commonPrefix<Owner>(entries: readonly QueuedEntry<Owner>[], texts: readonly string[]): number {
  let length = 0
  while (length < entries.length && length < texts.length && entries[length]?.text === texts[length]) length++
  return length
}

function isGrowth(change: ListChange): change is Extract<ListChange, { kind: 'same' | 'appended' }> {
  return change.kind === 'same' || change.kind === 'appended'
}
