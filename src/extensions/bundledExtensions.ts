import { BASH_EXTENSION_FILENAME, DECIDE_EXTENSION_FILENAME } from '../constants.js'
import { materializeExtension } from '../pi/extensionFile.js'

// build.mjs bundles each extension on its own and defines these as the bundles'
// base64, so the adapter bundle never carries an extension's Pi imports.
declare const __BACKGROUND_BASH_EXTENSION_BASE64__: string
declare const __DECIDE_EXTENSION_BASE64__: string

/** Written once at startup; every session loads it with `-e`. */
export function materializeBackgroundBashExtension(): string {
  return materializeExtension(BASH_EXTENSION_FILENAME, Buffer.from(__BACKGROUND_BASH_EXTENSION_BASE64__, 'base64').toString('utf8'))
}

/** Written once at startup; every session loads it with `-e`. */
export function materializeDecideExtension(): string {
  return materializeExtension(DECIDE_EXTENSION_FILENAME, Buffer.from(__DECIDE_EXTENSION_BASE64__, 'base64').toString('utf8'))
}
