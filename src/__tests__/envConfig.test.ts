import { describe, expect, it } from 'vitest'

import {
  BASH_AUTO_BACKGROUND_SECONDS_DEFAULT,
  DEFAULT_RPC_TIMEOUT_MS,
  DEFAULT_SUBAGENT_LIMIT,
  ENV_BASH_AUTO_BACKGROUND_SECONDS,
  ENV_HIDE_COMMANDS,
  ENV_IDLE_TIMEOUT_MS,
  ENV_PI_TIMING,
  ENV_PLAN_TOOL,
  ENV_PROVIDERS,
  ENV_RPC_TIMEOUT_MS,
  ENV_SUBAGENT_LIMIT,
  ENV_SUBAGENT_MODEL_REQUIRED,
  ENV_SUBAGENT_MODELS,
  ENV_SUBAGENTS,
  ENV_TERMINAL_REPLAY,
  ENV_TERMINAL_REPLAY_BYTES,
  ENV_TERMINAL_REPLAY_LINES,
  ENV_WARM_SPARE_MAX_AGE_MS,
  resolveBashAutoBackgroundSeconds,
  resolveDeclaresProviders,
  resolveHiddenCommands,
  resolveIdleTimeoutMs,
  resolvePlanTool,
  resolveRpcTimeoutMs,
  resolveStartupTiming,
  resolveSubagentLimit,
  resolveSubagentModelRequired,
  resolveSubagentModels,
  resolveSubagents,
  resolveTerminalReplay,
  resolveWarmSpareMaxAgeMs,
  TERMINAL_REPLAY_BYTES_DEFAULT,
  TERMINAL_REPLAY_LINES_DEFAULT,
} from '../constants.js'

describe('resolveRpcTimeoutMs', () => {
  it('defaults when unset, empty, or blank', () => {
    expect(resolveRpcTimeoutMs({})).toBe(DEFAULT_RPC_TIMEOUT_MS)
    expect(resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: '' })).toBe(DEFAULT_RPC_TIMEOUT_MS)
    expect(resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: '   ' })).toBe(DEFAULT_RPC_TIMEOUT_MS)
  })

  it('accepts a positive integer up to the 32-bit ceiling, trimming space', () => {
    expect(resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: '5000' })).toBe(5_000)
    expect(resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: ' 250 ' })).toBe(250)
    expect(resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: '2147483647' })).toBe(2_147_483_647)
  })

  it('rejects a non-integer, zero or negative, or over-32-bit value', () => {
    expect(() => resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: '3.5' })).toThrow(/whole number/)
    expect(() => resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: 'soon' })).toThrow(/whole number/)
    expect(() => resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: '-5' })).toThrow(/whole number/)
    expect(() => resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: '0' })).toThrow(/greater than zero/)
    expect(() => resolveRpcTimeoutMs({ [ENV_RPC_TIMEOUT_MS]: '9999999999' })).toThrow(/exceeds the maximum/)
  })
})

describe('resolveWarmSpareMaxAgeMs', () => {
  it('is off when unset, empty, or blank', () => {
    expect(resolveWarmSpareMaxAgeMs({})).toBeUndefined()
    expect(resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: '' })).toBeUndefined()
    expect(resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: '   ' })).toBeUndefined()
  })

  it('accepts a positive integer up to the 32-bit ceiling, trimming space', () => {
    expect(resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: '600000' })).toBe(600_000)
    expect(resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: ' 250 ' })).toBe(250)
    expect(resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: '2147483647' })).toBe(2_147_483_647)
  })

  it('rejects a non-integer, zero or negative, or over-32-bit value, naming the setting', () => {
    expect(() => resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: '3.5' })).toThrow(
      `${ENV_WARM_SPARE_MAX_AGE_MS}="3.5" must be a whole number of milliseconds`,
    )
    expect(() => resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: 'soon' })).toThrow(/whole number/)
    expect(() => resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: '-5' })).toThrow(/whole number/)
    expect(() => resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: '0' })).toThrow(/greater than zero/)
    expect(() => resolveWarmSpareMaxAgeMs({ [ENV_WARM_SPARE_MAX_AGE_MS]: '9999999999' })).toThrow(/exceeds the maximum/)
  })
})

