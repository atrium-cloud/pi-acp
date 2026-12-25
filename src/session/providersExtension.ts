import { ENV_PROVIDERS, PROVIDERS_EXTENSION_FILENAME } from '../constants.js'
import { materializeExtension } from '../pi/extensionFile.js'

// Registers each provider the launch env declares. The adapter has already checked
// the shape. Plain untyped JS, like the gate.
export const PROVIDERS_EXTENSION_SOURCE = [
  `const PROVIDERS_ENV = ${JSON.stringify(ENV_PROVIDERS)}`,
  `export default function (pi) {`,
  `  for (const [id, config] of Object.entries(JSON.parse(process.env[PROVIDERS_ENV]))) pi.registerProvider(id, config)`,
  `}`,
  '',
].join('\n')

/** Written once at startup; a session loads it with `-e` while its launch env declares providers. */
export function materializeProvidersExtension(): string {
  return materializeExtension(PROVIDERS_EXTENSION_FILENAME, PROVIDERS_EXTENSION_SOURCE)
}
