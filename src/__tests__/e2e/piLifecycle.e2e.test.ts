/**
 * Live-Pi session lifecycle: config options, resume, close, delete and fork
 * against a real Pi and a real session store on disk.
 *
 * One adapter boot serves the whole file — every case opens its own session, so
 * nothing but process startup is shared — and each case still asserts the real
 * protocol responses. Skipped unless RUN_PI_E2E=true (see e2eGate.ts).
 */

import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as acp from '@agentclientprotocol/sdk/unstable'
import type { CursorUpdate, PromptResponse, SessionConfigOption } from '@agentclientprotocol/sdk/unstable'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'

import {
  BUILTIN_TEXT_PARAGRAPH_BREAK,
  builtinTextCompactionFailed,
  builtinTextName,
  builtinTextNameNormalized,
  builtinTextNameSet,
  CONFIG_ID_MODEL,
  CONFIG_ID_THOUGHT_LEVEL,
  JSONRPC_INVALID_PARAMS,
  PERMISSION_OPTION_ALLOW_ONCE,
  SESSION_ENTRY_TYPE_HEADER,
  SESSION_FILE_EXTENSION,
} from '../../constants.js'
import { deriveTitle } from '../../session/title.js'
import { cursorIdForEntry } from '../../turn/cursors.js'
import { extensionMeta } from '../../turn/mappers.js'
import { describeE2E, E2E_SETUP_TIMEOUT_MS, E2E_TURN_TIMEOUT_MS, pinnedModelValue } from './e2eGate.js'
import type { SpawnedAgent } from './spawnedAgentFixture.js'
import { createSpawnedAgent, openPinnedSession } from './spawnedAgentFixture.js'

// ── Constants ─────────────────────────────────────────────────────────────────

/** A marker the model can reproduce exactly, so an assertion is about the turn
 * arriving intact rather than about model prose. */
const ECHO_MARKER = 'pi-e2e-ok'
const ECHO_PROMPT = `Reply with exactly ${ECHO_MARKER} and nothing else.`
/** Answerable only from the resumed transcript, which is the point. */
const RECALL_PROMPT = 'What marker did I ask you to reply with? Reply with just that marker.'

/** A turn that stays open inside Pi for as long as a cancel needs to land. A
 * long streamed reply would not do: the provider can deliver it in one burst
 * with the settle right behind it, which is when a cancel sent on the first
 * chunk loses. The marker is for the fork case: it appears in the prompt text,
 * so the fork's replayed user messages either carry it or they do not. */
const SLEEP_MARKER = 'pi-e2e-sleeping'
const SLEEP_PROMPT = `Use your bash tool to run \`sleep 30 && echo ${SLEEP_MARKER}\` in the foreground (leave \`background\` unset) and tell me the output.`

/** `acp.RequestError.resourceNotFound`; the SDK exports no code constant. */
const JSONRPC_RESOURCE_NOT_FOUND = -32_002

const SCRATCH_PREFIX = 'pi-acp-e2e-cwd-'
const NO_SESSION_ID = 'pi-e2e-no-such-session'

/** Three cursor-fork turns, one marker each. None is a substring of another,
 * so a replayed transcript either carries a turn or it does not. */
const CUT_MARKER_FIRST = 'pi-e2e-cut-alpha'
const CUT_MARKER_SECOND = 'pi-e2e-cut-bravo'
const CUT_MARKER_THIRD = 'pi-e2e-cut-charlie'
const CUT_PROMPT_FIRST = `Reply with exactly ${CUT_MARKER_FIRST} and nothing else.`
const CUT_PROMPT_SECOND = `Reply with exactly ${CUT_MARKER_SECOND} and nothing else.`
const CUT_PROMPT_THIRD = `Reply with exactly ${CUT_MARKER_THIRD} and nothing else.`