describe('resolveIdleTimeoutMs', () => {
  it('is off when unset, empty, or blank', () => {
    expect(resolveIdleTimeoutMs({})).toBeUndefined()
    expect(resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: '' })).toBeUndefined()
    expect(resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: '   ' })).toBeUndefined()
  })

  it('accepts a positive integer up to the 32-bit ceiling, trimming space', () => {
    expect(resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: '900000' })).toBe(900_000)
    expect(resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: ' 250 ' })).toBe(250)
    expect(resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: '2147483647' })).toBe(2_147_483_647)
  })

  it('rejects a non-integer, zero or negative, or over-32-bit value, naming the setting', () => {
    expect(() => resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: '3.5' })).toThrow(
      `${ENV_IDLE_TIMEOUT_MS}="3.5" must be a whole number of milliseconds`,
    )
    expect(() => resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: 'soon' })).toThrow(/whole number/)
    expect(() => resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: '-5' })).toThrow(/whole number/)
    expect(() => resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: '0' })).toThrow(/greater than zero/)
    expect(() => resolveIdleTimeoutMs({ [ENV_IDLE_TIMEOUT_MS]: '9999999999' })).toThrow(/exceeds the maximum/)
  })
})

describe('resolveBashAutoBackgroundSeconds', () => {
  it('defaults when unset or blank, and accepts whole seconds including 0', () => {
    expect(resolveBashAutoBackgroundSeconds({})).toBe(BASH_AUTO_BACKGROUND_SECONDS_DEFAULT)
    expect(resolveBashAutoBackgroundSeconds({ [ENV_BASH_AUTO_BACKGROUND_SECONDS]: '  ' })).toBe(BASH_AUTO_BACKGROUND_SECONDS_DEFAULT)
    expect(resolveBashAutoBackgroundSeconds({ [ENV_BASH_AUTO_BACKGROUND_SECONDS]: ' 30 ' })).toBe(30)
    expect(resolveBashAutoBackgroundSeconds({ [ENV_BASH_AUTO_BACKGROUND_SECONDS]: '0' })).toBe(0)
  })

  it('rejects a fraction, a negative, a word, or a value past the timer ceiling, naming the setting', () => {
    expect(() => resolveBashAutoBackgroundSeconds({ [ENV_BASH_AUTO_BACKGROUND_SECONDS]: '1.5' })).toThrow(
      `${ENV_BASH_AUTO_BACKGROUND_SECONDS}="1.5" must be a whole number of seconds`,
    )
    expect(() => resolveBashAutoBackgroundSeconds({ [ENV_BASH_AUTO_BACKGROUND_SECONDS]: '-1' })).toThrow(/whole number/)
    expect(() => resolveBashAutoBackgroundSeconds({ [ENV_BASH_AUTO_BACKGROUND_SECONDS]: 'never' })).toThrow(/whole number/)
    expect(() => resolveBashAutoBackgroundSeconds({ [ENV_BASH_AUTO_BACKGROUND_SECONDS]: '2147484' })).toThrow(/exceeds the maximum/)
  })
})

