import { PROMPT_KEY_COMMAND, PROMPT_KEY_ENTRY_TYPE, PROMPT_KEY_EXTENSION_FILENAME } from '../constants.js'
import { materializeExtension } from '../pi/extensionFile.js'

// One command that appends `{ key, messageId, sessionId }` as a custom session
// entry. A throw becomes an `extension_error` the RPC transport logs, so no thrown
// message quotes the arguments. Plain untyped JS, like the gate.
export const PROMPT_KEY_EXTENSION_SOURCE = [
  `const COMMAND = ${JSON.stringify(PROMPT_KEY_COMMAND)}`,
  `const ENTRY_TYPE = ${JSON.stringify(PROMPT_KEY_ENTRY_TYPE)}`,
  `const MALFORMED = 'prompt key command: the argument is not a JSON object with a non-empty string key, messageId and sessionId'`,
  `const isFilled = (value) => typeof value === 'string' && value !== ''`,
  `export default function (pi) {`,
  `  pi.registerCommand(COMMAND, {`,
  `    description: 'Record an ACP prompt key',`,
  `    handler: async (args) => {`,
  `      let parsed`,
  `      try {`,
  `        parsed = JSON.parse(args)`,
  `      } catch {`,
  `        throw new Error(MALFORMED)`,
  `      }`,
  `      if (typeof parsed !== 'object' || parsed === null || ![parsed.key, parsed.messageId, parsed.sessionId].every(isFilled)) throw new Error(MALFORMED)`,
  `      pi.appendEntry(ENTRY_TYPE, { key: parsed.key, messageId: parsed.messageId, sessionId: parsed.sessionId })`,
  `    },`,
  `  })`,
  `}`,
  '',
].join('\n')

/** Written once at startup by an adapter serving v2; every session loads it with `-e`. */
export function materializePromptKeyExtension(): string {
  return materializeExtension(PROMPT_KEY_EXTENSION_FILENAME, PROMPT_KEY_EXTENSION_SOURCE)
}
