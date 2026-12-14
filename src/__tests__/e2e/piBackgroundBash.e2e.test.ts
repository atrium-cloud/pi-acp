/**
 * Live-Pi background bash: shell calls stream from their output logs, a
 * backgrounded process keeps its terminal live past its turn, its exit starts a
 * turn on an idle session, and `session/load` replays a call from its log.
 * Every case boots its own adapter. Skipped unless RUN_PI_E2E=true (see e2eGate.ts).
 */

import { rmSync } from 'node:fs'

import * as acp from '@agentclientprotocol/sdk/unstable'
import type { PromptResponse, SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { afterEach, expect, it, vi } from 'vitest'

import {
  BASH_PROCESS_ID_PATTERN,
  BASH_TOOL,
  BASH_TOOL_KILL,
  ENV_BASH_AUTO_BACKGROUND_SECONDS,
  META_KEY_ACP_STACK_NAMESPACE,
  META_KEY_BACKGROUNDED,
  PERMISSION_OPTION_ALLOW_ONCE,
  TERMINAL_REPLAY_LINES_DEFAULT,
} from '../../constants.js'
import { describeE2E, E2E_SETUP_TIMEOUT_MS, E2E_TURN_TIMEOUT_MS } from './e2eGate.js'
import type { PermissionAnswer, SpawnedAgent } from './spawnedAgentFixture.js'
import { createScratchPaths, createSpawnedAgent, openPinnedSession } from './spawnedAgentFixture.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const ALLOW_ONCE: PermissionAnswer = () => ({ outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } })

/** A model that leaves out `background: true` still gets its long command
 * backgrounded within the turn budget, so the cases test the adapter, not the model. */
const AUTO_BACKGROUND_SECONDS = '5'
const AGENT_ENV = { [ENV_BASH_AUTO_BACKGROUND_SECONDS]: AUTO_BACKGROUND_SECONDS }

const TICKER_COMMAND = 'node -e "let i=0;setInterval(()=>console.log(i++),100)"'
const TICKER_FRAGMENT = 'setInterval'
const TICKER_PROMPT = `Call your ${BASH_TOOL} tool exactly once, with \`background\` set to true and this exact command: ${TICKER_COMMAND}\nDo not call any other tool. Once it returns, reply with the single word STARTED and stop.`
const UNRELATED_PROMPT = 'Reply with the single word blue and nothing else. Do not call any tool.'
const killPrompt = (processId: string): string =>
  `Call your ${BASH_TOOL_KILL} tool with id ${processId} to stop that background process. Do not call any other tool. Then reply with the single word STOPPED.`

const SEQ_LINES = 5000
const SEQ_COMMAND = `seq 1 ${SEQ_LINES}`
const SEQ_PROMPT = `Call your ${BASH_TOOL} tool exactly once, in the foreground (leave \`background\` unset), with this exact command: ${SEQ_COMMAND}\nDo not call any other tool. Once it returns, reply with the single word DONE.`
const SEQ_EXIT_CODE = 0

/** Long enough that the turn which backgrounds it ends before it exits. */
const WAKE_SLEEP_SECONDS = 20
const WAKE_FRAGMENT = 'wake-marker'
const WAKE_COMMAND = `sleep ${WAKE_SLEEP_SECONDS}; echo ${WAKE_FRAGMENT}`
const WAKE_PROMPT = `Call your ${BASH_TOOL} tool exactly once, with \`background\` set to true and this exact command: ${WAKE_COMMAND}\nDo not wait for it and do not call any other tool. Once it returns, reply with the single word WAITING and end your turn. When you are later told the command exited, reply with the single word WOKE.`
const WAKE_EXIT_CODE = 0

/** The ticker, the unrelated question and the kill. */
const TICKER_CASE_TIMEOUT_MS = E2E_SETUP_TIMEOUT_MS + 4 * E2E_TURN_TIMEOUT_MS
/** Two adapter boots against one session store, plus the turn the first runs. */
const REPLAY_CASE_TIMEOUT_MS = 2 * E2E_SETUP_TIMEOUT_MS + E2E_TURN_TIMEOUT_MS
/** The prompted turn, the exit, and the turn the exit starts. */
const WAKE_CASE_TIMEOUT_MS = E2E_SETUP_TIMEOUT_MS + 3 * E2E_TURN_TIMEOUT_MS
const POLL_INTERVAL_MS = 50
/** The ticker prints every 100 ms and the adapter reads its log every 250 ms, so a few seconds is ample. */
const DELTA_WAIT_MS = 10_000

type ToolCallUpdate = Extract<SessionUpdate, { sessionUpdate: 'tool_call_update' }>

/** One update of a tool call, at its position among the session's updates. */
interface Placed {
  readonly index: number
  readonly update: ToolCallUpdate
}

describeE2E('pi live background bash', () => {
  let fixture: SpawnedAgent | null = null
  let sharedScratchRoot: string | null = null

  afterEach(async () => {
    await fixture?.stop()
    fixture = null
    if (sharedScratchRoot !== null) {
      rmSync(sharedScratchRoot, { recursive: true, force: true })
      sharedScratchRoot = null
    }
  })

  async function promptText(agent: SpawnedAgent, sessionId: string, text: string): Promise<PromptResponse> {
    return await agent.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] })
  }

  it(
    'keeps a backgrounded terminal streaming across turns and ends it with a null exit once bash_kill stops it',
    async () => {
      fixture = await createSpawnedAgent({ onPermission: ALLOW_ONCE, env: AGENT_ENV })
      const agent = fixture
      const sessionId = await openPinnedSession(agent)

      await promptText(agent, sessionId, TICKER_PROMPT)
      const callId = shellCallId(agent.sessionUpdates(sessionId), TICKER_FRAGMENT)
      const end = endOf(agent.sessionUpdates(sessionId), callId)
      expect(end.update.status).toBe('completed')
      expect(recordOf(meta(end.update)[META_KEY_ACP_STACK_NAMESPACE])?.[META_KEY_BACKGROUNDED]).toBe(true)
      expect(meta(end.update)['terminal_exit']).toBeUndefined()
      const processId = processIdOf(end.update)

      expect((await promptText(agent, sessionId, UNRELATED_PROMPT)).stopReason).toBe('end_turn')
      // During that turn or after it: a one-word turn can end inside one log poll.
      await waitForCall(agent, sessionId, callId, (placed) => placed.index > end.index && isDelta(placed), DELTA_WAIT_MS)
      const thirdStart = agent.sessionUpdates(sessionId).length
      expect(callUpdates(agent.sessionUpdates(sessionId).slice(0, thirdStart), callId).filter(isExit)).toEqual([])

      await promptText(agent, sessionId, killPrompt(processId))
      const exit = await waitForCall(agent, sessionId, callId, isExit, E2E_TURN_TIMEOUT_MS)
      expect(exit.index).toBeGreaterThanOrEqual(thirdStart)
      expect(meta(exit.update)['terminal_exit']).toMatchObject({ terminal_id: callId, exit_code: null })
    },
    TICKER_CASE_TIMEOUT_MS,
  )

  it(
    "streams a foreground call's whole output from its log, and replays its tail from the log to a second adapter process",
    async () => {
      const paths = createScratchPaths()
      sharedScratchRoot = paths.root
      const first = await createSpawnedAgent({ paths, onPermission: ALLOW_ONCE, env: AGENT_ENV })
      let sessionId: string
      let callId: string
      try {
        sessionId = await openPinnedSession(first)
        await promptText(first, sessionId, SEQ_PROMPT)
        const updates = first.sessionUpdates(sessionId)
        callId = shellCallId(updates, SEQ_COMMAND)
        const placed = callUpdates(updates, callId)
        const end = endOf(updates, callId)
        const deltas = placed.filter((entry) => meta(entry.update)['terminal_output_delta'] !== undefined)

        expectSeqLines(deltas.map((entry) => terminalData(entry.update, 'terminal_output_delta')).join(''), 1, SEQ_LINES)
        expect(deltas.every((entry) => entry.index < end.index)).toBe(true)
        expect(placed.filter((entry) => meta(entry.update)['terminal_output'] !== undefined)).toEqual([])
        expect(end.update.status).toBe('completed')
        expect(meta(end.update)['terminal_exit']).toMatchObject({ terminal_id: callId, exit_code: SEQ_EXIT_CODE })
      } finally {
        await first.stop()
      }

      fixture = await createSpawnedAgent({ paths, env: AGENT_ENV })
      const agent = fixture
      await agent.agent.request(acp.methods.agent.session.load, { sessionId, cwd: paths.workspace, mcpServers: [] })

      // The replay precedes the response, so the transcript is already in hand.
      const replayed = agent.sessionUpdates(sessionId)
      const announced = replayed.findIndex((update) => update.sessionUpdate === 'tool_call' && update.toolCallId === callId)
      const placed = callUpdates(replayed, callId)
      const snapshot = placed.find((entry) => meta(entry.update)['terminal_output'] !== undefined)
      const end = endOf(replayed, callId)
      if (snapshot === undefined) throw new Error('e2e: the replay sent no terminal_output for the shell call')
      const deltas = placed.filter((entry) => meta(entry.update)['terminal_output_delta'] !== undefined)
      const text = terminalData(snapshot.update, 'terminal_output') + deltas.map((entry) => terminalData(entry.update, 'terminal_output_delta')).join('')

      expect(announced).toBeGreaterThanOrEqual(0)
      expect(snapshot.index).toBeGreaterThan(announced)
      expect(end.index).toBeGreaterThan(snapshot.index)
      expectSeqLines(text, SEQ_LINES - TERMINAL_REPLAY_LINES_DEFAULT + 1, SEQ_LINES)
      expect(meta(end.update)['terminal_output']).toBeUndefined()
      expect(meta(end.update)['terminal_exit']).toMatchObject({ terminal_id: callId, exit_code: SEQ_EXIT_CODE })
    },
    REPLAY_CASE_TIMEOUT_MS,
  )

  it(
    'reports a background exit on an idle session, then streams the turn the exit starts with no prompt',
    async () => {
      fixture = await createSpawnedAgent({ onPermission: ALLOW_ONCE, env: AGENT_ENV })
      const agent = fixture
      const sessionId = await openPinnedSession(agent)

      expect((await promptText(agent, sessionId, WAKE_PROMPT)).stopReason).toBe('end_turn')
      const settled = agent.sessionUpdates(sessionId).length
      const callId = shellCallId(agent.sessionUpdates(sessionId), WAKE_FRAGMENT)
      expect(recordOf(meta(endOf(agent.sessionUpdates(sessionId), callId).update)[META_KEY_ACP_STACK_NAMESPACE])?.[META_KEY_BACKGROUNDED]).toBe(true)

      const exit = await waitForCall(agent, sessionId, callId, isExit, E2E_TURN_TIMEOUT_MS)
      // An exit inside the prompted turn would be steered into it and start nothing.
      expect(exit.index).toBeGreaterThanOrEqual(settled)
      expect(meta(exit.update)['terminal_exit']).toMatchObject({ terminal_id: callId, exit_code: WAKE_EXIT_CODE })

      await vi.waitFor(
        () => {
          const reply = agent.sessionUpdates(sessionId).findIndex((update, index) => index > exit.index && update.sessionUpdate === 'agent_message_chunk')
          expect(reply).toBeGreaterThan(exit.index)
        },
        { timeout: E2E_TURN_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
      )
    },
    WAKE_CASE_TIMEOUT_MS,
  )
})

