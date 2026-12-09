import type { Cubism4InternalModel } from 'pixi-live2d-display/cubism4'

// Fixtures for the clipping-mask tests of the patched `dist/cubism4.es.js`.
// See `patches/pixi-live2d-display.patch`.

export type CubismRenderer = Cubism4InternalModel['renderer']
export type CubismClippingManager = CubismRenderer['_clippingManager']
export type CubismClippingContext = CubismClippingManager['_clippingContextListForMask'][number]
export type CubismModel = Parameters<CubismClippingManager['setupClippingContext']>[0]

export interface CubismShader {
  setGl: (gl: WebGLRenderingContext) => void
  setupShaderProgram: (
    renderer: CubismRenderer,
    textureId: WebGLTexture,
    vertexCount: number,
    vertexArray: Float32Array,
    indexArray: Uint16Array,
    uvArray: Float32Array,
    bufferData: { vertex: WebGLBuffer | null, uv: WebGLBuffer | null, index: WebGLBuffer | null },
    opacity: number,
    colorBlendMode: number,
    baseColor: ReturnType<CubismRenderer['getModelColor']>,
    isPremultipliedAlpha: boolean,
    matrix4x4: ReturnType<CubismRenderer['getMvpMatrix']>,
    invertedMask: boolean,
    drawableIndex: number,
  ) => void
}

interface Cubism4RuntimeExports {
  CubismClippingManager_WebGL: new () => CubismClippingManager
  CubismRenderer_WebGL: new () => CubismRenderer
  CubismShader_WebGL: { getInstance: () => CubismShader }
}

/**
 * Loads the clipping classes from `pixi-live2d-display/cubism4`.
 * The Cubism Core check of the bundle must pass first, so stub `window.Live2DCubismCore` before the call.
 */
export async function loadCubism4Clipping(): Promise<Cubism4RuntimeExports> {
  // NOTICE:
  // The bundle exports these classes at runtime, but `types/index.d.ts` does not export them,
  // and it does not declare `CubismShader_WebGL` at all.
  // Source: `export { ... }` at the end of `pixi-live2d-display/dist/cubism4.es.js`, and `export {}` in its `types/index.d.ts`.
  // Remove when the package typings export the clipping classes.
  return await import('pixi-live2d-display/cubism4') as unknown as Cubism4RuntimeExports
}

type FakeModelMethods = Pick<
  CubismModel,
  | 'getDrawableCulling'
  | 'getDrawableDynamicFlagVertexPositionsDidChange'
  | 'getDrawableOpacity'
  | 'getDrawableTextureIndices'
  | 'getDrawableVertexCount'
  | 'getDrawableVertexIndexCount'
  | 'getDrawableVertexIndices'
  | 'getDrawableVertexUvs'
  | 'getDrawableVertices'
>

/**
 * Makes a model with `maskCount` mask drawables and one clipped drawable for each mask.
 * Drawable `maskCount + i` is clipped by drawable `i`. All drawables are the same quad.
 * Only the drawable methods that the clipping code calls exist.
 */
export function createMaskedModel(maskCount: number) {
  const drawableCount = maskCount * 2
  const drawableMasks: Int32Array[] = []
  const drawableMaskCounts = new Int32Array(drawableCount)
  for (let i = 0; i < drawableCount; i++) {
    drawableMasks.push(i < maskCount ? new Int32Array(0) : new Int32Array([i - maskCount]))
    drawableMaskCounts[i] = i < maskCount ? 0 : 1
  }

  const methods: FakeModelMethods = {
    getDrawableCulling: () => false,
    getDrawableDynamicFlagVertexPositionsDidChange: () => true,
    getDrawableOpacity: () => 1,
    getDrawableTextureIndices: () => 0,
    getDrawableVertexCount: () => 4,
    getDrawableVertexIndexCount: () => 6,
    getDrawableVertexIndices: () => new Uint16Array([0, 1, 2, 0, 2, 3]),
    getDrawableVertexUvs: () => new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    getDrawableVertices: () => new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
  }

  // The draw path of `CubismShader_WebGL.setupShaderProgram` reads the multiply and screen colors of the patch.
  const fakeModel = Object.assign(methods, {
    getModel: () => ({
      drawables: {
        multiplyColors: new Float32Array(drawableCount * 4).fill(1),
        screenColors: new Float32Array(drawableCount * 4),
      },
    }),
  })

  return {
    // NOTICE:
    // The clipping code reads only the methods above. A full `CubismModel` needs a Cubism Core model.
    // Source: `CubismClippingManager_WebGL.setupClippingContext` and `CubismShader_WebGL.setupShaderProgram` in `dist/cubism4.es.js`.
    // Remove when the tests load a real moc3 file.
    model: fakeModel as unknown as CubismModel,
    drawableCount,
    drawableMasks,
    drawableMaskCounts,
  }
}
