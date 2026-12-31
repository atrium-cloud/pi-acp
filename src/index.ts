#!/usr/bin/env node

import { Readable, Writable } from 'node:stream'

import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable'
import * as acp from '@agentclientprotocol/sdk/unstable'

import {
  AGENT_NAME,
  AGENT_VERSION,
  type ProtocolSetting,
  resolveBashAutoBackgroundSeconds,
  resolveDeclaresProviders,
  resolveHiddenCommands,
  resolveHiddenProviders,
  resolveIdleTimeoutMs,
  resolveManualSessionTitles,
  resolvePlanTool,
  resolveProtocol,
  resolveProviderModels,
  resolveRpcTimeoutMs,
  resolveStartupTiming,
  resolveSubagentLimit,
  resolveSubagentModelRequired,
  resolveSubagentModels,
  resolveSubagents,
  resolveTerminalReplay,
  resolveWarmSpareMaxAgeMs,
} from './constants.js'
import { materializeBackgroundBashExtension, materializeDecideExtension } from './extensions/bundledExtensions.js'
import { materializeMcpExtension } from './mcp/extension.js'
import { materializeGate } from './permissions/gate.js'
import { materializePlanExtension } from './plan/extension.js'
import { piLaunchLogLine, resolvePiLaunch } from './pi/launch.js'
import { PiAcpServer } from './server/PiAcpServer.js'
import { PiAcpV2Agent } from './server/PiAcpV2Agent.js'
import { materializeCatalogRefreshExtension } from './session/catalogRefresh.js'
import { materializePromptKeyExtension } from './session/promptKeyExtension.js'
import { materializeProvidersExtension } from './session/providersExtension.js'
import { resolveAgentDir, resolveSessionDirs } from './session/sessionDirectory.js'
import { materializeSubagentExtension } from './subagents/extension.js'

// The SDK resolves `connection.closed` for both a clean stdin EOF and a
// transport failure, distinguishing them only by the abort reason: a clean
// close synthesizes exactly this message, an error close carries the real
// error (SDK jsonrpc `close()`).
const CLEAN_CLOSE_MESSAGE = 'ACP connection closed'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Serves the client on stdio and resolves with the connection's close reason;
 * undefined for a client that left before `initialize` picked a version. */
async function serve(server: PiAcpServer, protocol: ProtocolSetting): Promise<unknown> {
  // The SDK speaks Web streams; first arg is the writable (stdout).
  const output = Writable.toWeb(process.stdout)
  const input = Readable.toWeb(process.stdin)
  switch (protocol) {
    case 'v1': {
      const connection = server.register(acp.agent({ name: AGENT_NAME })).connect(acp.ndJsonStream(output, input))
      await connection.closed
      return connection.signal.reason
    }
    case 'v2':
    case 'auto': {
      // The router exposes no signal of its own; only the selected app connects.
      let selected: { readonly closed: Promise<void>; readonly signal: AbortSignal } | undefined
      const capture = (connection: { readonly closed: Promise<void>; readonly signal: AbortSignal }): void => {
        selected = connection
      }
      const router = acpV2.agentProtocolRouter()
      if (protocol === 'auto') router.withV1(server.register(acp.agent({ name: AGENT_NAME })).onConnect(capture))
      router.withV2(new PiAcpV2Agent(server).register(acpV2.agent({ name: AGENT_NAME })).onConnect(capture))
      await router.connect(acpV2.ndJsonStream(output, input)).closed
      // The router can finish on stdin's end before the selected connection has.
      await selected?.closed
      return selected?.signal.reason
    }
  }
}

async function main(): Promise<void> {
  if (process.argv.includes('--version')) {
    console.log(`${AGENT_NAME} ${AGENT_VERSION}`)
    return
  }

  const protocol = resolveProtocol(process.env)
  const launch = resolvePiLaunch(process.env)
  const logStartupTiming = resolveStartupTiming(process.env)
  if (logStartupTiming) console.error(piLaunchLogLine(launch))

  // The background bash extension reads this from the inherited environment;
  // resolved here so a bad value fails startup.
  resolveBashAutoBackgroundSeconds(process.env)

  const server = new PiAcpServer({
    launch,
    rpcTimeoutMs: resolveRpcTimeoutMs(process.env),
    // Ahead of the gate, so a bad value fails before anything is written.
    warmSpareMaxAgeMs: resolveWarmSpareMaxAgeMs(process.env),
    idleTimeoutMs: resolveIdleTimeoutMs(process.env),
    providerModels: resolveProviderModels(process.env),
    manualSessionTitles: resolveManualSessionTitles(process.env),
    subagents: resolveSubagents(process.env),
    subagentLimit: resolveSubagentLimit(process.env),
    subagentModelRequired: resolveSubagentModelRequired(process.env),
    subagentModels: resolveSubagentModels(process.env),
    planTool: resolvePlanTool(process.env),
    declaresProviders: resolveDeclaresProviders(process.env),
    terminalReplay: resolveTerminalReplay(process.env),
    // The subprocess inherits this environment, so both sides resolve the same
    // store; a later env change does not move it under a running adapter.
    sessionDirs: resolveSessionDirs(process.env),
    // Written once at startup; every session loads it with `-e`.
    gateExtensionPath: materializeGate(),
    // Only a v2 client sends prompt keys, so a v1-only adapter loads nothing for them.
    promptKeyExtensionPath: protocol === 'v1' ? undefined : materializePromptKeyExtension(),
    // Loaded by every session, subagents included.
    backgroundBashExtensionPath: materializeBackgroundBashExtension(),
    decideExtensionPath: materializeDecideExtension(),
    // Written alongside the gate; loaded only by a session that asked for MCP.
    mcpExtensionPath: materializeMcpExtension(),
    // Loaded only by the catalog refresher's own Pi, never by a session.
    catalogRefreshExtensionPath: materializeCatalogRefreshExtension(),
    // Written even while subagents are off, since a launch env request can turn them on.
    subagentRuntime: { extensionPath: materializeSubagentExtension(), agentDir: resolveAgentDir(process.env) },
    // Written even while the plan tool is off, for the same reason.
    planExtensionPath: materializePlanExtension(),
    providersExtensionPath: materializeProvidersExtension(),
    hiddenCommands: resolveHiddenCommands(process.env),
    hiddenProviders: resolveHiddenProviders(process.env),
    logStartupTiming,
  })

  const reason = await serve(server, protocol)

  // The transport close reason is the diagnostic that matters, so teardown is
  // caught and logged rather than allowed to throw over it.
  try {
    await server.stopAllSessions()
  } catch (teardownError) {
    console.error(`[${AGENT_NAME}] session teardown failed: ${errorMessage(teardownError)}`)
  }
  if (reason instanceof Error && reason.message !== CLEAN_CLOSE_MESSAGE) throw reason
}

main().catch((error: unknown) => {
  console.error(`[${AGENT_NAME}] fatal: ${errorMessage(error)}`)
  process.exit(1)
})
