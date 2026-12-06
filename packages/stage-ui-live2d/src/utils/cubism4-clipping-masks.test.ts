import type { CubismClippingContext, CubismClippingManager, CubismRenderer } from './cubism4-clipping-masks.fixtures'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createMaskedModel, loadCubism4Clipping } from './cubism4-clipping-masks.fixtures'

// These tests cover the clipping-mask code that `patches/pixi-live2d-display.patch`
// changes in `dist/cubism4.es.js`. One mask texture holds 64 masks: 4 color channels with 16 masks each.

interface GLCall {
  name: string
  args: unknown[]
}

/**
 * Makes a WebGL context that records each call.
 * Each method returns a new object, so created textures and framebuffers have their own identity.
 */
function createFakeGL() {
  const calls: GLCall[] = []
  const constants = new Map<string, symbol>()
  let boundFramebuffer: unknown = null

  const target: Record<string, unknown> = {}
  const recorder = new Proxy(target, {
    get(_target, property) {
      const name = String(property)
      if (/^[A-Z0-9_]+$/.test(name)) {
        if (!constants.has(name))
          constants.set(name, Symbol(name))
        return constants.get(name)
      }

      return (...args: unknown[]) => {
        calls.push({ name, args })
        if (name === 'bindFramebuffer')
          boundFramebuffer = args[1]
        if (name === 'getExtension')
          return null
        return {}
      }
    },
  })

  // NOTICE:
  // The proxy answers each WebGL method and constant that the clipping code uses, but TypeScript cannot see that.
  // Source: `CubismClippingManager_WebGL` and `CubismShader_WebGL` in `dist/cubism4.es.js`.
  // Remove when these tests use a real WebGL context, as `cubism4-clipping-masks.browser.test.ts` does.
  const gl = recorder as unknown as WebGLRenderingContext

  return { gl, calls, boundFramebuffer: () => boundFramebuffer }
}

interface MaskDraw {
  context: CubismClippingContext
  framebuffer: unknown
}

async function setUpClipping(maskCount: number) {
  const { CubismClippingManager_WebGL, CubismRenderer_WebGL } = await loadCubism4Clipping()
  const fake = createFakeGL()
  const { model, drawableCount, drawableMasks, drawableMaskCounts } = createMaskedModel(maskCount)

  const manager = new CubismClippingManager_WebGL()
  manager.setGL(fake.gl)
  manager.initialize(model, drawableCount, drawableMasks, drawableMaskCounts)

  const renderer = new CubismRenderer_WebGL()
  renderer.startUp(fake.gl)
  renderer.setRenderState({}, [0, 0, 512, 512])
  vi.spyOn(renderer, 'getModel').mockReturnValue(model)

  const maskDraws: MaskDraw[] = []
  vi.spyOn(renderer, 'drawMesh').mockImplementation(() => {
    const context = renderer.getClippingContextBufferForMask()
    if (context)
      maskDraws.push({ context, framebuffer: fake.boundFramebuffer() })
  })

  manager.setupClippingContext(model, renderer)

  return { fake, manager, renderer, maskDraws }
}