/** The `bash` call whose command contains `fragment`; a model that ran something else fails here. */
function shellCallId(updates: readonly SessionUpdate[], fragment: string): string {
  const call = updates.find(
    (update) =>
      update.sessionUpdate === 'tool_call' &&
      update.name === BASH_TOOL &&
      String(recordOf(update.rawInput)?.['command'] ?? '').includes(fragment),
  )
  if (call?.sessionUpdate !== 'tool_call') throw new Error(`e2e: no ${BASH_TOOL} call ran a command containing ${JSON.stringify(fragment)}`)
  return call.toolCallId
}

function callUpdates(updates: readonly SessionUpdate[], toolCallId: string): Placed[] {
  return updates.flatMap((update, index) =>
    update.sessionUpdate === 'tool_call_update' && update.toolCallId === toolCallId ? [{ index, update }] : [],
  )
}

/** The update that gives the call its final status. */
function endOf(updates: readonly SessionUpdate[], toolCallId: string): Placed {
  const end = callUpdates(updates, toolCallId).find((placed) => placed.update.status === 'completed' || placed.update.status === 'failed')
  if (end === undefined) throw new Error(`e2e: tool call ${toolCallId} never ended`)
  return end
}

function isDelta(placed: Placed): boolean {
  return meta(placed.update)['terminal_output_delta'] !== undefined
}

