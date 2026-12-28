import * as acp from '@agentclientprotocol/sdk/unstable'

import { JSONRPC_INTERNAL_ERROR } from '../constants.js'

/** Pi ended the turn with an error stop reason, as it does once a provider refuses
 * or fails a request and Pi's own retries are spent. */
export class PiTurnError extends acp.RequestError {
  constructor(message: string) {
    super(JSONRPC_INTERNAL_ERROR, message)
  }
}

/** Any non-`RequestError` thrown from a handler reaches the wire as literal
 * "Internal error" with the real text buried in `data`. This preserves the
 * message: a `RequestError` (a deliberate protocol error) passes through, and a
 * transport error (`PiSpawnError`, `PiRpcTimeoutError`, …) becomes an
 * internal-error `RequestError` carrying its message. */
export function toRequestError(error: unknown): acp.RequestError {
  if (error instanceof acp.RequestError) return error
  return new acp.RequestError(JSONRPC_INTERNAL_ERROR, asMessage(error))
}

export function asMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
