import type { ArtistryTestComfyUIResult } from '@proj-airi/stage-shared'

import { createContext, defineInvoke } from '@moeru/eventa'
import { artistryTestComfyUIConnection } from '@proj-airi/stage-shared'
import { injeca } from 'injeca'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { artistryProviders, setupArtistryBridge } from './artistry-bridge'
import { ComfyUIProvider } from './providers/comfyui'

describe('artistryBridge and comfyui provider', () => {
  describe('comfyui provider initialization', () => {
    it('normalizes server url by trimming whitespace and trailing slashes', async () => {
      const fetchSpy = vi.fn().mockRejectedValue(new Error('connection refused'))
      vi.stubGlobal('fetch', fetchSpy)

      const provider = new ComfyUIProvider()
      await provider.initialize({
        comfyuiServerUrl: '  http://127.0.0.1:8188///  ',
        comfyuiSavedWorkflows: [{ id: 'w1', workflow: {}, exposedFields: {} }],
        comfyuiActiveWorkflow: 'w1',
      })

      const job = await provider.generate({ prompt: 'test', model: 'w1', extra: {} })

      await vi.waitFor(async () => {
        const status = await provider.getStatus(job.jobId)
        expect(status.status).toBe('failed')
      })

      const calledUrl = fetchSpy.mock.calls[0][0] as string
      expect(calledUrl).toBe('http://127.0.0.1:8188/prompt')

      vi.unstubAllGlobals()
    })
  })

  it('reports invalid workflow fields and allows the same prompt after a correction', async () => {
    const providerId = 'comfyui-retry'
    artistryProviders.set(providerId, new ComfyUIProvider())
    onTestFinished(() => {
      artistryProviders.delete(providerId)
    })
    const updateWidget = vi.fn()
    const manager = {
      updateWidget,
      pushWidget: vi.fn(),
      getWidgetSnapshot: () => ({ componentName: 'artistry' }),
    }
    const config = { get: () => ({}) }
    const resolve = vi.spyOn(injeca, 'resolve').mockResolvedValue({ config })
    onTestFinished(() => {
      resolve.mockRestore()
    })
    const fetchMock = vi.fn().mockRejectedValue(new Error('connection refused'))
    vi.stubGlobal('fetch', fetchMock)
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })

    await setupArtistryBridge({ widgetsManager: manager as never, artistryConfig: config as never })
    const trigger = (fields: unknown[]) => manager.updateWidget({
      id: 'workflow-retry',
      componentProps: {
        status: 'generating',
        prompt: 'A mountain',
        _artistryConfig: {
          provider: providerId,
          model: 'landscape',
          globals: {
            comfyuiServerUrl: 'https://example.com',
            comfyuiSavedWorkflows: [{ id: 'landscape', name: 'Landscape', workflow: {}, exposedFields: { image: fields } }],
          },
        },
      },
    })

    await trigger([42])
    expect(updateWidget).toHaveBeenCalledWith({
      id: 'workflow-retry',
      componentProps: { status: 'error', actionLabel: expect.any(String) },
    })
    expect(fetchMock).not.toHaveBeenCalled()

    await trigger(['width'])
    expect(fetchMock).toHaveBeenCalledWith('https://example.com/prompt', expect.objectContaining({ method: 'POST' }))
    await vi.waitFor(() => expect(updateWidget).toHaveBeenCalledWith(expect.objectContaining({
      componentProps: expect.objectContaining({ status: 'failed' }),
    })))
  })

  describe('artistryTestComfyUIConnection invoke', () => {
    const fetchMock = vi.fn()

    beforeEach(() => {
      vi.stubGlobal('fetch', fetchMock)
    })

    afterEach(() => {
      vi.unstubAllGlobals()
      vi.clearAllMocks()
    })

    function createMockManager() {
      return {
        updateWidget: vi.fn(),
        pushWidget: vi.fn(),
        getWidgetSnapshot: vi.fn(),
      }
    }

    function createMockConfig() {
      return {
        get: vi.fn(),
        update: vi.fn(),
      }
    }

    it.each([
      { payload: { url: '' } },
      { payload: { url: '   ' } },
      { payload: { url: 123 } },
      { payload: {} },
      { payload: undefined },
      { payload: null },
      { payload: { url: null } },
      { payload: { url: undefined } },
    ])('returns ok: false without info when payload is invalid (%j)', async ({ payload }) => {
      const context = createContext()
      await setupArtistryBridge({
        widgetsManager: createMockManager() as never,
        context: context as never,
        artistryConfig: createMockConfig() as never,
      })

      const invokeTest = defineInvoke(context, artistryTestComfyUIConnection) as (input: unknown) => Promise<ArtistryTestComfyUIResult>
      const result = await invokeTest(payload)

      expect(result).toEqual({ ok: false })
      expect(result.info).toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('trims url and returns connected info when fetch succeeds', async () => {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          devices: [{ name: 'NVIDIA RTX 4090', vram_total: 24 * 1024 * 1024 * 1024 }],
        }),
      })

      const context = createContext()
      await setupArtistryBridge({
        widgetsManager: createMockManager() as never,
        context: context as never,
        artistryConfig: createMockConfig() as never,
      })

      const invokeTest = defineInvoke(context, artistryTestComfyUIConnection)
      const result = await invokeTest({ url: '  http://localhost:8188/  ' })

      expect(fetchMock).toHaveBeenCalledWith('http://localhost:8188/system_stats', expect.any(Object))
      expect(result.ok).toBe(true)
      expect(result.info).toContain('Connected — NVIDIA RTX 4090')
    })

    it('returns failure info when fetch responds with error', async () => {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 502,
      })

      const context = createContext()
      await setupArtistryBridge({
        widgetsManager: createMockManager() as never,
        context: context as never,
        artistryConfig: createMockConfig() as never,
      })

      const invokeTest = defineInvoke(context, artistryTestComfyUIConnection)
      const result = await invokeTest({ url: 'http://localhost:8188' })

      expect(result.ok).toBe(false)
      expect(result.info).toBe('Failed: HTTP 502')
    })
  })
})