function isExit(placed: Placed): boolean {
  return meta(placed.update)['terminal_exit'] !== undefined
}

async function waitForCall(
  agent: SpawnedAgent,
  sessionId: string,
  toolCallId: string,
  matches: (placed: Placed) => boolean,
  timeoutMs: number,
): Promise<Placed> {
  return await vi.waitFor(
    () => {
      const found = callUpdates(agent.sessionUpdates(sessionId), toolCallId).find(matches)
      if (found === undefined) throw new Error(`e2e: no matching update for tool call ${toolCallId} yet`)
      return found
    },
    { timeout: timeoutMs, interval: POLL_INTERVAL_MS },
  )
}

/** The process id the extension put in the result's `details`, which the model names to the companion tools. */
function processIdOf(update: ToolCallUpdate): string {
  const processId = recordOf(recordOf(update.rawOutput)?.['details'])?.['processId']
  if (typeof processId !== 'string' || !BASH_PROCESS_ID_PATTERN.test(processId)) {
    throw new Error(`e2e: the backgrounded result carries no process id: ${JSON.stringify(update.rawOutput)}`)
  }
  return processId
}

function terminalData(update: ToolCallUpdate, key: 'terminal_output' | 'terminal_output_delta'): string {
  const data = recordOf(meta(update)[key])?.['data']
  if (typeof data !== 'string') throw new Error(`e2e: ${key} carries no string data`)
  return data
}

function meta(update: ToolCallUpdate): Record<string, unknown> {
  return update._meta ?? {}
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
}

/** `seq` output from `first` to `last`, one newline-terminated line per number,
 * checked line by line so a failure stays readable. */
function expectSeqLines(text: string, first: number, last: number): void {
  const lines = text.split('\n')
  expect(lines.pop()).toBe('')
  expect(lines.length).toBe(last - first + 1)
  expect(lines[0]).toBe(String(first))
  expect(lines.at(-1)).toBe(String(last))
  expect(lines.every((line, offset) => line === String(first + offset))).toBe(true)
}
