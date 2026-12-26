import type { Cubism4InternalModel, Live2DCubismCore } from 'pixi-live2d-display/cubism4'

import { Matrix } from '@pixi/math'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

let cubism: typeof import('pixi-live2d-display/cubism4')

beforeAll(async () => {
  // The module checks for the native Core at import time. The fixture supplies
  // a model with synthetic canvas metadata, so no model binary is needed.
  vi.stubGlobal('Live2DCubismCore', {})
  cubism = await import('pixi-live2d-display/cubism4')
})

afterAll(() => vi.unstubAllGlobals())

type CoreModel = Cubism4InternalModel['coreModel']

function createModel(coreModel: Pick<CoreModel, 'getDrawableCount' | 'getDrawableVertices' | 'isUsingMasking' | 'release'> & {
  getModel: () => Pick<Live2DCubismCore.Model, 'canvasinfo'>
}) {
  const settings = new cubism.Cubism4ModelSettings({
    Version: 3,
    FileReferences: { Moc: 'fixture.moc3', Textures: ['fixture.png'] },
    url: 'https://example.com/fixture.model3.json',
  })
  return new cubism.Cubism4InternalModel(coreModel as CoreModel, settings)
}

describe('canvas origin in Cubism', () => {
  // https://github.com/moeru-ai/airi/pull/3740#discussion_r4829562550
  // ROOT CAUSE:
  // The renderer used the canvas midpoint for drawing and hit-test vertices.
  // Both conversions now use the origin declared by the model.
  it.each([
    { name: 'centered', origin: { x: 100, y: 60 }, translation: [105, 67], vertices: [100, 60, 120, 90, 90, 45] },
    { name: 'off-center', origin: { x: 30, y: 95 }, translation: [35, 102], vertices: [30, 95, 50, 125, 20, 80] },
  ])('uses the $name origin for drawing and hit-test vertices', ({ origin, translation, vertices }) => {
    const release: () => void = vi.fn()
    const coreModel = {
      getModel: () => ({
        canvasinfo: {
          CanvasWidth: 200,
          CanvasHeight: 120,
          CanvasOriginX: origin.x,
          CanvasOriginY: origin.y,
          PixelsPerUnit: 10,
        },
      }),
      getDrawableCount: () => 1,
      getDrawableVertices: (_index: number): Float32Array => new Float32Array([0, 0, 2, -3, -1, 1.5]),
      isUsingMasking: (): boolean => false,
      release,
    }
    const model = createModel(coreModel)

    try {
      model.updateTransform(new Matrix(1, 0, 0, 1, 5, 7))

      expect([model.drawingMatrix.tx, model.drawingMatrix.ty]).toEqual(translation)
      expect(Array.from(model.getDrawableVertices(0))).toEqual(vertices)
    }
    finally {
      model.destroy()
    }
  })
})

describe('cubism mesh uploads', () => {
  it('shares uploads in draw order until the state changes or the indices no longer fit', () => {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl)
      throw new Error('WebGL 2 is required for buffer readback')

    const drawables = {
      renderOrders: new Int32Array([2, 1, 0]),
      opacities: new Float32Array([1, 1, 1]),
      multiplyColors: new Float32Array(12).fill(1),
      screenColors: new Float32Array(12),
    }
    const triangle = new Uint16Array([0, 1, 2])
    const quad = new Uint16Array([0, 2, 1, 0, 3, 2])
    const positions = [new Float32Array(8), new Float32Array(6), new Float32Array(6)]
    const coreModel = {
      getModel: () => ({
        canvasinfo: { CanvasWidth: 1, CanvasHeight: 1, CanvasOriginX: 0, CanvasOriginY: 0, PixelsPerUnit: 1 },
        drawables,
      }),
      getDrawableCount: () => drawables.renderOrders.length,
      getDrawableRenderOrders: () => drawables.renderOrders,
      getDrawableDynamicFlagIsVisible: (i: number) => i !== 1,
      getDrawableVertexCount: (i: number) => positions[i].length / 2,
      getDrawableVertices: (i: number) => positions[i],
      getDrawableVertexUvs: (i: number) => new Float32Array(positions[i].length),
      getDrawableVertexIndexCount: (i: number) => i === 0 ? quad.length : triangle.length,
      getDrawableVertexIndices: (i: number) => i === 0 ? quad : triangle,
      getDrawableTextureIndices: () => 0,
      getDrawableOpacity: (i: number) => drawables.opacities[i],
      getDrawableBlendMode: () => 0,
      getDrawableCulling: () => false,
      getDrawableInvertedMaskBit: () => false,
      isUsingMasking: () => false,
      release: vi.fn<() => void>(),
    }
    const model = createModel(coreModel)

    try {
      model.updateWebGLContext(gl, 1)
      const draw = vi.spyOn(gl, 'drawElements')
      const upload = vi.spyOn(gl, 'bufferData')
      model.renderer.drawModel()
      expect(upload).toHaveBeenCalledTimes(3)
      expect(draw.mock.calls).toEqual([
        [gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0],
        [gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 6],
      ])
      const indices = new Uint16Array(9)
      gl.getBufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, indices)
      expect([...indices]).toEqual([0, 1, 2, 3, 5, 4, 3, 6, 5])

      for (const values of [drawables.opacities, drawables.multiplyColors, drawables.screenColors]) {
        const initial = values[0]
        values[0] = 0.5
        upload.mockClear()
        model.renderer.drawModel()
        expect(upload).toHaveBeenCalledTimes(6)
        values[0] = initial
      }

      positions[2] = new Float32Array(65532 * 2)
      upload.mockClear()
      model.renderer.drawModel()
      expect(upload).toHaveBeenCalledTimes(6)
      expect(gl.getError()).toBe(gl.NO_ERROR)
    }
    finally {
      model.destroy()
    }
  })
})
