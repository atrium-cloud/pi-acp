import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it } from 'vitest'

import { PLAN_ENTRY_PRIORITY, PLAN_EXTENSION_FILENAME, PLAN_RESULT_MARKER, PLAN_TOOL, PROTOCOL_VERSION, V2_PLAN_ID } from '../constants.js'
import { materializePlanExtension, PLAN_EXTENSION_SOURCE } from '../plan/extension.js'
import { planUpdate } from '../turn/mappers.js'
import { toV2Replay, toV2Updates } from '../turn/v2Mappers.js'
import { type AcpTestFixture, createAcpTestFixture, TEST_SESSION_ID } from './acpTestFixture.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const CWD = '/workspace/project'
const ENTRIES = [
  { content: 'Read the config loader', status: 'completed' },
  { content: 'Fix the parser', status: 'in_progress' },
  { content: 'Run the tests', status: 'pending' },
] as const
const PLAN = { sessionUpdate: 'plan', entries: ENTRIES.map((entry) => ({ ...entry, priority: PLAN_ENTRY_PRIORITY })) }
const PLAN_RESULT = { content: [{ type: 'text', text: 'Plan updated: 1 of 3 steps completed.' }], details: { [PLAN_RESULT_MARKER]: true, entries: ENTRIES } }
/** What another extension's `update_plan` might return: a plan in its details, unmarked. */
const FOREIGN_RESULT = { content: [{ type: 'text', text: 'Saved.' }], details: { entries: ENTRIES } }
const FAILED_RESULT = { content: [{ type: 'text', text: 'Validation failed' }] }
const PLAN_TOOL_ON = { planTool: true, planExtensionPath: '/tmp/pi-acp-test-plan.mjs' }

interface RegisteredTool {
  name: string
  description: string
  parameters: { required: string[] }
  execute: (toolCallId: string, params: unknown) => Promise<unknown>
}

function loadTool(): RegisteredTool | undefined {
  const factory = (new Function(PLAN_EXTENSION_SOURCE.replace('export default function', 'return function')) as () => (pi: unknown) => void)()
  let tool: RegisteredTool | undefined
  factory({ registerTool: (registered: RegisteredTool) => (tool = registered) })
  return tool
}

let fixture: AcpTestFixture | null = null

afterEach(async () => {
  await fixture?.close()
  fixture = null
})

/** Runs one prompted turn whose only tool call is an `update_plan` ending with `result`,
 * on a session whose Pi loaded the plan extension when `planTool` is set. */
async function planTurn(result: unknown, isError: boolean, planTool?: typeof PLAN_TOOL_ON): Promise<acp.SessionUpdate[]> {
  fixture = createAcpTestFixture(
    {
      onPrompt: (emit) => {
        emit({ type: 'agent_start' } as never)
        emit({ type: 'tool_execution_start', toolCallId: 'tc-plan', toolName: PLAN_TOOL, args: { entries: ENTRIES } } as never)
        emit({ type: 'tool_execution_end', toolCallId: 'tc-plan', toolName: PLAN_TOOL, result, isError } as never)
        emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } } as never)
        emit({ type: 'agent_settled', aborted: false } as never)
      },
    },
    { ...(planTool === undefined ? {} : { planTool }) },
  )
  await fixture.client.request(acp.methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
  await fixture.client.request(acp.methods.agent.session.new, { cwd: CWD, mcpServers: [] })
  await fixture.flushAnnouncements()
  fixture.clearTranscript()
  await fixture.client.request(acp.methods.agent.session.prompt, { sessionId: TEST_SESSION_ID, prompt: [{ type: 'text', text: 'hi' }] })
  return fixture
    .transcript()
    .map((entry) => (entry.params as acp.SessionNotification).update)
    .filter((update) => update.sessionUpdate !== 'usage_update')
}

/** An ordinary tool call's start and its end in `status`. */
function toolCall(status: 'completed' | 'failed'): unknown[] {
  return [
    expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'tc-plan' }),
    expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-plan', status }),
  ]
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('the plan tool extension', () => {
  it('registers update_plan, telling the agent to keep a plan for multi-step work as each step starts and finishes', () => {
    const tool = loadTool()
    expect(tool?.name).toBe(PLAN_TOOL)
    expect(tool?.description).toContain('Keep a plan for multi-step work and update it as each step starts and as it finishes')
    expect(tool?.parameters.required).toEqual(['entries'])
  })

  it('returns the whole plan in its details and a count for the agent', async () => {
    await expect(loadTool()?.execute('tc-plan', { entries: ENTRIES })).resolves.toEqual(PLAN_RESULT)
  })

  it('is written as an .mjs module matching the source that imports as native ESM', async () => {
    const path = materializePlanExtension()
    expect(basename(path)).toBe(PLAN_EXTENSION_FILENAME)
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(PLAN_EXTENSION_SOURCE)
    const extension = (await import(/* @vite-ignore */ pathToFileURL(path).href)) as { default: unknown }
    expect(typeof extension.default).toBe('function')
    rmSync(path, { force: true })
  })
})

describe('a plan tool call', () => {
  it('shows only as the plan it sets', async () => {
    expect(await planTurn(PLAN_RESULT, false, PLAN_TOOL_ON)).toEqual([PLAN])
  })

  it('shows as the failed tool call it is when Pi refuses it', async () => {
    expect(await planTurn(FAILED_RESULT, true, PLAN_TOOL_ON)).toEqual(toolCall('failed'))
  })

  it("leaves another extension's update_plan an ordinary tool call while the plan tool is off, failures included", async () => {
    expect(await planTurn(FOREIGN_RESULT, false)).toEqual(toolCall('completed'))
    await fixture?.close()
    expect(await planTurn(FAILED_RESULT, true)).toEqual(toolCall('failed'))
  })

  it('reaches a v2 client as the session plan, live and replayed', () => {
    const v2Plan = { sessionUpdate: 'plan_update', plan: { type: 'items', planId: V2_PLAN_ID, entries: PLAN.entries } }
    const update = planUpdate(ENTRIES)
    expect(toV2Updates(update)).toEqual([v2Plan])
    expect(toV2Replay([update], () => 'minted')).toEqual([v2Plan])
  })
})