describe('resolveTerminalReplay', () => {
  it('replays the default tail when unset, and takes either mode with whole caps', () => {
    expect(resolveTerminalReplay({})).toEqual({ mode: 'tail', lines: TERMINAL_REPLAY_LINES_DEFAULT, bytes: TERMINAL_REPLAY_BYTES_DEFAULT })
    expect(
      resolveTerminalReplay({ [ENV_TERMINAL_REPLAY]: ' tail ', [ENV_TERMINAL_REPLAY_LINES]: '50', [ENV_TERMINAL_REPLAY_BYTES]: ' 4096 ' }),
    ).toEqual({ mode: 'tail', lines: 50, bytes: 4_096 })
    expect(resolveTerminalReplay({ [ENV_TERMINAL_REPLAY]: 'full' })).toEqual({
      mode: 'full',
      lines: TERMINAL_REPLAY_LINES_DEFAULT,
      bytes: TERMINAL_REPLAY_BYTES_DEFAULT,
    })
  })

  it('rejects an unknown mode, and zero or a fraction of lines or bytes in either mode, naming the setting', () => {
    expect(() => resolveTerminalReplay({ [ENV_TERMINAL_REPLAY]: 'head' })).toThrow(`${ENV_TERMINAL_REPLAY} must be one of tail, full`)
    expect(() => resolveTerminalReplay({ [ENV_TERMINAL_REPLAY_LINES]: '0' })).toThrow(ENV_TERMINAL_REPLAY_LINES)
    expect(() => resolveTerminalReplay({ [ENV_TERMINAL_REPLAY]: 'full', [ENV_TERMINAL_REPLAY_LINES]: '1.5' })).toThrow(/whole number/)
    expect(() => resolveTerminalReplay({ [ENV_TERMINAL_REPLAY_BYTES]: '0' })).toThrow(
      `${ENV_TERMINAL_REPLAY_BYTES} must be a whole number of bytes greater than zero`,
    )
    expect(() => resolveTerminalReplay({ [ENV_TERMINAL_REPLAY]: 'full', [ENV_TERMINAL_REPLAY_BYTES]: '50KB' })).toThrow(ENV_TERMINAL_REPLAY_BYTES)
  })
})

describe('resolveStartupTiming', () => {
  it('is on only for the exact value Pi checks', () => {
    expect(resolveStartupTiming({ [ENV_PI_TIMING]: '1' })).toBe(true)
    for (const value of [undefined, '', '0', 'true', ' 1', '1 ']) {
      expect(resolveStartupTiming(value === undefined ? {} : { [ENV_PI_TIMING]: value })).toBe(false)
    }
  })
})

describe('resolveSubagents', () => {
  it('is on when unset, empty or 1, and off at 0', () => {
    expect(resolveSubagents({})).toBe(true)
    expect(resolveSubagents({ [ENV_SUBAGENTS]: '' })).toBe(true)
    expect(resolveSubagents({ [ENV_SUBAGENTS]: '1' })).toBe(true)
    expect(resolveSubagents({ [ENV_SUBAGENTS]: '0' })).toBe(false)
  })

  it('refuses any other value', () => {
    for (const value of ['true', 'off', ' 1']) {
      expect(() => resolveSubagents({ [ENV_SUBAGENTS]: value })).toThrow(`${ENV_SUBAGENTS} must be 0, 1 or unset`)
    }
  })
})

describe('resolveSubagentLimit', () => {
  it('takes the default when unset or empty, and a whole number, 0 for no limit', () => {
    expect(resolveSubagentLimit({})).toBe(DEFAULT_SUBAGENT_LIMIT)
    expect(resolveSubagentLimit({ [ENV_SUBAGENT_LIMIT]: '' })).toBe(DEFAULT_SUBAGENT_LIMIT)
    expect(resolveSubagentLimit({ [ENV_SUBAGENT_LIMIT]: '12' })).toBe(12)
    expect(resolveSubagentLimit({ [ENV_SUBAGENT_LIMIT]: '0' })).toBe(0)
  })

  it('refuses anything but a non-negative whole number, without quoting it', () => {
    for (const value of ['-1', '2.5', 'many', '99999999999999999999']) {
      expect(() => resolveSubagentLimit({ [ENV_SUBAGENT_LIMIT]: value })).toThrow(`${ENV_SUBAGENT_LIMIT} must be a whole number, 0 for no limit`)
    }
  })
})

describe('resolveSubagentModelRequired', () => {
  it('is off when unset, empty or 0, on at 1, and refuses any other value', () => {
    expect(resolveSubagentModelRequired({})).toBe(false)
    expect(resolveSubagentModelRequired({ [ENV_SUBAGENT_MODEL_REQUIRED]: '' })).toBe(false)
    expect(resolveSubagentModelRequired({ [ENV_SUBAGENT_MODEL_REQUIRED]: '0' })).toBe(false)
    expect(resolveSubagentModelRequired({ [ENV_SUBAGENT_MODEL_REQUIRED]: '1' })).toBe(true)
    expect(() => resolveSubagentModelRequired({ [ENV_SUBAGENT_MODEL_REQUIRED]: 'true' })).toThrow(
      `${ENV_SUBAGENT_MODEL_REQUIRED} must be 0, 1 or unset`,
    )
  })
})