/** A name for `/name` to set; the line break is Pi's to normalize to a space. */
const RENAME_ARGUMENT = 'pi-e2e-renamed\nsession'
const RENAMED = 'pi-e2e-renamed session'
/** Pi refuses a manual compaction while the whole session fits in its
 * `keepRecentTokens` window (20000 by default), which one short turn does. */
const NOTHING_TO_COMPACT = 'Nothing to compact'

/** `<timestamp>_<id>.jsonl`, the flat store's file name for one session. */
const SESSION_ID_SEPARATOR = '_'
/** Pi's own transcript shape, re-derived here on purpose: this tier asserts what
 * landed on disk rather than trusting the adapter's reader. */
const ENTRY_TYPE_MESSAGE = 'message'
const ROLE_USER = 'user'

/** A case that runs several turns on one already-booted adapter. */
const TWO_TURN_TIMEOUT_MS = 2 * E2E_TURN_TIMEOUT_MS
const THREE_TURN_TIMEOUT_MS = 3 * E2E_TURN_TIMEOUT_MS
const FOUR_TURN_TIMEOUT_MS = 4 * E2E_TURN_TIMEOUT_MS

describeE2E('pi live session lifecycle', () => {
  // Nullable so a failed boot leaves the teardown with something to check: the
  // real failure should not be buried under a TypeError from afterAll.
  let agent: SpawnedAgent | null = null
  /** A second real directory, for forking and for the cwd-mismatch refusal. */
  let otherWorkspace: string | null = null

  beforeAll(async () => {
    agent = await createSpawnedAgent({ clientCapabilities: { session: { cursors: {} } } })
    // Resolved for the same reason the fixture resolves its own scratch: the
    // fork's header cwd is compared to this string without following symlinks.
    otherWorkspace = realpathSync(mkdtempSync(join(tmpdir(), SCRATCH_PREFIX)))
  }, E2E_SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await agent?.stop()
    if (otherWorkspace !== null) rmSync(otherWorkspace, { recursive: true, force: true })
  }, E2E_SETUP_TIMEOUT_MS)

  afterEach(() => {
    // A scripted answer must not outlive the case that scripted it.
    agent?.answerPermissions(null)
  })

  /** The booted adapter, or a loud failure naming the boot as the cause. */
  function live(): SpawnedAgent {
    if (agent === null) throw new Error('e2e: the adapter for this file never booted')
    return agent
  }

  function otherCwd(): string {
    if (otherWorkspace === null) throw new Error('e2e: the second workspace was never created')
    return otherWorkspace
  }

  async function promptOn(sessionId: string, text: string): Promise<PromptResponse> {
    return await live().agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] })
  }

  function selectOption(
    options: SessionConfigOption[] | undefined,
    id: string,
  ): { currentValue: string; values: string[] } {
    const option = options?.find((candidate) => candidate.id === id)
    if (option === undefined || option.type !== 'select') {
      throw new Error(`e2e: the session advertises no "${id}" select to switch within`)
    }
    const values = option.options.flatMap((entry) =>
      'options' in entry ? entry.options.map((nested) => nested.value) : [entry.value],
    )
    return { currentValue: option.currentValue, values }
  }

  /** A thinking level other than the current one. A one-level model would make a
   * "switch" that stayed put report success without crossing anything, so that
   * fails here rather than passing vacuously. */
  function otherThoughtLevel(options: SessionConfigOption[] | undefined): string {
    const level = selectOption(options, CONFIG_ID_THOUGHT_LEVEL)
    const other = level.values.find((value) => value !== level.currentValue)
    if (other === undefined) {
      throw new Error(`e2e: the pinned model offers only one thinking level (${level.currentValue})`)
    }
    return other
  }

  it(
    'applies a thought_level switch and runs a turn on the switched session',
    async () => {
      const agent = live()
      const created = await agent.agent.request(acp.methods.agent.session.new, {
        cwd: agent.workspace,
        mcpServers: [],
      })
      // The model set returns the full option set re-read for that model, and
      // levels are per model, so the level choice comes from this response.
      const pinned = await agent.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: CONFIG_ID_MODEL,
        value: pinnedModelValue(created.configOptions),
      })
      const level = otherThoughtLevel(pinned.configOptions)

      const switched = await agent.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: CONFIG_ID_THOUGHT_LEVEL,
        value: level,
      })

      expect(selectOption(switched.configOptions, CONFIG_ID_THOUGHT_LEVEL).currentValue).toBe(level)
      const response = await promptOn(created.sessionId, ECHO_PROMPT)
      expect(response.stopReason).toBe('end_turn')
    },
    E2E_TURN_TIMEOUT_MS,
  )

  it(
    'resumes a closed session with its context, and refuses to resume it into another cwd',
    async () => {
      const agent = live()
      const sessionId = await openPinnedSession(agent)
      expect((await promptOn(sessionId, ECHO_PROMPT)).stopReason).toBe('end_turn')
      await agent.agent.request(acp.methods.agent.session.close, { sessionId })

      const resumed = await agent.agent.request(acp.methods.agent.session.resume, {
        sessionId,
        cwd: agent.workspace,
        mcpServers: [],
      })
      expect(resumed.configOptions).toBeDefined()

      // Only the text this turn adds proves continuity: the first turn's own
      // reply already carries the marker.
      const textBefore = agent.agentText(sessionId).length
      expect((await promptOn(sessionId, RECALL_PROMPT)).stopReason).toBe('end_turn')
      expect(agent.agentText(sessionId).slice(textBefore)).toContain(ECHO_MARKER)

      // Closed again, so the refusal comes from the stored header cwd rather
      // than from the live session's own cwd.
      await agent.agent.request(acp.methods.agent.session.close, { sessionId })
      await expect(
        agent.agent.request(acp.methods.agent.session.resume, {
          sessionId,
          cwd: otherCwd(),
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: JSONRPC_INVALID_PARAMS })
    },
    TWO_TURN_TIMEOUT_MS,
  )

  it(
    'rejects closing an unknown session, and resolves a mid tool turn as cancelled on close',
    async () => {
      const agent = live()
      await expect(
        agent.agent.request(acp.methods.agent.session.close, { sessionId: NO_SESSION_ID }),
      ).rejects.toMatchObject({ code: JSONRPC_INVALID_PARAMS })

      const sessionId = await openPinnedSession(agent)
      agent.answerPermissions(() => ({ outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } }))
      const pending = promptOn(sessionId, SLEEP_PROMPT)
      // Attached up front: an early provider error would otherwise reject with
      // no handler and surface as an unhandled rejection.
      const cancelled = expect(pending).resolves.toMatchObject({ stopReason: 'cancelled' })
      await agent.waitForUpdate(sessionId, (update) => update.sessionUpdate === 'tool_call', E2E_TURN_TIMEOUT_MS)

      await agent.agent.request(acp.methods.agent.session.close, { sessionId })
      await cancelled
    },
    E2E_TURN_TIMEOUT_MS,
  )

  it(
    'deletes a stored session and then reports it missing to list and resume',
    async () => {
      const agent = live()
      const sessionId = await openPinnedSession(agent)
      // Pi creates the file at the first user message, so the prompt is what
      // makes this session deletable at all.
      expect((await promptOn(sessionId, ECHO_PROMPT)).stopReason).toBe('end_turn')

      await expect(agent.agent.request(acp.methods.agent.session.delete, { sessionId })).resolves.toEqual({})

      const listed = await agent.agent.request(acp.methods.agent.session.list, { cwd: agent.workspace })
      expect(listed.sessions.map((session) => session.sessionId)).not.toContain(sessionId)
      await expect(
        agent.agent.request(acp.methods.agent.session.resume, { sessionId, cwd: agent.workspace, mcpServers: [] }),
      ).rejects.toMatchObject({ code: JSONRPC_RESOURCE_NOT_FOUND })
      // Deleting an already-deleted session succeeds silently.
      await expect(agent.agent.request(acp.methods.agent.session.delete, { sessionId })).resolves.toEqual({})
    },
    E2E_TURN_TIMEOUT_MS,
  )

  it(
    'forks a session into another cwd as a live session, leaving the parent promptable',
    async () => {
      const agent = live()
      const otherWorkspace = otherCwd()
      const parentId = await openPinnedSession(agent)
      expect((await promptOn(parentId, ECHO_PROMPT)).stopReason).toBe('end_turn')

      const forked = await agent.agent.request(acp.methods.agent.session.fork, {
        sessionId: parentId,
        cwd: otherWorkspace,
      })
      expect(forked.sessionId).not.toBe(parentId)
      expect(forked.configOptions).toBeDefined()

      // `session/list` filters on the stored header cwd, so being listed here at
      // all is the assertion that the fork landed under the other cwd; the title
      // is the one Pi derived for the parent from its first prompt.
      const listed = await agent.agent.request(acp.methods.agent.session.list, { cwd: otherWorkspace })
      const entry = listed.sessions.find((session) => session.sessionId === forked.sessionId)
      expect(entry).toBeDefined()
      expect(entry?.title).toContain(ECHO_MARKER)

      await agent.agent.request(acp.methods.agent.session.load, {
        sessionId: forked.sessionId,
        cwd: otherWorkspace,
        mcpServers: [],
      })
      expect(userMessageText(agent, forked.sessionId)).toContain(ECHO_MARKER)

      // Both sessions are live and independent afterwards.
      expect((await promptOn(forked.sessionId, ECHO_PROMPT)).stopReason).toBe('end_turn')
      expect((await promptOn(parentId, ECHO_PROMPT)).stopReason).toBe('end_turn')
    },
    THREE_TURN_TIMEOUT_MS,
  )

  it(
    'forks a parent that is mid tool turn from its last settled turn',
    async () => {
      const agent = live()
      const parentId = await openPinnedSession(agent)
      expect((await promptOn(parentId, ECHO_PROMPT)).stopReason).toBe('end_turn')
      // The first turn can call a tool of its own (a denied bash echo), and a match
      // on that one would fork before Pi appends the second turn's user entry.
      const firstTurnUpdates = new Set(agent.sessionUpdates(parentId))

      agent.answerPermissions(() => ({ outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } }))
      const pending = promptOn(parentId, SLEEP_PROMPT)
      const cancelled = expect(pending).resolves.toMatchObject({ stopReason: 'cancelled' })
      // The tool is running, so Pi has already appended this turn's user entry.
      await agent.waitForUpdate(
        parentId,
        (update) => update.sessionUpdate === 'tool_call' && !firstTurnUpdates.has(update),
        E2E_TURN_TIMEOUT_MS,
      )
      const parentUpdatesAtFork = agent.sessionUpdates(parentId).map((update) => update.sessionUpdate)

      const forked = await agent.agent.request(acp.methods.agent.session.fork, {
        sessionId: parentId,
        cwd: agent.workspace,
      })
      // Nothing waits out the sleep: the point was made when the fork was taken.
      await agent.agent.notify(acp.methods.agent.session.cancel, { sessionId: parentId })
      await cancelled

      await agent.agent.request(acp.methods.agent.session.load, {
        sessionId: forked.sessionId,
        cwd: agent.workspace,
        mcpServers: [],
      })
      const replayed = userMessageText(agent, forked.sessionId)
      expect(replayed, `parent updates at fork: ${JSON.stringify(parentUpdatesAtFork)}`).toContain(ECHO_MARKER)
      expect(replayed).not.toContain(SLEEP_MARKER)
    },
    TWO_TURN_TIMEOUT_MS,
  )

  it(
    'forks a parent at the cursor ids its prompt responses carry, the first prompt included',
    async () => {
      const agent = live()
      const parentId = await openPinnedSession(agent)

      // The first prompt follows nothing the client holds, so only its response carries its cursor.
      const first = await promptOn(parentId, CUT_PROMPT_FIRST)
      expect(first.stopReason).toBe('end_turn')
      expect(cursorUpdates(agent, parentId)).toEqual([])
      const parentPath = sessionFilePath(agent.sessionDir, parentId)
      const firstCursorId = cursorIdForEntry(entryId(storedEntries(parentPath).find(isUserMessageEntry), parentPath))
      expect(first._meta).toEqual(extensionMeta({ promptCursorId: firstCursorId }))

      // The second is announced after the first turn's last entity.
      const second = await promptOn(parentId, CUT_PROMPT_SECOND)
      expect(second.stopReason).toBe('end_turn')
      await agent.waitForUpdate(parentId, (update) => update.sessionUpdate === 'cursor_update', E2E_TURN_TIMEOUT_MS)
      const [cursor, ...others] = cursorUpdates(agent, parentId)
      expect(others).toEqual([])
      expect(cursor?.capabilities).toEqual({ fork: {} })
      expect(cursor?.anchor).toMatchObject({ position: 'after' })
      if (cursor === undefined) throw new Error('e2e: the second prompt announced no cursor')
      expect(second._meta).toEqual(extensionMeta({ promptCursorId: cursor.cursorId }))

      const forked = await agent.agent.request(acp.methods.agent.session.fork, {
        sessionId: parentId,
        cwd: agent.workspace,
        cursorId: cursor.cursorId,
      })
      expect(forked.sessionId).not.toBe(parentId)
      expect(forked.configOptions).toBeDefined()

      // The cut is exclusive, so the fork's file ends on the entry before the
      // second prompt; that entry is what Pi adopts as the fork's leaf.
      const cutLeafId = entryId(entryBeforeSecondUserMessage(parentPath), parentPath)
      const forkPath = sessionFilePath(agent.sessionDir, forked.sessionId)
      const cutEntries = storedEntries(forkPath)
      expect(entryId(cutEntries.at(-1), forkPath)).toBe(cutLeafId)

      await agent.agent.request(acp.methods.agent.session.load, {
        sessionId: forked.sessionId,
        cwd: agent.workspace,
        mcpServers: [],
      })
      const replayed = userMessageText(agent, forked.sessionId)
      expect(replayed).toContain(CUT_MARKER_FIRST)
      expect(replayed).not.toContain(CUT_MARKER_SECOND)

      // A replay reports the user message itself, so its cursor lies before it.
      const replayedUserMessageId = agent
        .sessionUpdates(forked.sessionId)
        .flatMap((update) => (update.sessionUpdate === 'user_message_chunk' ? [update.messageId] : []))[0]
      expect(typeof replayedUserMessageId).toBe('string')
      expect(cursorUpdates(agent, forked.sessionId).map((update) => update.anchor)).toEqual([
        { type: 'user_message', messageId: replayedUserMessageId, position: 'before' },
      ])

      // A fork before the first prompt holds no conversation.
      const beforeFirst = await agent.agent.request(acp.methods.agent.session.fork, {
        sessionId: parentId,
        cwd: agent.workspace,
        cursorId: firstCursorId,
      })
      await agent.agent.request(acp.methods.agent.session.load, {
        sessionId: beforeFirst.sessionId,
        cwd: agent.workspace,
        mcpServers: [],
      })
      expect(agent.sessionUpdates(beforeFirst.sessionId).filter((update) => update.sessionUpdate === 'user_message_chunk')).toEqual([])

      // Both sessions stay live, and the parent keeps the turn the fork dropped.
      expect((await promptOn(forked.sessionId, CUT_PROMPT_THIRD)).stopReason).toBe('end_turn')
      expect((await promptOn(parentId, CUT_PROMPT_FIRST)).stopReason).toBe('end_turn')

      // The fork's own first entry grafts onto the cut leaf rather than onto the
      // parent's later history, which is what makes this a branch and not a copy.
      const appended = storedEntries(forkPath)[cutEntries.length]
      expect(appended?.parentId).toBe(cutLeafId)
    },
    FOUR_TURN_TIMEOUT_MS,
  )

  it(
    'rejects a fork at a cursor the session never announced',
    async () => {
      const agent = live()
      const parentId = await openPinnedSession(agent)
      expect((await promptOn(parentId, ECHO_PROMPT)).stopReason).toBe('end_turn')

      await expect(
        agent.agent.request(acp.methods.agent.session.fork, {
          sessionId: parentId,
          cwd: agent.workspace,
          cursorId: cursorIdForEntry(randomUUID()),
        }),
      ).rejects.toMatchObject({ code: JSONRPC_INVALID_PARAMS })
    },
    E2E_TURN_TIMEOUT_MS,
  )

  it(
    'reports and sets the session name with /name after a real turn',
    async () => {
      const agent = live()
      const sessionId = await openPinnedSession(agent)
      expect((await promptOn(sessionId, ECHO_PROMPT)).stopReason).toBe('end_turn')

      // The first prompt titled the session, so a bare /name reads that back.
      let textBefore = agent.agentText(sessionId).length
      expect((await promptOn(sessionId, '/name')).stopReason).toBe('end_turn')
      expect(agent.agentText(sessionId).slice(textBefore)).toBe(builtinTextName(deriveTitle(ECHO_PROMPT)))

      textBefore = agent.agentText(sessionId).length
      expect((await promptOn(sessionId, `/name ${RENAME_ARGUMENT}`)).stopReason).toBe('end_turn')
      expect(agent.agentText(sessionId).slice(textBefore)).toBe(
        `${builtinTextNameNormalized(RENAME_ARGUMENT, RENAMED)}${BUILTIN_TEXT_PARAGRAPH_BREAK}${builtinTextNameSet(RENAMED)}`,
      )
      await agent.waitForUpdate(
        sessionId,
        (update) => update.sessionUpdate === 'session_info_update' && update.title === RENAMED,
        E2E_TURN_TIMEOUT_MS,
      )
      const listed = await agent.agent.request(acp.methods.agent.session.list, { cwd: agent.workspace })
      expect(listed.sessions.find((session) => session.sessionId === sessionId)?.title).toBe(RENAMED)
    },
    E2E_TURN_TIMEOUT_MS,
  )

  it(
    'reports the session with /session after a real turn, without running one',
    async () => {
      const agent = live()
      const sessionId = await openPinnedSession(agent)
      expect((await promptOn(sessionId, ECHO_PROMPT)).stopReason).toBe('end_turn')

      const textBefore = agent.agentText(sessionId).length
      const response = await promptOn(sessionId, '/session')

      expect(response.stopReason).toBe('end_turn')
      // No user entry was appended, so there is nothing to fork from.
      expect(cursorUpdates(agent, sessionId)).toEqual([])
      const info = agent.agentText(sessionId).slice(textBefore)
      expect(info).toContain(`File: ${sessionFilePath(agent.sessionDir, sessionId)}`)
      expect(info).toContain(`ID: ${sessionId}`)
      expect(info).toContain('User: 1')
    },
    E2E_TURN_TIMEOUT_MS,
  )

  it(
    'reports Pi refusing /compact on a one-turn session as text, and the session carries on',
    async () => {
      const agent = live()
      const sessionId = await openPinnedSession(agent)
      expect((await promptOn(sessionId, ECHO_PROMPT)).stopReason).toBe('end_turn')

      const textBefore = agent.agentText(sessionId).length
      expect((await promptOn(sessionId, '/compact')).stopReason).toBe('end_turn')
      expect(agent.agentText(sessionId).slice(textBefore)).toContain(builtinTextCompactionFailed(NOTHING_TO_COMPACT))
      expect((await promptOn(sessionId, '/session')).stopReason).toBe('end_turn')
    },
    E2E_TURN_TIMEOUT_MS,
  )

  it(
    'cancels a turn through the prompt request cancellation signal',
    async () => {
      const agent = live()
      const sessionId = await openPinnedSession(agent)
      agent.answerPermissions(() => ({ outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } }))
      const cancellation = new AbortController()
      const pending = agent.agent.request(
        acp.methods.agent.session.prompt,
        { sessionId, prompt: [{ type: 'text', text: SLEEP_PROMPT }] },
        { cancellationSignal: cancellation.signal },
      )
      const cancelled = expect(pending).resolves.toMatchObject({ stopReason: 'cancelled' })
      await agent.waitForUpdate(sessionId, (update) => update.sessionUpdate === 'tool_call', E2E_TURN_TIMEOUT_MS)

      // `$/cancel_request` on the prompt, not `session/cancel`; both converge on
      // the same abort path in the adapter.
      cancellation.abort()
      await cancelled
      expect(agent.child.exitCode).toBeNull()
    },
    E2E_TURN_TIMEOUT_MS,
  )
})

