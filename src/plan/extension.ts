import { PLAN_ENTRY_STATUSES, PLAN_EXTENSION_FILENAME, PLAN_RESULT_MARKER, PLAN_TOOL } from '../constants.js'
import { materializeExtension } from '../pi/extensionFile.js'
import type { PlanStep } from '../turn/mappers.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const PLAN_TOOL_LABEL = 'Update plan'
const PLAN_TOOL_DESCRIPTION =
  'Keep a plan for multi-step work and update it as each step starts and as it finishes. Send the whole plan on every call, each step with its status; it replaces the previous one.'
const PLAN_TOOL_SNIPPET = 'Keep a plan of multi-step work, updated as each step starts and finishes'
const PLAN_TOOL_GUIDELINES: readonly string[] = [
  `For work of several steps, keep a plan with ${PLAN_TOOL}: send it once the steps are clear, then again as each step starts (in_progress) and as it finishes (completed).`,
  'Send every step on each call, the finished ones included, and revise the steps when the work changes.',
]
const PLAN_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    entries: {
      type: 'array',
      description: 'Every step of the plan, in order',
      items: {
        type: 'object',
        properties: {
          content: { type: 'string', minLength: 1, description: 'The step, in a few words' },
          status: { type: 'string', enum: PLAN_ENTRY_STATUSES, description: 'pending, in_progress or completed' },
        },
        required: ['content', 'status'],
      },
    },
  },
  required: ['entries'],
}
const SEEDED_PLAN_HEADING = 'Your plan:'
const SEEDED_PLAN_INSTRUCTION = `Keep this plan current with ${PLAN_TOOL}: mark each step in_progress as you start it and completed as you finish it, sending every step each time.`

// ── Seeded steps ──────────────────────────────────────────────────────────────

/** A subagent's opening plan: each seeded step pending. */
export function pendingSteps(steps: readonly string[]): PlanStep[] {
  return steps.map((content) => ({ content, status: 'pending' }))
}

/** The prompt a subagent starts on: its task, then any seeded steps and how to keep them current. */
export function seededTask(task: string, steps: readonly string[]): string {
  if (steps.length === 0) return task
  const list = steps.map((step, index) => `${index + 1}. ${step}`).join('\n')
  return `${task}\n\n${SEEDED_PLAN_HEADING}\n${list}\n\n${SEEDED_PLAN_INSTRUCTION}`
}

// ── Extension source ──────────────────────────────────────────────────────────

const PLAN_TOOL_DEFINITION = {
  name: PLAN_TOOL,
  label: PLAN_TOOL_LABEL,
  description: PLAN_TOOL_DESCRIPTION,
  promptSnippet: PLAN_TOOL_SNIPPET,
  promptGuidelines: PLAN_TOOL_GUIDELINES,
  parameters: PLAN_TOOL_PARAMETERS,
}

// Plain untyped JS like the gate. Pi validates the arguments against the schema;
// the result's marked details carry the plan, which the adapter reads live and on replay.
export const PLAN_EXTENSION_SOURCE = [
  `const PLAN_TOOL = ${JSON.stringify(PLAN_TOOL_DEFINITION)}`,
  `const MARKER = ${JSON.stringify(PLAN_RESULT_MARKER)}`,
  'export default function (pi) {',
  '  pi.registerTool({',
  '    ...PLAN_TOOL,',
  '    async execute(_toolCallId, params) {',
  '      const entries = params.entries.map(({ content, status }) => ({ content, status }))',
  '      const completed = entries.filter((entry) => entry.status === "completed").length',
  '      return { content: [{ type: "text", text: `Plan updated: ${completed} of ${entries.length} steps completed.` }], details: { [MARKER]: true, entries } }',
  '    },',
  '  })',
  '}',
  '',
].join('\n')

/** Written once at startup; every session loads it with `-e` while the plan tool is on. */
export function materializePlanExtension(): string {
  return materializeExtension(PLAN_EXTENSION_FILENAME, PLAN_EXTENSION_SOURCE)
}
