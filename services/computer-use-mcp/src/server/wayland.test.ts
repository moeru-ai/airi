import type { ExecutorKind } from '../types'

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CdpBridge } from '../browser-dom/cdp-bridge'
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

async function connect(executor: ExecutorKind = 'auv-wayland', audit?: string) {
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
  if (audit)
    await writeFile(config.auditLogPath, audit)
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
  return { client, runtime }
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

  // https://github.com/moeru-ai/airi/pull/3629
  // The shared grounding capture can replace a capture failure with a placeholder.
  it.each([
    { capture: 'rejected', message: 'Screen sharing was denied.' },
    { capture: 'empty', message: 'AUV Wayland returned no display screenshot.' },
  ])('reports a $capture display capture as an observation error', async ({ capture, message }) => {
    const { client, runtime } = await connect()
    if (capture === 'rejected')
      vi.spyOn(runtime.executor, 'takeScreenshot').mockRejectedValue(new Error(message))

    const result = await client.callTool({ name: 'computer_observe', arguments: { includeChrome: false } })

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: `computer_observe failed: ${message}` }])
    expect(runtime.stateManager.getState().lastGroundingSnapshot).toBeUndefined()
    expect(runtime.session.getLastScreenshot()).toBeUndefined()
  })

  // https://github.com/moeru-ai/airi/pull/3629
  // CDP evidence is kept when the display capture itself fails.
  it('returns browser evidence when a Wayland capture fails but CDP data is available', async () => {
    const { client, runtime } = await connect()
    vi.spyOn(runtime.executor, 'takeScreenshot').mockRejectedValue(new Error('Screen sharing was denied.'))

    const cdpUrl = 'http://localhost:9333'
    const bridge = new CdpBridge({ cdpUrl, requestTimeoutMs: 1000 })
    const cdpStatus = { connected: true, cdpUrl, pageTitle: 'Fixture page', pageUrl: 'https://example.com/' }
    vi.spyOn(bridge, 'getStatus').mockReturnValue(cdpStatus)
    vi.spyOn(bridge, 'collectInteractiveElements').mockResolvedValue([{ tag: 'button', text: 'Submit', rect: { x: 1, y: 1, w: 10, h: 10 } }])
    vi.spyOn(runtime.cdpBridgeManager, 'getStatus').mockReturnValue(cdpStatus)
    vi.spyOn(runtime.cdpBridgeManager, 'ensureBridge').mockResolvedValue(bridge)

    const result = await client.callTool({ name: 'computer_observe', arguments: {} })

    expect(result.isError).not.toBe(true)
    expect(result.content).toEqual([expect.objectContaining({
      type: 'text',
      text: expect.stringContaining('Chrome page: Fixture page (https://example.com/)'),
    })])
    expect(runtime.stateManager.getState().lastGroundingSnapshot).toBeDefined()
    expect(runtime.session.getLastScreenshot()).toBeUndefined()
  })

  it('reports a recovered Terminal dispatch from the Wayland MCP server', async () => {
    const record = {
      event: 'dispatching',
      toolName: 'terminal_exec',
      at: '2026-01-01T00:00:00.000Z',
      result: { dispatchId: 'interrupted-shell' },
    }
    const { client } = await connect('auv-wayland', `${JSON.stringify(record)}\n`)

    const result = await client.callTool({ name: 'terminal_get_state' })

    expect(result.structuredContent).toMatchObject({
      unconfirmedDispatches: [{ dispatchId: 'interrupted-shell', toolName: 'terminal_exec', at: record.at }],
    })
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
