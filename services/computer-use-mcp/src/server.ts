import type { ComputerUseServerOptions } from './server/runtime'

import process, { env } from 'node:process'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { resolveComputerUseConfig } from './config'
import { createExecuteAction } from './server/action-executor'
import { registerComputerUseApproval } from './server/computer-use-approval'
import { registerAccessibilityTools } from './server/register-accessibility'
import { registerCdpTools } from './server/register-cdp'
import { registerChromeSessionTools } from './server/register-chrome-session'
import { registerDesktopGroundingTools } from './server/register-desktop-grounding'
import { registerDisplayTools } from './server/register-display'
import { destroyAllPtySessions, registerPtyTools } from './server/register-pty'
import { registerTaskMemoryTools } from './server/register-task-memory'
import { registerComputerUseTools, registerTerminalTools } from './server/register-tools'
import { registerVscodeTools } from './server/register-vscode'
import { registerWaylandObservation } from './server/register-wayland-observation'
import { createRuntime } from './server/runtime'
import { registerTerminalApproval } from './server/terminal-approval'

const packageVersion = '0.1.0'
const enableTestTools = ['1', 'true', 'yes', 'on'].includes((env.COMPUTER_USE_ENABLE_TEST_TOOLS || '').trim().toLowerCase())

export { type ComputerUseServerOptions } from './server/runtime'

export async function createComputerUseMcpServer(config = resolveComputerUseConfig(), options: ComputerUseServerOptions = {}) {
  const runtime = await createRuntime(config, options)
  const executeAction = createExecuteAction(runtime)
  const server = new McpServer({
    name: 'AIRI Computer Use',
    version: packageVersion,
  })

  if (config.executor === 'auv-wayland') {
    registerWaylandObservation(server, runtime)
    registerComputerUseApproval(server, runtime, executeAction)
    registerTerminalTools({ server, runtime, executeAction })
    registerTerminalApproval(server, runtime, executeAction)
    registerPtyTools({ server, runtime })
    const cdpCleanup = registerCdpTools({ server, runtime })
    registerChromeSessionTools({ server, runtime })
    return { server, runtime, cdpCleanup }
  }

  registerComputerUseTools({
    server,
    runtime,
    executeAction,
    enableTestTools,
  })
  registerComputerUseApproval(server, runtime, executeAction)
  registerTerminalApproval(server, runtime, executeAction)

  registerTaskMemoryTools(server, runtime)

  registerAccessibilityTools({ server, runtime })
  registerDisplayTools({ server, runtime })
  registerPtyTools({ server, runtime })
  registerVscodeTools({
    server,
    runtime,
    executeTerminalCommand: async (input, toolName) => {
      return await executeAction({ kind: 'terminal_exec', input }, toolName)
    },
  })
  const cdpCleanup = registerCdpTools({ server, runtime })
  registerDesktopGroundingTools({ server, runtime, executeAction })
  registerChromeSessionTools({ server, runtime })

  return {
    server,
    runtime,
    cdpCleanup,
  }
}

export async function startComputerUseMcpServer(config = resolveComputerUseConfig(), options: ComputerUseServerOptions = {}) {
  const { server, runtime, cdpCleanup } = await createComputerUseMcpServer(config, options)
  const transport = new StdioServerTransport()
  await server.connect(transport)

  let shuttingDown: Promise<void> | undefined
  const shutdown = () => {
    // Defer work until the latch exists: server.close can synchronously invoke onclose.
    shuttingDown ??= Promise.resolve().then(async () => {
      process.stdin.off('end', onInputEnd)
      process.stdin.off('close', onInputEnd)
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      const cleanup = [
        () => runtime.terminalRunner.close?.(),
        () => server.close(),
        () => destroyAllPtySessions(),
        () => cdpCleanup?.close(),
        () => runtime.cdpBridgeManager.close(),
        () => runtime.browserDomBridge.close(),
        () => runtime.executor.close?.(),
      ]
      const results = await Promise.allSettled(cleanup.map(close => Promise.resolve().then(close)))
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length)
        throw new AggregateError(failures.map(result => result.reason), 'MCP resources did not all close successfully.')
    })
    return shuttingDown
  }
  function onInputEnd() {
    void shutdown().catch(error => console.error('MCP shutdown failed:', error))
  }
  function onSignal() {
    onInputEnd()
  }
  server.server.onclose = onInputEnd
  process.stdin.once('end', onInputEnd)
  process.stdin.once('close', onInputEnd)
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  return { server, transport, runtime, shutdown }
}
