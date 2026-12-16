/**
 * Live-Pi subagents: a real model calls the adapter's subagent tools, and a
 * real second Pi runs each subagent. These cases prove what a scripted Pi
 * cannot: that Pi loads the extension, accepts its tool schemas from a model,
 * starts the result's turn on its own, and files a subagent where a later
 * opening of the session finds it.
 *
 * Skipped unless RUN_PI_E2E=true (see e2eGate.ts).
 */

import * as acp from '@agentclientprotocol/sdk/unstable'
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { afterEach, expect, it } from 'vitest'

import {
  ENV_PLAN_TOOL,
  PERMISSION_OPTION_ALLOW_ONCE,
  PLAN_ENTRY_PRIORITY,
  PLAN_TOOL,
  PLAN_TOOL_ON,
  SUBAGENT_TOOL_LIST,
  SUBAGENT_TOOL_MESSAGE,
  SUBAGENT_TOOL_START,
  SUBAGENT_TOOL_WAIT,
} from '../../constants.js'
import { describeE2E, E2E_BOOT_AND_TURN_TIMEOUT_MS, E2E_TURN_TIMEOUT_MS } from './e2eGate.js'
import type { PermissionAnswer, SpawnedAgent } from './spawnedAgentFixture.js'
import { createSpawnedAgent, openPinnedSession } from './spawnedAgentFixture.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const ALLOW_ONCE: PermissionAnswer = () => ({ outcome: { outcome: 'selected', optionId: PERMISSION_OPTION_ALLOW_ONCE } })
const SUBAGENTS_CAPABILITY = { subagents: {} }
const SUBAGENT_TITLE = 'echo check'
const FIRST_MARKER = 'plum-5520'
const SECOND_MARKER = 'fig-9917'
const RESULT_PREFIX = 'RESULT:'

function echoTask(marker: string): string {
  return `Run the shell command \`echo ${marker}\` with the bash tool and reply with exactly its output.`
}

/** The agent ends its turn after the start, so the result has to start one. */
const BACKGROUND_PROMPT = [
  `Call the ${SUBAGENT_TOOL_START} tool exactly once, with title "${SUBAGENT_TITLE}" and this task: "${echoTask(FIRST_MARKER)}"`,
  'Then reply with the single word STARTED and end your turn. Call no other tool.',
  `Later a message arrives with the subagent's result. When it does, reply with one line: ${RESULT_PREFIX} followed by the subagent's output.`,
].join('\n')

const ALL_TOOLS_PROMPT = [
  'Do these steps in order, calling no other tools:',
  `1. Call ${SUBAGENT_TOOL_START} with title "${SUBAGENT_TITLE}" and task "${echoTask(FIRST_MARKER)}"`,
  `2. Call ${SUBAGENT_TOOL_WAIT} with no arguments and read the result.`,
  `3. Call ${SUBAGENT_TOOL_MESSAGE} for that subagent with message "Now run \`echo ${SECOND_MARKER}\` with the bash tool and reply with exactly its output."`,
  `4. Call ${SUBAGENT_TOOL_WAIT} again and read the result.`,
  `5. Call ${SUBAGENT_TOOL_LIST}.`,
  `6. Reply with one line: ${RESULT_PREFIX} followed by both outputs separated by a space.`,
].join('\n')

const LIST_PROMPT = `Call ${SUBAGENT_TOOL_LIST} and reply with one line: ${RESULT_PREFIX} followed by each subagent's title.`

const PLAN_STEPS = [`Run echo ${FIRST_MARKER}`, `Run echo ${SECOND_MARKER}`]
const PLAN_PROMPT = [
  `Call ${SUBAGENT_TOOL_START} exactly once, with title "${SUBAGENT_TITLE}", steps ${JSON.stringify(PLAN_STEPS)}, and this task:`,
  `"Run \`echo ${FIRST_MARKER}\`, then \`echo ${SECOND_MARKER}\`, each with the bash tool, and reply with both outputs."`,
  `Then call ${SUBAGENT_TOOL_WAIT} with no arguments and reply with one line: ${RESULT_PREFIX} followed by the subagent's reply.`,
].join('\n')

/** Four model turns and two subagent turns run inside the one prompt. */
const ALL_TOOLS_TIMEOUT_MS = E2E_BOOT_AND_TURN_TIMEOUT_MS + E2E_TURN_TIMEOUT_MS

