import { BASH_EXTENSION_FILENAME } from '../constants.js'
import { materializeExtension } from '../pi/extensionFile.js'

// build.mjs bundles `backgroundBash.ts` on its own and defines this as the
// bundle's base64, so the adapter bundle never carries the extension's Pi imports.
declare const __BACKGROUND_BASH_EXTENSION_BASE64__: string

/** Written once at startup; every session loads it with `-e`. */
export function materializeBackgroundBashExtension(): string {
  return materializeExtension(BASH_EXTENSION_FILENAME, Buffer.from(__BACKGROUND_BASH_EXTENSION_BASE64__, 'base64').toString('utf8'))
}
