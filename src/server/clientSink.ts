import * as acp from '@agentclientprotocol/sdk/unstable'
import type {
  AgentContext,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'

/** Where the session and turn layers send client-bound output, so each protocol
 * version can shape the wire form of the same internal updates. */
export interface ClientSink {
  /** Sends one `session/update`. */
  update(sessionId: string, update: SessionUpdate): Promise<void>
  requestPermission(params: RequestPermissionRequest, cancellationSignal: AbortSignal): Promise<RequestPermissionResponse>
}

export function v1ClientSink(client: AgentContext): ClientSink {
  return {
    update: (sessionId, update) => client.notify(acp.methods.client.session.update, { sessionId, update }),
    requestPermission: (params, cancellationSignal) =>
      client.request(acp.methods.client.session.requestPermission, params, { cancellationSignal }),
  }
}
