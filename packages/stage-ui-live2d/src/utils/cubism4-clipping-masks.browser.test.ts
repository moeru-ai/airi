import type { CubismClippingContext, CubismClippingManager, CubismRenderer } from './cubism4-clipping-masks.fixtures'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { createMaskedModel, loadCubism4Clipping } from './cubism4-clipping-masks.fixtures'

// These tests cover the clipping-mask code that `patches/pixi-live2d-display.patch`
// changes in `dist/cubism4.es.js`. One mask texture holds 64 masks: 4 color channels with 16 masks each.

/** A cleared mask texel is 255. A texel that a mask covers is near 0 in the channel of the mask. */
const coveredLimit = 32

let cubism: Awaited<ReturnType<typeof loadCubism4Clipping>>

// The shader programs of the bundle belong to a singleton, so all tests share one context.
let gl: WebGLRenderingContext

beforeAll(async () => {
  // The bundle checks for the Cubism Core when it loads. The clipping code does not use the Core.
  vi.stubGlobal('Live2DCubismCore', {})
  cubism = await loadCubism4Clipping()

  const canvas = document.createElement('canvas')
  canvas.width = 64
  canvas.height = 64
  const context = canvas.getContext('webgl', { premultipliedAlpha: true })
  if (!context)
    throw new Error('WebGL is required to draw clipping masks')
  gl = context
})

afterEach(() => vi.restoreAllMocks())

afterAll(() => vi.unstubAllGlobals())

function createWhiteTexture() {
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]))
  gl.bindTexture(gl.TEXTURE_2D, null)
  return texture
}

interface MaskDraw {
  context: CubismClippingContext
  framebuffer: WebGLFramebuffer | null
}

/** Draws the masks of one frame, and records the framebuffer that each clear and each mask draw used. */
function drawMasks(maskCount: number) {
  const { model, drawableCount, drawableMasks, drawableMaskCounts } = createMaskedModel(maskCount)

  const renderer = new cubism.CubismRenderer_WebGL()
  renderer.startUp(gl)
  renderer.setIsPremultipliedAlpha(true)
  renderer.bindTexture(0, createWhiteTexture())
  renderer.setRenderState(gl.getParameter(gl.FRAMEBUFFER_BINDING), [0, 0, gl.canvas.width, gl.canvas.height])
  vi.spyOn(renderer, 'getModel').mockReturnValue(model)

  const manager = new cubism.CubismClippingManager_WebGL()
  manager.setGL(gl)
  manager.initialize(model, drawableCount, drawableMasks, drawableMaskCounts)

  const clearedFramebuffers: (WebGLFramebuffer | null)[] = []
  const clear = gl.clear.bind(gl)
  const clearSpy = vi.spyOn(gl, 'clear').mockImplementation((mask) => {
    clearedFramebuffers.push(gl.getParameter(gl.FRAMEBUFFER_BINDING))
    clear(mask)
  })

  const maskDraws: MaskDraw[] = []
  const drawElements = gl.drawElements.bind(gl)
  const drawSpy = vi.spyOn(gl, 'drawElements').mockImplementation((mode, count, type, offset) => {
    const context = renderer.getClippingContextBufferForMask()
    if (context)
      maskDraws.push({ context, framebuffer: gl.getParameter(gl.FRAMEBUFFER_BINDING) })
    drawElements(mode, count, type, offset)
  })

  manager.setupClippingContext(model, renderer)
  clearSpy.mockRestore()
  drawSpy.mockRestore()
  expect(gl.getError()).toBe(gl.NO_ERROR)

  return { manager, renderer, clearedFramebuffers, maskDraws }
}

