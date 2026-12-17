import { K2DStagePlayer } from './runtime/k2d-stage-player'

/** Validate and render one neutral frame. The model library stores the transparent PNG with the file. */
export async function loadK2DModelPreview(file: File, signal?: AbortSignal) {
  const canvas = document.createElement('canvas')
  canvas.width = 384
  canvas.height = 384
  const player = await K2DStagePlayer.fromFile(canvas, file, { signal })
  try {
    signal?.throwIfAborted()
    player.setActingEnabled(false)
    player.draw()
    const preview = canvas.toDataURL('image/png')
    if (!preview.startsWith('data:image/png;base64,'))
      throw new Error('K2D_PREVIEW')
    return preview
  }
  finally {
    player.dispose()
  }
}
