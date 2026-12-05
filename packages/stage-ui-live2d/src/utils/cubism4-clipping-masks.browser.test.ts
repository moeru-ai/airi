import { beforeAll, describe, expect, it } from 'vitest'

import { createMaskedModel, loadCubism4Clipping } from './cubism4-clipping-masks.fixtures'

// This test draws clipping masks with real WebGL through the patched `dist/cubism4.es.js`.
// It reads each mask texture back. See `cubism4-clipping-masks.test.ts` for the layout cases.

/** A cleared mask texel is 255. A texel that a mask covers is near 0 in the channel of the mask. */
const coveredLimit = 32

function createWhiteTexture(gl: WebGLRenderingContext) {
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]))
  gl.bindTexture(gl.TEXTURE_2D, null)
  return texture
}

describe('cubism4 clipping masks in WebGL', () => {
  beforeAll(() => {
    // The bundle checks for the Cubism Core when it loads. The clipping code does not use the Core.
    Object.assign(window, { Live2DCubismCore: {} })
  })

  it('draws each of 70 masks into its own mask texture and channel', async () => {
    const { CubismClippingManager_WebGL, CubismRenderer_WebGL } = await loadCubism4Clipping()

    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 64
    const gl = canvas.getContext('webgl', { premultipliedAlpha: true })
    expect(gl).not.toBeNull()
    if (!gl)
      return

    const { model, drawableCount, drawableMasks, drawableMaskCounts } = createMaskedModel(70)
    const renderer = new CubismRenderer_WebGL()
    renderer.startUp(gl)
    renderer.setIsPremultipliedAlpha(true)
    renderer.bindTexture(0, createWhiteTexture(gl))
    renderer.setRenderState(gl.getParameter(gl.FRAMEBUFFER_BINDING), [0, 0, canvas.width, canvas.height])

    const manager = new CubismClippingManager_WebGL()
    manager.setGL(gl)
    manager.initialize(model, drawableCount, drawableMasks, drawableMaskCounts)
    manager.setupClippingContext(model, renderer)

    expect(gl.getError()).toBe(gl.NO_ERROR)
    expect(manager._maskTextures).toHaveLength(2)

    const size = manager.getClippingMaskBufferSize()
    const pixelsByTexture = manager._maskTextures.map((resource) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, resource.texture)
      expect(gl.checkFramebufferStatus(gl.FRAMEBUFFER)).toBe(gl.FRAMEBUFFER_COMPLETE)
      const pixels = new Uint8Array(size * size * 4)
      gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
      return pixels
    })
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    for (const [index, context] of manager._clippingContextListForMask.entries()) {
      const bounds = context._layoutBounds
      const x = Math.floor((bounds.x + bounds.width / 2) * size)
      const y = Math.floor((bounds.y + bounds.height / 2) * size)
      const value = pixelsByTexture[context._bufferIndex][(y * size + x) * 4 + context._layoutChannelNo]
      expect(value, `mask ${index} in texture ${context._bufferIndex}, channel ${context._layoutChannelNo}`).toBeLessThan(coveredLimit)
    }

    // Each texture holds 35 masks, so channel 3 holds 8 masks in a 3x3 grid. Its last cell stays clear.
    const emptyCell = Math.floor((2 / 3 + 1 / 6) * size)
    for (const pixels of pixelsByTexture)
      expect(pixels[(emptyCell * size + emptyCell) * 4 + 3]).toBe(255)

    manager.release()
    expect(gl.getError()).toBe(gl.NO_ERROR)
  })
})
