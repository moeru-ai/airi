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
    } as InstanceType<typeof cubism.Cubism4InternalModel>['coreModel']
    const settings = new cubism.Cubism4ModelSettings({
      Version: 3,
      FileReferences: { Moc: 'fixture.moc3', Textures: ['fixture.png'] },
      url: 'https://example.com/fixture.model3.json',
    })
    const model = new cubism.Cubism4InternalModel(coreModel, settings)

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
