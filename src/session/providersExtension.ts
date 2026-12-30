import {
  ENV_PROVIDERS,
  PROVIDERS_EXTENSION_FILENAME,
  ROAM_PROVIDER_ID,
  ROAM_SESSION_HEADER,
  ROAM_TURN_STARTED_HEADER,
  ROAM_TURN_STARTED_UNSET,
  TURN_START_COMMAND,
} from '../constants.js'
import { materializeExtension } from '../pi/extensionFile.js'

// Registers each provider the launch env declares. The adapter has already checked
// the shape. Plain untyped JS, like the gate.
// Pi's header hook names no provider, so Roam declares the turn header, whose presence
// tells the hook the request is Roam's. A turn runs from `agent_start`, or a compaction
// ahead of it, to `agent_settled`; a request outside one goes without the turn header.
// The session is read per request, since one Pi process can move between sessions.
// A Roam model can answer through another one, which Roam names in the response. Pi's
// Responses client reads no such name, so the message takes it, and that model's prices, here.
// Each Roam request forgets the last name, which a request without a message can leave behind.
export const PROVIDERS_EXTENSION_SOURCE = [
  `const PROVIDERS_ENV = ${JSON.stringify(ENV_PROVIDERS)}`,
  `const ROAM = ${JSON.stringify(ROAM_PROVIDER_ID)}`,
  `const HEADER = ${JSON.stringify(ROAM_TURN_STARTED_HEADER)}`,
  `const SESSION_HEADER = ${JSON.stringify(ROAM_SESSION_HEADER)}`,
  `const UNSET = ${JSON.stringify(ROAM_TURN_STARTED_UNSET)}`,
  `const COMMAND = ${JSON.stringify(TURN_START_COMMAND)}`,
  `const PER_MILLION = 1_000_000`,
  `export default function (pi) {`,
  `  const declared = JSON.parse(process.env[PROVIDERS_ENV])`,
  `  const costs = new Map((declared[ROAM]?.models ?? []).map((model) => [model.id, model.cost]))`,
  `  let answeredBy`,
  `  pi.on('provider_stream_event', (event) => {`,
  `    const named = event.provider === ROAM ? event.data?.response?.model : undefined`,
  `    if (costs.has(named)) answeredBy = named`,
  `  })`,
  `  pi.on('message_end', ({ message }) => {`,
  `    if (message.role !== 'assistant' || message.provider !== ROAM) return`,
  `    const responseModel = answeredBy`,
  `    answeredBy = undefined`,
  `    if (responseModel === undefined || responseModel === message.model) return`,
  `    const rates = costs.get(responseModel)`,
  `    const cost = { ...message.usage.cost, total: 0 }`,
  `    for (const kind of ['input', 'output', 'cacheRead', 'cacheWrite']) {`,
  `      cost[kind] = (rates[kind] * message.usage[kind]) / PER_MILLION`,
  `      cost.total += cost[kind]`,
  `    }`,
  `    return { message: { ...message, responseModel, usage: { ...message.usage, cost } } }`,
  `  })`,
  `  for (const [id, config] of Object.entries(declared)) {`,
  `    pi.registerProvider(id, id === ROAM ? { ...config, headers: { ...config.headers, [HEADER]: UNSET } } : config)`,
  `  }`,
  `  let startedAt`,
  `  let inherited`,
  `  const begin = () => {`,
  `    startedAt ??= inherited ?? Date.now()`,
  `  }`,
  `  pi.on('session_before_compact', (event) => {`,
  `    if (event.reason !== 'manual') begin()`,
  `  })`,
  `  pi.on('agent_start', begin)`,
  `  pi.on('agent_settled', () => {`,
  `    startedAt = undefined`,
  `  })`,
  `  pi.on('before_provider_headers', (event, ctx) => {`,
  `    if (!(HEADER in event.headers)) return`,
  `    answeredBy = undefined`,
  `    event.headers[HEADER] = startedAt === undefined ? null : String(startedAt)`,
  `    event.headers[SESSION_HEADER] = ctx.sessionManager.getSessionId()`,
  `  })`,
  `  pi.registerCommand(COMMAND, {`,
  `    description: 'Record when the turn behind the next prompt began',`,
  `    handler: async (args) => {`,
  `      inherited = Number(args)`,
  `    },`,
  `  })`,
  `}`,
  '',
].join('\n')

/** Written once at startup; a session loads it with `-e` while its launch env declares providers. */
export function materializeProvidersExtension(): string {
  return materializeExtension(PROVIDERS_EXTENSION_FILENAME, PROVIDERS_EXTENSION_SOURCE)
}
