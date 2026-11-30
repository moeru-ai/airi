import type { ExecutorKind } from '../types'

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { resolveComputerUseConfig } from '../config'
import { createDryRunExecutor } from '../executors/dry-run'
import { createComputerUseMcpServer } from '../server'
import { createTestConfig } from '../test-fixtures'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const close of cleanups.splice(0).reverse())
    await close()
})

async function connect(executor: ExecutorKind = 'auv-wayland') {
  const root = await mkdtemp(join(tmpdir(), 'airi-wayland-'))
  cleanups.push(() => rm(root, { force: true, recursive: true }))
  const config = createTestConfig({
    executor,
    sessionRoot: root,
    auditLogPath: join(root, 'audit.jsonl'),
    screenshotsDir: join(root, 'screenshots'),
    approvalMode: 'actions',
    browserDomBridge: { enabled: false, host: '127.0.0.1', port: 0, requestTimeoutMs: 1000 },
  })
  const { server, runtime, cdpCleanup } = await createComputerUseMcpServer(config, {
    executorFactory: () => createDryRunExecutor(config),
  })
  const client = new Client({ name: 'wayland-fixture', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  cleanups.push(async () => {
    await client.close()
    await server.close()
    await cdpCleanup?.close()
    await runtime.cdpBridgeManager.close()
    await runtime.browserDomBridge.close()
    await runtime.terminalRunner.close?.()
  })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return { client }
}

describe('auv-wayland MCP', () => {
  it('selects the Wayland executor explicitly', () => {
    vi.stubEnv('COMPUTER_USE_EXECUTOR', 'auv-wayland')
    expect(resolveComputerUseConfig().executor).toBe('auv-wayland')
  })

  it('lists the tool names expected by stage-tamagotchi', async () => {
    const { client } = await connect()
    const { tools } = await client.listTools()
    // Just the ones used by stage-tamagotchi. Checking for every tool is overkill
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'computer_observe',
      'computer_verify',
      'terminal_exec',
      'terminal_get_state',
      'terminal_reset_state',
    ]))
  })

  it('keeps the existing AUV desktop catalog', async () => {
    const { client } = await connect('auv')
    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['computer_act', 'computer_observe', 'computer_verify', 'desktop_click', 'terminal_exec']))
  })

  it('lists Chrome session management on Wayland', async () => {
    const { client } = await connect()
    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name)).toContain('desktop_ensure_chrome')
  })
})
