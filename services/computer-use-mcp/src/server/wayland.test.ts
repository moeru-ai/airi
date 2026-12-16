import type { ExecutorKind, ScreenshotArtifact } from '../types'
import type { ComputerUseServerRuntime } from './runtime'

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
import { samplePngScreenshot } from '../test-fixtures'

const cleanups: Array<() => Promise<void>> = []
const screenshot = samplePngScreenshot()

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const close of cleanups.splice(0).reverse())
    await close()
})

async function connect(executor: ExecutorKind = 'auv-wayland', audit?: string) {
  const root = await mkdtemp(join(tmpdir(), 'airi-wayland-'))
  cleanups.push(() => rm(root, { force: true, recursive: true }))
  vi.stubEnv('COMPUTER_USE_EXECUTOR', executor)
  vi.stubEnv('COMPUTER_USE_SESSION_ROOT', root)
  vi.stubEnv('COMPUTER_USE_APPROVAL_MODE', 'actions')
  vi.stubEnv('COMPUTER_USE_BROWSER_DOM_BRIDGE_ENABLED', 'false')
  const config = resolveComputerUseConfig()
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

function connectChrome(runtime: ComputerUseServerRuntime) {
  const cdpUrl = 'http://localhost:9333'
  const bridge = new CdpBridge({ cdpUrl, requestTimeoutMs: 1000 })
  const status = { connected: true, cdpUrl, pageTitle: 'Fixture page', pageUrl: 'https://example.com/' }
  vi.spyOn(bridge, 'getStatus').mockReturnValue(status)
  vi.spyOn(runtime.cdpBridgeManager, 'getStatus').mockReturnValue(status)
  vi.spyOn(runtime.cdpBridgeManager, 'ensureBridge').mockResolvedValue(bridge)
  return vi.spyOn(bridge, 'collectInteractiveElements').mockResolvedValue([])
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

  // https://github.com/moeru-ai/airi/pull/3658#discussion_r4766126364
  // The dry-run executor can capture the real desktop on macOS. Supply each result explicitly.
  it.each([
    { capture: 'rejected', message: 'Screen sharing was denied.' },
    { capture: 'empty', message: 'AUV Wayland returned no display screenshot.' },
    { capture: 'placeholder', message: 'AUV Wayland returned no display screenshot.' },
  ])('reports an observation error for a $capture capture', async ({ capture, message }) => {
    const { client, runtime } = await connect()
    const takeScreenshot = vi.spyOn(runtime.executor, 'takeScreenshot')
    if (capture === 'rejected')
      takeScreenshot.mockRejectedValue(new Error(message))
    else if (capture === 'empty')
      takeScreenshot.mockResolvedValue({ ...screenshot, dataBase64: '' })
    else
      takeScreenshot.mockResolvedValue({ ...screenshot, placeholder: true })

    const result = await client.callTool({ name: 'computer_observe', arguments: { includeChrome: false } })

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: `computer_observe failed: ${message}` }])
    expect(runtime.stateManager.getState().lastGroundingSnapshot).toBeUndefined()
    expect(runtime.session.getLastScreenshot()).toBeUndefined()
  })

  // https://github.com/moeru-ai/airi/pull/3629
  // CDP evidence is kept when the display capture itself fails.
  it.each(['denied', 'empty'])('returns browser evidence after a %s Wayland capture', async (capture) => {
    const { client, runtime } = await connect()
    const takeScreenshot = vi.spyOn(runtime.executor, 'takeScreenshot')
    if (capture === 'denied')
      takeScreenshot.mockRejectedValue(new Error('Screen sharing was denied.'))
    else
      takeScreenshot.mockResolvedValue({ ...screenshot, dataBase64: '' })
    connectChrome(runtime)

    const result = await client.callTool({ name: 'computer_observe', arguments: {} })

    expect(result.isError).not.toBe(true)
    expect(result.content).toEqual([expect.objectContaining({
      type: 'text',
      text: expect.stringContaining('Chrome page: Fixture page (https://example.com/)'),
    })])
    expect(runtime.stateManager.getState().lastGroundingSnapshot).toBeDefined()
    expect(runtime.session.getLastScreenshot()).toBeUndefined()
  })

  // https://github.com/moeru-ai/airi/pull/3658
  // ROOT CAUSE:
  // A fixed capture timeout ignored an explicit service timeout. The service now stops waiting even if Runner startup is still pending.
  it.each([
    { name: 'computer_observe', arguments: { includeChrome: false } },
    { name: 'computer_verify', arguments: { check: 'screenshot_ready' } },
  ])('honors the configured screenshot deadline for $name while the executor is pending', async (request) => {
    vi.stubEnv('COMPUTER_USE_TIMEOUT_MS', '20')
    const { client, runtime } = await connect()
    const pending = Promise.withResolvers<ScreenshotArtifact>()
    const capture = vi.spyOn(runtime.executor, 'takeScreenshot').mockReturnValue(pending.promise)
    try {
      const result = await client.callTool(request, undefined, { timeout: 2000 })
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringMatching(/timeout/i) })])
      expect(capture.mock.calls[0][1]?.signal?.aborted).toBe(true)
    }
    finally {
      pending.resolve(screenshot)
    }
    await pending.promise
    expect(runtime.session.getLastScreenshot()).toBeUndefined()
    expect(runtime.stateManager.getState().lastGroundingSnapshot).toBeUndefined()
  })

  // https://github.com/moeru-ai/airi/pull/3658#discussion_r4766126354
  // ROOT CAUSE:
  // Checking the screenshot deadline after CDP discarded independent evidence. Only request cancellation discards the completed observation.
  it.each(['capture', 'CDP'] as const)('keeps available evidence when the screenshot deadline expires during %s', async (stage) => {
    vi.stubEnv('COMPUTER_USE_TIMEOUT_MS', undefined)
    const { client, runtime } = await connect()
    const deadline = new AbortController()
    using timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    const capture = vi.spyOn(runtime.executor, 'takeScreenshot').mockResolvedValue(screenshot)
    const chrome = connectChrome(runtime)
    if (stage === 'capture') {
      capture.mockImplementation(async () => {
        deadline.abort()
        return screenshot
      })
    }
    else {
      chrome.mockImplementation(async () => {
        deadline.abort()
        return []
      })
    }

    const result = await client.callTool({ name: 'computer_observe', arguments: {} })
    expect(timeout).toHaveBeenCalledWith(120_000)
    expect(result.isError).not.toBe(true)
    const page = expect.objectContaining({ type: 'text', text: expect.stringContaining('Chrome page: Fixture page') })
    const image = { type: 'image', mimeType: screenshot.mimeType, data: screenshot.dataBase64 }
    expect(result.content).toEqual(stage === 'CDP' ? [page, image] : [page])
    expect(runtime.session.getLastScreenshot()?.path).toBe(stage === 'CDP' ? screenshot.path : undefined)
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