/** Draws a clipped quad, and returns the mask state that the shader setup left in the context. */
function drawClipped(renderer: CubismRenderer, context: CubismClippingContext) {
  const shader = cubism.CubismShader_WebGL.getInstance()
  const model = renderer.getModel()
  renderer.setClippingContextBufferForDraw(context)
  shader.setupShaderProgram(renderer, createWhiteTexture(), 4, model.getDrawableVertices(0), model.getDrawableVertexIndices(0), model.getDrawableVertexUvs(0), { vertex: null, uv: null, index: null }, 1, 0, renderer.getModelColor(), true, renderer.getMvpMatrix(), false, 0)
  gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  const program: WebGLProgram = gl.getParameter(gl.CURRENT_PROGRAM)
  const maskSampler = gl.getUniformLocation(program, 's_texture1')
  if (!maskSampler)
    return { masked: false, maskTexture: null }

  gl.activeTexture(gl.TEXTURE0 + gl.getUniform(program, maskSampler))
  const maskTexture: WebGLTexture | null = gl.getParameter(gl.TEXTURE_BINDING_2D)
  return { masked: true, maskTexture }
}

function contextsOf(manager: CubismClippingManager) {
  return manager._clippingContextListForMask
}

function countBy<T>(items: T[], key: (item: T) => number) {
  const counts = new Map<number, number>()
  for (const item of items)
    counts.set(key(item), (counts.get(key(item)) ?? 0) + 1)
  return Object.fromEntries([...counts.entries()].sort(([a], [b]) => a - b))
}

function boundsOf(context: CubismClippingContext) {
  const { x, y, width, height } = context._layoutBounds
  return { x, y, width, height }
}

function overlaps(a: CubismClippingContext, b: CubismClippingContext) {
  const ab = a._layoutBounds
  const bb = b._layoutBounds
  return ab.x < bb.x + bb.width - 1e-9
    && bb.x < ab.x + ab.width - 1e-9
    && ab.y < bb.y + bb.height - 1e-9
    && bb.y < ab.y + ab.height - 1e-9
}

