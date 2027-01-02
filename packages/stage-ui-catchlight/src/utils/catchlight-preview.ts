import { Player } from '@catchlight/player'

import { loadCatchlightRuntime } from './catchlight-runtime'

/** The model picker shows the picture in a 3:4 tile. */
const PREVIEW_SIZE = { width: 540, height: 720 }

/** Draws a model at rest as a PNG data URL. Rejects when the file is not a model. */
export async function loadCatchlightModelPreview(file: File): Promise<string | undefined> {
  const runtime = await loadCatchlightRuntime()
  const image = await Player.snapshot(runtime, await file.arrayBuffer(), PREVIEW_SIZE)

  const canvas = document.createElement('canvas')
  canvas.width = image.width
  canvas.height = image.height
  const context = canvas.getContext('2d')
  if (!context)
    return undefined

  context.putImageData(image, 0, 0)
  return canvas.toDataURL('image/png')
}
