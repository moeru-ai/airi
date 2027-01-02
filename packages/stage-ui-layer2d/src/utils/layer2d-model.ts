import { validateL2D } from 'layer2d-player'

export const LAYER2D_MODEL_EXTENSION = '.l2d'

/** Rejects when the file is not a valid Layer2D archive. */
export async function assertLayer2DModel(file: Blob): Promise<void> {
  await validateL2D(file)
}
