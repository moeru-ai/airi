import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { electronModelAssetsList } from '../../../shared/eventa/model-assets'
import { setupSherpawModelAssetsProtocol } from './bundled-sherpaw-assets'
import { setupSherpawModelAssets } from './sherpaw-model-assets'

const { fetchFile, handleProtocol, handleInvoke } = vi.hoisted(() => ({
  handleInvoke: vi.fn(),
  fetchFile: vi.fn(),
  handleProtocol: vi.fn(),
}))

vi.mock('@moeru/eventa', async importOriginal => ({
  ...await importOriginal<typeof import('@moeru/eventa')>(),
  defineInvokeHandler: handleInvoke,
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/app/test' },
  net: { fetch: fetchFile },
  protocol: { handle: handleProtocol },
}))

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => vi.unstubAllEnvs())

it('keeps the Steam model catalog local even if a renderer requests the download list directly', async () => {
  vi.stubEnv('VITE_DISTRIBUTION', 'steam')
  setupSherpawModelAssets({} as Parameters<typeof setupSherpawModelAssets>[0])
  const list = handleInvoke.mock.calls.find(([, event]) => event === electronModelAssetsList)?.[2]
  expect(await list()).toEqual([])
})

it('resolves the bundled Steam voice detector without allowing arbitrary model paths', async () => {
  vi.stubEnv('VITE_DISTRIBUTION', 'steam')
  fetchFile.mockResolvedValue(new Response('vad'))
  setupSherpawModelAssetsProtocol(() => '/app/out/renderer')
  const handler = handleProtocol.mock.calls[0][1] as (request: Request) => Promise<Response>
  const path = 'airi-sherpaw://assets/onnx-community/silero-vad/onnx/model.onnx'
  expect((await handler(new Request(path))).status).toBe(200)
  expect(fetchFile).toHaveBeenCalledWith(pathToFileURL(join('/app/out/renderer', 'assets', 'silero-vad.onnx')).href, { signal: expect.any(AbortSignal) })
  expect((await handler(new Request(path.replace('silero-vad', 'other')))).status).toBe(404)
  vi.stubEnv('VITE_DISTRIBUTION', 'direct')
  expect((await handler(new Request(path))).status).toBe(404)
})

it('serves only model files with a fetchable response', async () => {
  fetchFile.mockResolvedValue(new Response('model data'))
  setupSherpawModelAssetsProtocol(() => '/app/out/renderer')

  const handler = handleProtocol.mock.calls[0][1] as (request: Request) => Promise<Response>
  const response = await handler(new Request('airi-sherpaw://assets/preload-abc123.data'))

  expect(fetchFile).toHaveBeenCalledWith(
    pathToFileURL(join('/app/out/renderer', 'assets', 'preload-abc123.data')).href,
    { signal: expect.any(AbortSignal) },
  )
  expect(response.status).toBe(200)
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
  expect(await response.text()).toBe('model data')
})

it('rejects paths outside the model asset names', async () => {
  setupSherpawModelAssetsProtocol(() => '/app/out/renderer')

  const handler = handleProtocol.mock.calls[0][1] as (request: Request) => Promise<Response>
  const response = await handler(new Request('airi-sherpaw://assets/../main/index.js'))

  expect(response.status).toBe(404)
  expect(fetchFile).not.toHaveBeenCalled()
})