describeE2E('pi live subagents', () => {
  let fixture: SpawnedAgent | null = null
  /** Deleted after each case: a subagent's files live in Pi's agent dir, outside the scratch store. */
  let openedSessionId: string | null = null

  afterEach(async () => {
    try {
      if (fixture !== null && openedSessionId !== null) {
        await fixture.agent.request(acp.methods.agent.session.delete, { sessionId: openedSessionId })
      }
    } finally {
      await fixture?.stop()
      fixture = null
      openedSessionId = null
    }
  })

  async function open(clientCapabilities: acp.ClientCapabilities, env: Readonly<Record<string, string>> = {}): Promise<{ agent: SpawnedAgent; sessionId: string }> {
    fixture = await createSpawnedAgent({ clientCapabilities, onPermission: ALLOW_ONCE, env })
    openedSessionId = await openPinnedSession(fixture)
    return { agent: fixture, sessionId: openedSessionId }
  }

  function prompt(agent: SpawnedAgent, sessionId: string, text: string): Promise<acp.PromptResponse> {
    return agent.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] })
  }

  function subagentIds(agent: SpawnedAgent, sessionId: string): string[] {
    return agent
      .sessionUpdates(sessionId)
      .flatMap((update) => (update.sessionUpdate === 'subagent_update' ? [update.sessionId] : []))
      .filter((id, index, ids) => ids.indexOf(id) === index)
  }

  function kinds(updates: readonly SessionUpdate[]): string[] {
    return updates.map((update) => update.sessionUpdate)
  }

  it(
    'keeps the prompt of a client without the capability open until the background result has been handled',
    async () => {
      const { agent, sessionId } = await open({})

      const response = await prompt(agent, sessionId, BACKGROUND_PROMPT)

      expect(response.stopReason).toBe('end_turn')
      // The result's turn, which Pi started on its own, streamed inside the prompt.
      expect(agent.agentText(sessionId)).toMatch(new RegExp(`${RESULT_PREFIX}\\s*${FIRST_MARKER}`))
      // Nothing names another session: the subagent stayed inside the adapter.
      expect(agent.updates.every((notification) => notification.sessionId === sessionId)).toBe(true)
      expect(kinds(agent.sessionUpdates(sessionId))).not.toContain('subagent_update')
      // Its shell command still asked the user, on the main session.
      expect(agent.permissionRequests.map((request) => request.sessionId)).toEqual([sessionId])
      // The subagent's spend is in the session total the last usage_update reports.
      const usage = agent.sessionUpdates(sessionId).filter((update) => update.sessionUpdate === 'usage_update')
      expect(usage.length).toBeGreaterThanOrEqual(2)
    },
    ALL_TOOLS_TIMEOUT_MS,
  )

  it(
    'shows a client with the capability each subagent as a session of its own across all four tools',
    async () => {
      const { agent, sessionId } = await open(SUBAGENTS_CAPABILITY)

      const response = await prompt(agent, sessionId, ALL_TOOLS_PROMPT)

      expect(response.stopReason).toBe('end_turn')
      const text = agent.agentText(sessionId)
      expect(text).toContain(FIRST_MARKER)
      expect(text).toContain(SECOND_MARKER)

      const [subagentId, ...others] = subagentIds(agent, sessionId)
      if (subagentId === undefined) throw new Error('the main session announced no subagent')
      expect(others).toEqual([])

      // The announce precedes every frame that bears the subagent's id.
      const announce = agent.updates.findIndex(
        (notification) => notification.sessionId === sessionId && notification.update.sessionUpdate === 'subagent_update',
      )
      const firstOwn = agent.updates.findIndex((notification) => notification.sessionId === subagentId)
      expect(announce).toBeGreaterThanOrEqual(0)
      expect(firstOwn).toBeGreaterThan(announce)

      // The subagent's work and its permission requests are on its own session.
      const own = agent.sessionUpdates(subagentId)
      expect(kinds(own)).toEqual(expect.arrayContaining(['session_message', 'tool_call', 'agent_message_chunk', 'usage_update']))
      expect(agent.agentText(subagentId)).toContain(FIRST_MARKER)
      expect(agent.agentText(subagentId)).toContain(SECOND_MARKER)
      expect(agent.permissionRequests.map((request) => request.sessionId)).toEqual([subagentId, subagentId])

      // Each of the four tools completed, linked to the subagent it operated on.
      for (const tool of [SUBAGENT_TOOL_START, SUBAGENT_TOOL_MESSAGE, SUBAGENT_TOOL_WAIT, SUBAGENT_TOOL_LIST]) {
        const started = agent.sessionUpdates(sessionId).filter((update) => update.sessionUpdate === 'tool_call' && update.name === tool)
        expect(started.length, tool).toBeGreaterThan(0)
        for (const call of started) {
          if (call.sessionUpdate !== 'tool_call') continue
          const completed = agent
            .sessionUpdates(sessionId)
            .find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === call.toolCallId && update.status === 'completed')
          expect(completed, tool).toMatchObject({ content: expect.arrayContaining([{ type: 'session', sessionId: subagentId }]) })
        }
      }

      // It ended idle twice, and the client may cancel it only while it runs.
      const states = agent
        .sessionUpdates(sessionId)
        .flatMap((update) => (update.sessionUpdate === 'subagent_update' && update.state?.state === 'idle' ? [update] : []))
      expect(states).toHaveLength(2)
      expect(states.at(-1)).toMatchObject({ state: { state: 'idle', stopReason: 'end_turn' }, capabilities: { cancel: null } })
    },
    ALL_TOOLS_TIMEOUT_MS,
  )

  it(
    'finds a stored subagent again after the session is closed, and replays it on load',
    async () => {
      const { agent, sessionId } = await open(SUBAGENTS_CAPABILITY)
      await prompt(agent, sessionId, BACKGROUND_PROMPT)
      await agent.waitForText(sessionId, (text) => text.includes(RESULT_PREFIX), E2E_TURN_TIMEOUT_MS)
      const [subagentId] = subagentIds(agent, sessionId)
      if (subagentId === undefined) throw new Error('the main session announced no subagent')
      // The turn that handles the result has to settle before the close, or the
      // close cancels it. It runs after the prompt's own turn, so its settle is
      // the usage_update after the last text, which is the result's reply.
      await agent.waitForUpdate(
        sessionId,
        (update) => {
          const updates = agent.sessionUpdates(sessionId)
          const lastText = updates.map((seen) => seen.sessionUpdate).lastIndexOf('agent_message_chunk')
          return update.sessionUpdate === 'usage_update' && updates.indexOf(update) > lastText
        },
        E2E_TURN_TIMEOUT_MS,
      )
      await agent.agent.request(acp.methods.agent.session.close, { sessionId })
      const seenBeforeLoad = agent.updates.length

      await agent.agent.request(acp.methods.agent.session.load, { sessionId, cwd: agent.workspace, mcpServers: [] })

      const replayed = agent.updates.slice(seenBeforeLoad)
      const announce = replayed.findIndex(
        (notification) => notification.sessionId === sessionId && notification.update.sessionUpdate === 'subagent_update',
      )
      expect(replayed[announce]?.update).toMatchObject({ sessionUpdate: 'subagent_update', sessionId: subagentId, title: SUBAGENT_TITLE })
      const ownReplayed = replayed.filter((notification) => notification.sessionId === subagentId)
      expect(replayed.indexOf(ownReplayed[0] as (typeof replayed)[number])).toBeGreaterThan(announce)
      expect(kinds(ownReplayed.map((notification) => notification.update))).toEqual(
        expect.arrayContaining(['session_message', 'tool_call', 'agent_message_chunk']),
      )

      const textBefore = agent.agentText(sessionId).length
      await prompt(agent, sessionId, LIST_PROMPT)
      expect(agent.agentText(sessionId).slice(textBefore)).toContain(SUBAGENT_TITLE)
    },
    ALL_TOOLS_TIMEOUT_MS,
  )

  it(
    'opens a subagent started with steps on a pending plan, which the subagent completes with the plan tool',
    async () => {
      const { agent, sessionId } = await open(SUBAGENTS_CAPABILITY, { [ENV_PLAN_TOOL]: PLAN_TOOL_ON })

      const response = await prompt(agent, sessionId, PLAN_PROMPT)

      expect(response.stopReason).toBe('end_turn')
      const [subagentId] = subagentIds(agent, sessionId)
      if (subagentId === undefined) throw new Error('the main session announced no subagent')
      const own = agent.sessionUpdates(subagentId)
      const plans = own.flatMap((update) => (update.sessionUpdate === 'plan' ? [update.entries] : []))
      const planOf = (status: string) => PLAN_STEPS.map((content) => ({ content, status, priority: PLAN_ENTRY_PRIORITY }))
      expect(plans[0]).toEqual(planOf('pending'))
      // The later plans are the subagent's own calls: the first keeps the seeded steps, and the last has every one done.
      expect(plans[1]?.map(({ content }) => content)).toEqual(PLAN_STEPS)
      expect(plans.at(-1)).toEqual(planOf('completed'))
      expect(own.some((update) => update.sessionUpdate === 'tool_call' && update.name === PLAN_TOOL)).toBe(false)
    },
    ALL_TOOLS_TIMEOUT_MS,
  )
})