/** The replayed user messages for one session, joined. */
function userMessageText(agent: SpawnedAgent, sessionId: string): string {
  return agent
    .sessionUpdates(sessionId)
    .filter((update) => update.sessionUpdate === 'user_message_chunk')
    .map((update) => (update.content.type === 'text' ? update.content.text : ''))
    .join('\n')
}

/** The cursors one session announced, in order. */
function cursorUpdates(agent: SpawnedAgent, sessionId: string): CursorUpdate[] {
  return agent.sessionUpdates(sessionId).flatMap((update) => (update.sessionUpdate === 'cursor_update' ? [update] : []))
}

/** One line of a session file, read as the transcript rather than as a type. */
interface StoredEntry {
  readonly type?: unknown
  readonly id?: unknown
  readonly parentId?: unknown
  readonly message?: unknown
}

/** The stored file for one session in the flat e2e store. */
function sessionFilePath(sessionDir: string, sessionId: string): string {
  const suffix = `${SESSION_ID_SEPARATOR}${sessionId}${SESSION_FILE_EXTENSION}`
  const name = readdirSync(sessionDir).find((candidate) => candidate.endsWith(suffix))
  if (name === undefined) throw new Error(`e2e: no session file for ${sessionId} under ${sessionDir}`)
  return join(sessionDir, name)
}

