import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'

// Pi stays external: the adapter spawns its RPC entry as a subprocess and only
// ever imports its types, which esbuild erases. A value import would survive as
// a runtime external import and pull Pi into the adapter process, so the bundle
// is checked for one. The bare specifier string is allowed: `src/pi/launch.ts`
// resolves it to the entry path without importing it.
const OUTFILE = 'dist/index.js'
const PI_VALUE_IMPORT = /\b(?:from\s*|import\s*\(\s*|(?:__)?require\s*\(\s*)["']@earendil-works\/pi-coding-agent/
// yaml's node build is CJS and requires `process` and `buffer`; esbuild's ESM
// output stubs `require` with a thrower without this shim.
const BANNER = 'import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);'

// These extensions run inside Pi, which supplies both externals. They share
// src/constants.ts with the adapter, so the metafile is checked that tree-shaking
// left no byte of an adapter-only package in them.
const EXTENSION_ENTRIES = {
  __BACKGROUND_BASH_EXTENSION_BASE64__: 'src/extensions/backgroundBash.ts',
  __DECIDE_EXTENSION_BASE64__: 'src/extensions/decide.ts',
}
const EXTENSION_EXTERNALS = ['@earendil-works/pi-coding-agent', 'typebox']
const ADAPTER_ONLY_PACKAGE = /(?:^|\/)node_modules\/(?:@agentclientprotocol\/sdk|zod)\//

async function bundleExtension(entry) {
  const extension = await build({
    entryPoints: [entry],
    write: false,
    metafile: true,
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: EXTENSION_EXTERNALS,
  })
  const leaked = Object.values(extension.metafile.outputs)
    .flatMap((output) => Object.entries(output.inputs))
    .filter(([path, input]) => input.bytesInOutput > 0 && ADAPTER_ONLY_PACKAGE.test(path))
    .map(([path]) => path)
  if (leaked.length > 0) throw new Error(`${entry} bundles adapter-only code that Pi does not provide: ${leaked.join(', ')}`)
  const [file] = extension.outputFiles
  return JSON.stringify(Buffer.from(file.contents).toString('base64'))
}

const bundled = await Promise.all(Object.entries(EXTENSION_ENTRIES).map(async ([name, entry]) => [name, await bundleExtension(entry)]))

await build({
  entryPoints: ['src/index.ts'],
  outfile: OUTFILE,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['@earendil-works/pi-coding-agent'],
  banner: { js: BANNER },
  // Base64, so the extensions' own Pi imports stay invisible to the check below.
  define: Object.fromEntries(bundled),
})

if (PI_VALUE_IMPORT.test(await readFile(OUTFILE, 'utf8'))) {
  throw new Error(`${OUTFILE} imports pi-coding-agent; upstream Pi code must stay out of the adapter process`)
}
