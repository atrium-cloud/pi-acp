import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { PROMPT_KEY_COMMAND, PROMPT_KEY_ENTRY_TYPE, PROMPT_KEY_EXTENSION_FILENAME } from '../constants.js'
import { materializePromptKeyExtension, PROMPT_KEY_EXTENSION_SOURCE } from '../session/promptKeyExtension.js'

type CommandHandler = (args: string) => Promise<void>

interface StubPi {
  registerCommand: (name: string, options: { description: string; handler: CommandHandler }) => void
  appendEntry: (customType: string, data: unknown) => void
}

type ExtensionFactory = (pi: StubPi) => void

const KEY = 'key-7f3a'

let dir: string
let factory: ExtensionFactory

// Imported from a real file, the way Pi loads it, so the shipped source runs.
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pi-acp-prompt-key-'))
  const path = join(dir, PROMPT_KEY_EXTENSION_FILENAME)
  writeFileSync(path, PROMPT_KEY_EXTENSION_SOURCE, 'utf8')
  factory = ((await import(/* @vite-ignore */ pathToFileURL(path).href)) as { default: ExtensionFactory }).default
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

function load(): { commands: Map<string, CommandHandler>; appended: [string, unknown][] } {
  const commands = new Map<string, CommandHandler>()
  const appended: [string, unknown][] = []
  factory({
    registerCommand: (name, options) => commands.set(name, options.handler),
    appendEntry: (customType, data) => appended.push([customType, data]),
  })
  return { commands, appended }
}

describe('the prompt key extension source', () => {
  it('registers the key command, which appends the key, message id and session id as a custom entry', async () => {
    const { commands, appended } = load()
    expect([...commands.keys()]).toEqual([PROMPT_KEY_COMMAND])

    await commands.get(PROMPT_KEY_COMMAND)?.(JSON.stringify({ key: KEY, messageId: 'entry-u1', sessionId: 'sess-1' }))

    expect(appended).toEqual([[PROMPT_KEY_ENTRY_TYPE, { key: KEY, messageId: 'entry-u1', sessionId: 'sess-1' }]])
  })

  it('throws on a malformed argument without quoting it, and appends nothing', async () => {
    const { commands, appended } = load()
    const handler = commands.get(PROMPT_KEY_COMMAND)
    const malformed = [
      `{"key":"${KEY}"`,
      JSON.stringify({ key: KEY }),
      JSON.stringify({ key: KEY, messageId: 'entry-u1' }),
      JSON.stringify({ key: '', messageId: 'entry-u1', sessionId: 'sess-1' }),
      'null',
    ]

    for (const args of malformed) {
      const failure = await handler?.(args).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(failure).toBeInstanceOf(Error)
      expect(String(failure)).not.toContain(KEY)
    }
    expect(appended).toEqual([])
  })
})

describe('materializePromptKeyExtension', () => {
  it('writes a file whose contents match the source', () => {
    const path = materializePromptKeyExtension()
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(PROMPT_KEY_EXTENSION_SOURCE)
    // The build purity guard greps the bundle for the dev-only Pi package.
    expect(PROMPT_KEY_EXTENSION_SOURCE).not.toContain('pi-coding-agent')
    rmSync(path, { force: true })
  })
})
