import { expect, it, onTestFinished, vi } from 'vitest'
import { effectScope, ref } from 'vue'

import { useK2DHitTest } from './use-k2d-hit-test'

const blank = { exact: false, nearby: false }
const body = { exact: true, nearby: true }

function setup() {
  const canvas = ref<{ width: number, height: number } | undefined>({ width: 320, height: 480 })
  const point = ref({ x: 40, y: 60 })
  const fade = ref(false)
  const scope = effectScope()
  onTestFinished(() => scope.stop())
  const hit = scope.run(() => useK2DHitTest(() => canvas.value, () => point.value, () => fade.value))!
  const source = { sampleAlpha: vi.fn(async () => blank) }
  return { ...hit, canvas, point, fade, source, scope }
}

it('distinguishes blank pixels from a nearby character and refreshes at rest', async () => {
  const hit = setup()
  const { probe, source, fade, transparentForPointer, transparentForFade } = hit
  expect(transparentForPointer.value).toBe(false)
  fade.value = true
  source.sampleAlpha.mockResolvedValueOnce({ exact: false, nearby: true })
  await probe(source, 0, false)
  expect(transparentForPointer.value).toBe(true)
  expect(source.sampleAlpha).toHaveBeenCalledWith({ x: 40, y: 60 }, 25)
  expect(transparentForFade.value).toBe(false)
  await probe(source, 16, false)
  expect(source.sampleAlpha).toHaveBeenCalledTimes(1)
  source.sampleAlpha.mockResolvedValueOnce(body)
  await probe(source, 34, false)
  expect(transparentForPointer.value).toBe(false)
  fade.value = false
  await probe(source, 40, false)
  expect(source.sampleAlpha).toHaveBeenLastCalledWith({ x: 40, y: 60 }, 0)
  expect(transparentForPointer.value).toBe(true)
  await probe(source, 45, true)
  expect(transparentForPointer.value).toBe(false)
  expect(transparentForFade.value).toBe(true)
})

it('coalesces pending reads and rejects stale coordinates, resizes and retired players', async () => {
  const hit = setup()
  const { source, canvas, point, probe, transparentForPointer } = hit
  const pending = Promise.withResolvers<typeof blank>()
  source.sampleAlpha.mockReturnValueOnce(pending.promise)
  const first = probe(source, 0, false)
  point.value.x++
  await probe(source, 16, false)
  expect(source.sampleAlpha).toHaveBeenCalledTimes(1)
  pending.resolve(blank)
  await first
  expect(transparentForPointer.value).toBe(false)
  await probe(source, 32, false)
  expect(source.sampleAlpha).toHaveBeenCalledTimes(2)
  expect(transparentForPointer.value).toBe(true)
  point.value.y++
  expect(transparentForPointer.value).toBe(false)
  const beforeResize = probe(source, 50, false)
  canvas.value!.width *= 2
  await beforeResize
  expect(transparentForPointer.value).toBe(false)
  const other = { sampleAlpha: vi.fn(async () => body) }
  const retired = probe(source, 60, false)
  await probe(other, 66, false)
  await retired
  expect(transparentForPointer.value).toBe(false)
  const paused = probe(source, 100, false)
  canvas.value = undefined
  await paused
  expect(transparentForPointer.value).toBe(false)
  await probe(source, 116, false)
  expect(source.sampleAlpha).toHaveBeenCalledTimes(5)
})

it('restores input after a failed read or scope disposal', async () => {
  const { source, probe, transparentForPointer, transparentForFade, scope } = setup()
  await probe(source, 0, false)
  expect(transparentForPointer.value).toBe(true)
  source.sampleAlpha.mockRejectedValueOnce(new Error('device lost'))
  await probe(source, 40, false)
  expect(transparentForPointer.value).toBe(false)
  expect(transparentForFade.value).toBe(true)
  const last = probe(source, 80, false)
  scope.stop()
  await last
  expect(transparentForPointer.value).toBe(false)
})

it('accepts a 21 ms read across three fast frames and drops a stalled read', async () => {
  const { source, probe, transparentForPointer } = setup()
  const fast = Promise.withResolvers<typeof blank>()
  source.sampleAlpha.mockReturnValueOnce(fast.promise)
  const first = probe(source, 0, false)
  for (const timeMs of [7, 14, 21])
    await probe(source, timeMs, false)
  fast.resolve(blank)
  await first
  expect(transparentForPointer.value).toBe(true)

  const slow = Promise.withResolvers<typeof blank>()
  source.sampleAlpha.mockReturnValueOnce(slow.promise)
  const second = probe(source, 35, false)
  await probe(source, 150, false)
  expect(transparentForPointer.value).toBe(false)
  slow.resolve(blank)
  await second
  expect(transparentForPointer.value).toBe(false)
})
