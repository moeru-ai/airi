import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { stageInputs } from '../scripts/e5-inputs'

let root: string
let target: string
const request = vi.fn<typeof fetch>()

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'acquisition-'))
  target = join(root, 'inputs')
  vi.stubGlobal('fetch', request.mockReset())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  rmSync(root, { recursive: true, force: true })
})

it('never overwrites an existing directory or contacts the network for verification', async () => {
  const model = join(root, 'model.safetensors')
  writeFileSync(model, 'tampered')
  await expect(stageInputs('--download', root)).rejects.toThrow()
  await expect(stageInputs('--verify', root)).rejects.toThrow('invalid-input')
  expect(readFileSync(model, 'utf8')).toBe('tampered')
  expect(request).not.toHaveBeenCalled()
})

it.each(['http://huggingface.co/file', 'https://hf.co.example.com/', 'https://user@hf.co/', 'https://hf.co:8443/', 'file:///input'])('refuses redirect to %s', async (location) => {
  request.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }))
  await expect(stageInputs('--download', target)).rejects.toThrow('unapproved-redirect')
  expect(request).toHaveBeenCalledTimes(1)
  expect(existsSync(target)).toBe(false)
})

it('bounds retries for an interrupted connection', async () => {
  request.mockRejectedValue(new TypeError('fetch failed'))
  await expect(stageInputs('--download', target)).rejects.toThrow('fetch failed')
  expect(request).toHaveBeenCalledTimes(3)
  expect(existsSync(target)).toBe(false)
})

it('retries a stalled download with a new signal and removes incomplete files', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  request.mockImplementation(async (_, init) => {
    const signal = init!.signal!
    expect(signal.aborted).toBe(false)
    vi.advanceTimersByTime(120_001)
    signal.throwIfAborted()
    return new Response(null, { status: 503 })
  })
  await expect(stageInputs('--download', target)).rejects.toThrow('download-stalled')
  expect(request).toHaveBeenCalledTimes(3)
  expect(existsSync(target)).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('allows a transfer longer than ten minutes while bytes keep arriving', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let chunks = 0
  request.mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
    pull(controller) {
      vi.advanceTimersByTime(100_000)
      init!.signal!.throwIfAborted()
      if (chunks === 8)
        controller.close()
      else
        controller.enqueue(Uint8Array.of(++chunks))
    },
  }, { highWaterMark: 0 })))
  await expect(stageInputs('--download', target)).rejects.toThrow('invalid-input')
  expect(chunks).toBe(8)
  expect(request).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('caps redirect loops and omits credentials', async () => {
  request.mockImplementation(async () => new Response(null, { status: 307, headers: { location: '/next' } }))
  await expect(stageInputs('--download', target)).rejects.toThrow('redirect-limit')
  expect(request).toHaveBeenCalledTimes(6)
  expect(request.mock.calls[0][1]).toMatchObject({ redirect: 'manual', credentials: 'omit' })
})

it('rejects excess bytes before writing', async () => {
  request.mockResolvedValueOnce(new Response('short', { headers: { 'content-length': '470641601' } }))
  await expect(stageInputs('--download', target)).rejects.toThrow('invalid-size')
  expect(existsSync(target)).toBe(false)
})

it('discards a truncated transfer', async () => {
  request.mockResolvedValueOnce(new Response('short'))
  await expect(stageInputs('--download', target)).rejects.toThrow('invalid-input')
  expect(existsSync(target)).toBe(false)
})

it('discards an interrupted transfer', async () => {
  request.mockResolvedValueOnce(new Response(new ReadableStream({
    pull(controller) {
      controller.error(new Error('interrupted'))
    },
  })))
  await expect(stageInputs('--download', target)).rejects.toThrow('interrupted')
  expect(existsSync(target)).toBe(false)
})

it('rejects a same-size replacement without downloading anything', async () => {
  const path = join(root, 'model.safetensors')
  writeFileSync(path, 'invalid')
  truncateSync(path, 470641600)
  await expect(stageInputs('--verify', root)).rejects.toThrow('digest-mismatch')
  expect(request).not.toHaveBeenCalled()
})

it('limits chunked transfers without a length header', async () => {
  const chunk = new Uint8Array(4 * 1024 * 1024)
  let pulls = 0
  request.mockResolvedValueOnce(new Response(new ReadableStream({
    pull(controller) {
      if (++pulls > 120)
        controller.close()
      else
        controller.enqueue(chunk)
    },
  })))
  await expect(stageInputs('--download', target)).rejects.toThrow('invalid-size')
  expect(existsSync(target)).toBe(false)
})