/** A session file's tree entries in file order, header dropped. */
function storedEntries(path: string): StoredEntry[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as StoredEntry)
    .filter((entry) => entry.type !== SESSION_ENTRY_TYPE_HEADER)
}

/** An entry's Pi id, named loudly: an undefined id would otherwise compare equal
 * to another missing one and pass. */
function entryId(entry: StoredEntry | undefined, path: string): string {
  if (typeof entry?.id !== 'string') throw new Error(`e2e: ${path} holds an entry with no id`)
  return entry.id
}

/** The entry a fork at the second prompt cuts on: Pi appends the user entry as a
 * turn starts, so the entry before it in file order closes the previous turn. */
function entryBeforeSecondUserMessage(path: string): StoredEntry | undefined {
  const entries = storedEntries(path)
  const userIndexes = entries.flatMap((entry, index) => (isUserMessageEntry(entry) ? [index] : []))
  const secondIndex = userIndexes[1]
  if (secondIndex === undefined) throw new Error(`e2e: ${path} holds fewer than two user messages`)
  return entries[secondIndex - 1]
}

function isUserMessageEntry(entry: StoredEntry): boolean {
  if (entry.type !== ENTRY_TYPE_MESSAGE) return false
  const message = entry.message
  if (typeof message !== 'object' || message === null) return false
  return (message as { readonly role?: unknown }).role === ROLE_USER
}