async function drawMasked(renderer: CubismRenderer, context: CubismClippingContext, gl: WebGLRenderingContext) {
  const { CubismShader_WebGL } = await loadCubism4Clipping()
  const shader = CubismShader_WebGL.getInstance()
  shader.setGl(gl)
  renderer.setClippingContextBufferForDraw(context)
  shader.setupShaderProgram(renderer, {}, 4, new Float32Array(8), new Uint16Array(6), new Float32Array(8), { vertex: null, uv: null, index: null }, 1, 0, renderer.getModelColor(), true, renderer.getMvpMatrix(), false, 0)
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

function boundTextures(calls: GLCall[]) {
  return calls.filter(call => call.name === 'bindTexture').map(call => call.args[1])
}

describe('cubism4 clipping masks', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { Live2DCubismCore: {} })
    vi.resetModules()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps the single-texture layout for 64 masks or fewer', async () => {
    const one = await setUpClipping(1)
    expect(contextsOf(one.manager).map(boundsOf)).toEqual([{ x: 0, y: 0, width: 1, height: 1 }])

    const five = await setUpClipping(5)
    const fiveContexts = contextsOf(five.manager)
    expect(fiveContexts.map(context => context._layoutChannelNo)).toEqual([0, 0, 1, 2, 3])
    expect(fiveContexts.map(boundsOf)).toEqual([
      { x: 0, y: 0, width: 0.5, height: 1 },
      { x: 0.5, y: 0, width: 0.5, height: 1 },
      { x: 0, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: 1, height: 1 },
    ])

    const full = await setUpClipping(64)
    const fullContexts = contextsOf(full.manager)
    expect(countBy(fullContexts, context => context._layoutChannelNo)).toEqual({ 0: 16, 1: 16, 2: 16, 3: 16 })
    expect(fullContexts.every(context => context._layoutBounds.width === 0.25)).toBe(true)

    for (const { fake, manager } of [one, five, full]) {
      expect(fake.calls.filter(call => call.name === 'createFramebuffer')).toHaveLength(1)
      expect(contextsOf(manager).every(context => context._bufferIndex === 0)).toBe(true)
    }
  })

  it('splits more than 64 masks across mask textures', async () => {
    for (const [maskCount, textureCount] of [[65, 2], [70, 2], [128, 2], [129, 3], [200, 4]] as const) {
      const { fake, manager, maskDraws } = await setUpClipping(maskCount)
      const contexts = contextsOf(manager)

      expect(fake.calls.filter(call => call.name === 'createFramebuffer')).toHaveLength(textureCount)
      expect(manager._maskTextures).toHaveLength(textureCount)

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

      // Each mask is drawn into the framebuffer of its own mask texture.
      expect(maskDraws).toHaveLength(maskCount)
      for (const draw of maskDraws)
        expect(draw.framebuffer).toBe(manager._maskTextures[draw.context._bufferIndex].texture)

      // Each mask texture is cleared one time in the frame.
      for (const resource of manager._maskTextures) {
        const clears = fake.calls.filter((call, index) => call.name === 'bindFramebuffer'
          && call.args[1] === resource.texture
          && fake.calls[index + 1]?.name === 'clearColor'
          && fake.calls[index + 2]?.name === 'clear')
        expect(clears).toHaveLength(1)
      }
    }
  })

  it('binds the mask texture of the clipping context when it draws a masked drawable', async () => {
    const { fake, manager, renderer } = await setUpClipping(70)
    const context = contextsOf(manager).find(context => context._bufferIndex === 1)
    expect(context).toBeDefined()
    if (!context)
      return

    fake.calls.length = 0
    await drawMasked(renderer, context, fake.gl)

    expect(boundTextures(fake.calls)).toContain(manager.getColorBuffer(1))
    expect(boundTextures(fake.calls)).not.toContain(manager.getColorBuffer(0))
  })

  it('draws without the mask when a clipping context has no layout', async () => {
    const { fake, manager, renderer } = await setUpClipping(1)
    const context = contextsOf(manager)[0]
    // A context that the layout did not reach, as with more than 64 masks before this patch.
    Reflect.deleteProperty(context, '_layoutChannelNo')

    fake.calls.length = 0
    await expect(drawMasked(renderer, context, fake.gl)).resolves.toBeUndefined()
    await expect(drawMasked(renderer, context, fake.gl)).resolves.toBeUndefined()
    expect(boundTextures(fake.calls)).not.toContain(manager.getColorBuffer(0))
  })

  it('releases every mask texture', async () => {
    const { fake, manager } = await setUpClipping(200)
    const framebuffers = manager._maskTextures.map(resource => resource.texture)
    const colorBuffers = [0, 1, 2, 3].map(index => manager.getColorBuffer(index))

    fake.calls.length = 0
    manager.release()

    expect(fake.calls.filter(call => call.name === 'deleteFramebuffer').map(call => call.args[0])).toEqual(framebuffers)
    expect(fake.calls.filter(call => call.name === 'deleteTexture').map(call => call.args[0])).toEqual(colorBuffers)
  })
})