describe('cubism4 clipping masks in WebGL', () => {
  it('keeps the single-texture layout for 64 masks or fewer', () => {
    const one = drawMasks(1)
    expect(contextsOf(one.manager).map(boundsOf)).toEqual([{ x: 0, y: 0, width: 1, height: 1 }])

    const five = drawMasks(5)
    const fiveContexts = contextsOf(five.manager)
    expect(fiveContexts.map(context => context._layoutChannelNo)).toEqual([0, 0, 1, 2, 3])
    expect(fiveContexts.map(boundsOf)).toEqual([
      { x: 0, y: 0, width: 0.5, height: 1 },
      { x: 0.5, y: 0, width: 0.5, height: 1 },
      { x: 0, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: 1, height: 1 },
    ])

    const full = drawMasks(64)
    const fullContexts = contextsOf(full.manager)
    expect(countBy(fullContexts, context => context._layoutChannelNo)).toEqual({ 0: 16, 1: 16, 2: 16, 3: 16 })
    expect(fullContexts.every(context => context._layoutBounds.width === 0.25)).toBe(true)

    for (const { manager } of [one, five, full]) {
      expect(manager._maskTextures).toHaveLength(1)
      expect(contextsOf(manager).every(context => context._bufferIndex === 0)).toBe(true)
      manager.release()
    }
  })

  it.each([
    { maskCount: 65, textureCount: 2 },
    { maskCount: 70, textureCount: 2 },
    { maskCount: 128, textureCount: 2 },
    { maskCount: 129, textureCount: 3 },
    { maskCount: 200, textureCount: 4 },
  ])('splits $maskCount masks across $textureCount mask textures', ({ maskCount, textureCount }) => {
    const { manager, clearedFramebuffers, maskDraws } = drawMasks(maskCount)
    const contexts = contextsOf(manager)
    const framebuffers = manager._maskTextures.map(resource => resource.texture)
    expect(new Set(framebuffers).size).toBe(textureCount)

    const perTexture = countBy(contexts, context => context._bufferIndex)
    expect(Object.keys(perTexture).map(Number)).toEqual(Array.from({ length: textureCount }, (_, i) => i))
    for (const count of Object.values(perTexture)) {
      expect(count).toBeLessThanOrEqual(64)
      expect(count).toBeGreaterThanOrEqual(Math.floor(maskCount / textureCount))
    }

    for (const context of contexts) {
      expect(context._layoutChannelNo).toBeGreaterThanOrEqual(0)
      expect(context._layoutChannelNo).toBeLessThan(4)
      expect(context._layoutBounds.width).toBeGreaterThan(0)
    }

    // Masks in the same texture and channel must not share texels.
    for (let i = 0; i < contexts.length; i++) {
      for (let j = i + 1; j < contexts.length; j++) {
        const a = contexts[i]
        const b = contexts[j]
        if (a._bufferIndex === b._bufferIndex && a._layoutChannelNo === b._layoutChannelNo)
          expect(overlaps(a, b), `masks ${i} and ${j} of ${maskCount}`).toBe(false)
      }
    }

    expect(maskDraws).toHaveLength(maskCount)
    for (const draw of maskDraws)
      expect(draw.framebuffer).toBe(framebuffers[draw.context._bufferIndex])

    // Each mask texture is cleared one time in the frame.
    expect(clearedFramebuffers).toHaveLength(textureCount)
    for (const [index, framebuffer] of clearedFramebuffers.entries())
      expect(framebuffer).toBe(framebuffers[index])

    manager.release()
  })

  // https://github.com/moeru-ai/airi/issues/3640
  // ROOT CAUSE:
  //
  // One mask texture holds 64 masks. With more masks, `setupLayoutBounds` left `_layoutChannelNo` unset.
  // `getChannelFlagAsColor(undefined)` then returned `undefined`, and `setupShaderProgram` threw on `.R`.
  //
  // We fixed this by adding one mask texture for each 64 masks.
  it('issue #3640: draws each of 70 masks into its own mask texture and channel', () => {
    const { manager } = drawMasks(70)

    const size = manager.getClippingMaskBufferSize()
    const pixelsByTexture = manager._maskTextures.map((resource) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, resource.texture)
      expect(gl.checkFramebufferStatus(gl.FRAMEBUFFER)).toBe(gl.FRAMEBUFFER_COMPLETE)
      const pixels = new Uint8Array(size * size * 4)
      gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
      return pixels
    })
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    expect(pixelsByTexture).toHaveLength(2)

    for (const [index, context] of contextsOf(manager).entries()) {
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
  })

  it('samples the mask texture of the clipping context when it draws a clipped drawable', () => {
    const { manager, renderer } = drawMasks(70)

    for (const bufferIndex of [0, 1]) {
      const context = contextsOf(manager).find(context => context._bufferIndex === bufferIndex)
      if (!context)
        throw new Error(`No mask uses texture ${bufferIndex}`)

      const maskTexture = manager.getColorBuffer(bufferIndex)
      expect(maskTexture).not.toBeNull()
      expect(drawClipped(renderer, context).maskTexture).toBe(maskTexture)
    }

    manager.release()
  })

  it('draws without the mask when a clipping context has no layout', () => {
    const { manager, renderer } = drawMasks(1)
    const context = contextsOf(manager)[0]
    expect(drawClipped(renderer, context).masked).toBe(true)

    // A context that the layout did not reach, as with more than 64 masks before this patch.
    Reflect.deleteProperty(context, '_layoutChannelNo')
    expect(drawClipped(renderer, context).masked).toBe(false)

    manager.release()
  })

  it('releases every mask texture', () => {
    const { manager } = drawMasks(200)
    const framebuffers = manager._maskTextures.map(resource => resource.texture)
    const colorBuffers = [0, 1, 2, 3].map(index => manager.getColorBuffer(index))
    expect(framebuffers.map(framebuffer => gl.isFramebuffer(framebuffer))).toEqual([true, true, true, true])
    expect(colorBuffers.map(texture => gl.isTexture(texture))).toEqual([true, true, true, true])

    manager.release()

    expect(framebuffers.map(framebuffer => gl.isFramebuffer(framebuffer))).toEqual([false, false, false, false])
    expect(colorBuffers.map(texture => gl.isTexture(texture))).toEqual([false, false, false, false])
    expect(gl.getError()).toBe(gl.NO_ERROR)
  })
})