describe('resolveSubagentModels', () => {
  it('sets neither model when unset or empty, and takes null or a model with a level or null for each', () => {
    expect(resolveSubagentModels({})).toEqual({ default: null, fallback: null })
    expect(resolveSubagentModels({ [ENV_SUBAGENT_MODELS]: '' })).toEqual({ default: null, fallback: null })
    for (const models of [
      { default: null, fallback: { model: 'roam/glm', thinkingLevel: 'high' } },
      { default: { model: 'openrouter/z-ai/glm', thinkingLevel: null }, fallback: null },
    ]) {
      expect(resolveSubagentModels({ [ENV_SUBAGENT_MODELS]: JSON.stringify(models) })).toEqual(models)
    }
  })

  it('refuses any other shape, naming the setting and never its value', () => {
    const glm = { model: 'roam/glm', thinkingLevel: null }
    const malformed = [
      'roam/glm',
      ...[
        [],
        { default: glm },
        { default: glm, fallback: null, other: null },
        { default: 'roam/glm', fallback: null },
        { default: { model: 'roam/glm' }, fallback: null },
        { default: { model: 'glm', thinkingLevel: null }, fallback: null },
        { default: { model: 'roam/glm', thinkingLevel: 3 }, fallback: null },
      ].map((value) => JSON.stringify(value)),
    ]
    for (const value of malformed) {
      const resolve = (): unknown => resolveSubagentModels({ [ENV_SUBAGENT_MODELS]: value })
      expect(resolve).toThrow(new RegExp(`^${ENV_SUBAGENT_MODELS} must be a JSON object`))
      expect(resolve).not.toThrow(/glm/)
    }
  })
})

describe('resolvePlanTool', () => {
  it('is off when unset, empty or 0, on at 1, and refuses any other value', () => {
    expect(resolvePlanTool({})).toBe(false)
    expect(resolvePlanTool({ [ENV_PLAN_TOOL]: '' })).toBe(false)
    expect(resolvePlanTool({ [ENV_PLAN_TOOL]: '0' })).toBe(false)
    expect(resolvePlanTool({ [ENV_PLAN_TOOL]: '1' })).toBe(true)
    expect(() => resolvePlanTool({ [ENV_PLAN_TOOL]: 'on' })).toThrow(`${ENV_PLAN_TOOL} must be 0, 1 or unset`)
  })
})

describe('resolveDeclaresProviders', () => {
  it('is false when unset, empty or an empty object, true for a provider, and refuses any other shape', () => {
    expect(resolveDeclaresProviders({})).toBe(false)
    expect(resolveDeclaresProviders({ [ENV_PROVIDERS]: '' })).toBe(false)
    expect(resolveDeclaresProviders({ [ENV_PROVIDERS]: '{}' })).toBe(false)
    expect(resolveDeclaresProviders({ [ENV_PROVIDERS]: '{"gateway":{"baseUrl":"https://gateway.example/v1"}}' })).toBe(true)
    for (const malformed of ['gateway', '[]', '{"gateway":"https://gateway.example/v1"}']) {
      expect(() => resolveDeclaresProviders({ [ENV_PROVIDERS]: malformed })).toThrow(`${ENV_PROVIDERS} must be a JSON object`)
    }
  })
})

describe('resolveHiddenCommands', () => {
  it('hides nothing when unset, empty, or only separators and space', () => {
    expect(resolveHiddenCommands({})).toEqual(new Set())
    expect(resolveHiddenCommands({ [ENV_HIDE_COMMANDS]: '' })).toEqual(new Set())
    expect(resolveHiddenCommands({ [ENV_HIDE_COMMANDS]: ' , ,, ' })).toEqual(new Set())
  })

  it('trims each name and drops empty entries', () => {
    expect(resolveHiddenCommands({ [ENV_HIDE_COMMANDS]: ' mcp , llama,,' })).toEqual(new Set(['mcp', 'llama']))
  })

  it('keeps names verbatim, including a disambiguated form and case', () => {
    expect(resolveHiddenCommands({ [ENV_HIDE_COMMANDS]: 'review:1,Compact' })).toEqual(new Set(['review:1', 'Compact']))
  })
})
