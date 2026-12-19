import { describe, expect, it } from 'vitest'

import { assertLayer2DModel, LAYER2D_MODEL_EXTENSION } from './layer2d-model'

describe('layer2d model validation', () => {
  it('uses the .l2d extension', () => {
    expect(LAYER2D_MODEL_EXTENSION).toBe('.l2d')
  })

  it('rejects non-archive blobs', async () => {
    await expect(assertLayer2DModel(new Blob(['not-a-layer2d-file']))).rejects.toThrow()
  })
})
