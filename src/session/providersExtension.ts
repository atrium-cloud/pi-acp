import {
  ENV_PROVIDERS,
  PROVIDERS_EXTENSION_FILENAME,
  ROAM_PROVIDER_ID,
  ROAM_TURN_STARTED_HEADER,
  ROAM_TURN_STARTED_UNSET,
  TURN_START_COMMAND,
} from '../constants.js'
import { materializeExtension } from '../pi/extensionFile.js'

// Registers each provider the launch env declares. The adapter has already checked
// the shape. Plain untyped JS, like the gate.
// Pi's header hook names no provider, so Roam declares the turn header and the hook
// fills it only where it is present. A turn runs from `agent_start`, or a compaction
// ahead of it, to `agent_settled`; a request outside one goes without the header.
export const PROVIDERS_EXTENSION_SOURCE = [
  `const PROVIDERS_ENV = ${JSON.stringify(ENV_PROVIDERS)}`,
  `const ROAM = ${JSON.stringify(ROAM_PROVIDER_ID)}`,
  `const HEADER = ${JSON.stringify(ROAM_TURN_STARTED_HEADER)}`,
  `const UNSET = ${JSON.stringify(ROAM_TURN_STARTED_UNSET)}`,
  `const COMMAND = ${JSON.stringify(TURN_START_COMMAND)}`,
  `export default function (pi) {`,
  `  for (const [id, config] of Object.entries(JSON.parse(process.env[PROVIDERS_ENV]))) {`,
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
  `  pi.on('before_provider_headers', (event) => {`,
  `    if (HEADER in event.headers) event.headers[HEADER] = startedAt === undefined ? null : String(startedAt)`,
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
