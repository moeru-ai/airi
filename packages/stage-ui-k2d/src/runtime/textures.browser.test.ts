import { expect, it, vi } from 'vitest'

import { StageInteraction } from '../driver/interaction'
import { ScenePointer } from '../driver/scene-pointer'
import { container, fixture } from '../format/fixture'
import { loadK2DModelPreview } from '../k2d-preview'
import { K2DStagePlayer } from './k2d-stage-player'
import { resources } from './resources'
import { withTextures } from './textures'

async function textureBundle() {
  const model = fixture()
  const canvas = new OffscreenCanvas(1, 1)
  canvas.getContext('2d')?.fillRect(0, 0, 1, 1)
  const blob = await canvas.convertToBlob({ type: 'image/png' })
  const payload = new Uint8Array(await blob.arrayBuffer())
  model.layers[0].len = payload.length
  return { model, payload }
}

it('rejects invalid and cancelled preview files before GPU allocation', async () => {
  const file = new File(['invalid'], 'broken.k2d')
  await expect(loadK2DModelPreview(file)).rejects.toThrow('K2D_INVALID_HEADER')
  await expect(loadK2DModelPreview(file, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
})

it('renders a fixed-size transparent preview from a local file', async ({ skip }) => {
  if (!navigator.gpu || !(await navigator.gpu.requestAdapter()))
    skip('No WebGPU adapter')

  const { model, payload } = await textureBundle()
  const file = new File([container(model, payload)], 'sample.k2d')
  const preview = await loadK2DModelPreview(file)
  expect(preview).toMatch(/^data:image\/png;base64,/)
  const image = new Image()
  image.src = preview
  await image.decode()
  expect(image.naturalWidth).toBe(384)
  expect(image.naturalHeight).toBe(384)
  const context = new OffscreenCanvas(384, 384).getContext('2d')
  context?.drawImage(image, 0, 0)
  expect(context?.getImageData(0, 0, 1, 1).data[3]).toBe(0)
})

it('closes decoded images after a failed upload', async () => {
  const bundle = await textureBundle()
  const decoded: ImageBitmap[] = []
  await expect(withTextures(bundle, undefined, async (images) => {
    decoded.push(...images)
    throw new Error('upload failed')
  })).rejects.toThrow('upload failed')
  expect(decoded[0].width).toBe(0)
  expect(resources.bitmaps).toBe(0)
})

it('bounds two small scenes by their meshes and releases them independently', async ({ skip }) => {
  if (!await navigator.gpu?.requestAdapter())
    skip('No WebGPU adapter')

  const { model, payload } = await textureBundle()
  const bytes = container(model, payload)
  const load = () => K2DStagePlayer.fromBytes(document.createElement('canvas'), bytes)
  const first = await load()
  try {
    first.draw()
    const single = { ...resources }
    const second = await load()
    try {
      second.draw()
      expect(resources.devices).toBe(1)
      expect(resources.bitmaps).toBe(0)
      expect(resources.bufferBytes).toBe(2 * single.bufferBytes)
      expect(resources.bufferBytes).toBeLessThan(1024 * 1024)
      expect(resources.textures).toBe(2 * single.textures)
    }
    finally {
      second.dispose()
      second.dispose()
    }
    expect(resources).toEqual(single)
    expect((await first.captureFrame())?.size).toBeGreaterThan(0)
  }
  finally {
    first.dispose()
  }
  expect(resources).toMatchObject({ buffers: 0, bufferBytes: 0, textures: 0, bitmaps: 0 })
})

it('retains both upstream MIT notices in the player', () => {
  expect(K2DStagePlayer.license).toContain('Copyright (c) 2026 live2d-skill contributors')
  expect(K2DStagePlayer.license.match(/Copyright \(c\)/g)).toHaveLength(2)
  expect(K2DStagePlayer.license.match(/THE SOFTWARE IS PROVIDED "AS IS"/g)).toHaveLength(2)
})

it('stops before upload when any texture fails or loading is cancelled', async () => {
  const bundle = await textureBundle()
  const upload = vi.fn(async () => true)
  bundle.model.layers.push({ ...bundle.model.layers[0], len: 3 })
  await expect(withTextures(bundle, undefined, upload)).rejects.toThrow('K2D_TEXTURE_DECODE')
  const controller = new AbortController()
  const pending = withTextures(bundle, controller.signal, upload)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(upload).not.toHaveBeenCalled()
})

it('keeps short clicks across GPU readback and discards cancelled or stale hits', async ({ skip }) => {
  if (!navigator.gpu || !(await navigator.gpu.requestAdapter()))
    skip('No WebGPU adapter')

  const { model, payload } = await textureBundle()
  const canvas = document.createElement('canvas')
  canvas.style.width = '128px'
  canvas.style.height = '128px'
  document.body.append(canvas)
  const motion = new StageInteraction()
  const pointer = new ScenePointer(canvas, motion)
  const rect = canvas.getBoundingClientRect()
  function send(type: string, dx = 0) {
    canvas.dispatchEvent(new PointerEvent(type, {
      pointerId: 123,
      isPrimary: true,
      bubbles: true,
      clientX: rect.left + 62 + dx,
      clientY: rect.top + 62,
    }))
  }
  try {
    const player = await K2DStagePlayer.fromBytes(canvas, container(model, payload))
    try {
      send('pointerdown')
      send('pointerup')
      player.draw()
      pointer.afterDraw(player)
      await expect.poll(() => motion.touch?.zone).toBe('shoulder')
      motion.touch = undefined

      send('pointerdown')
      send('pointermove', 22)
      send('pointerup', 22)
      player.update(0)
      player.draw()
      pointer.afterDraw(player)
      await expect.poll(() => motion.drag?.x).toBe(22)
      expect(motion.touch).toBeUndefined()
      pointer.afterDraw(player)
      expect(motion.drag).toBeUndefined()

      for (const action of ['cancel', 'dispose']) {
        send('pointerdown')
        player.update(0)
        player.draw()
        const hit = vi.spyOn(player, 'hitTest')
        pointer.afterDraw(player)
        if (action === 'cancel')
          send('pointercancel')
        else
          pointer.dispose()
        send('pointerup')
        expect(await hit.mock.results[0].value).toBeDefined()
        hit.mockRestore()
        expect(motion.touch).toBeUndefined()
      }
    }
    finally {
      player.dispose()
    }
  }
  finally {
    pointer.dispose()
    canvas.remove()
  }
})

it('loads a synthetic model, captures a frame and releases the canvas', async ({ skip }) => {
  const { model, payload } = await textureBundle()
  const canvas = document.createElement('canvas')
  canvas.style.width = '128px'
  canvas.style.height = '128px'
  document.body.append(canvas)
  try {
    if (!('gpu' in navigator) || !navigator.gpu) {
      await expect(K2DStagePlayer.fromBytes(canvas, container(model, payload))).rejects.toThrow('WebGPU is required')
      return
    }
    const gpu = navigator.gpu
    if (!(await gpu.requestAdapter()))
      skip('No WebGPU adapter')

    const player = await K2DStagePlayer.fromBytes(canvas, container(model, payload))
    try {
      player.update(1 / 60)
      player.draw()
      const rect = canvas.getBoundingClientRect()
      const point = { x: rect.left + 62, y: rect.top + 62 }
      expect(await player.hitTest(point)).toBeDefined()
      const motion = new StageInteraction()
      motion.cursor = point
      player.update(30)
      player.draw(undefined, motion)
      expect(await player.hitTest({ x: rect.left + 1, y: rect.top + 1 })).toBeUndefined()
      const frame = await player.captureFrame()
      expect(frame?.type).toBe('image/png')
      expect(frame?.size).toBeGreaterThan(0)
    }
    finally {
      player.dispose()
    }
    player.dispose()
    expect(await player.captureFrame()).toBeNull()
    const context = canvas.getContext('webgpu')
    expect(context).toBeInstanceOf(GPUCanvasContext)
    if (context instanceof GPUCanvasContext)
      expect(context.getConfiguration()).toBeNull()
  }
  finally {
    canvas.remove()
  }
})
