import type { parseK2DBundle } from '../format/k2d-bundle'

import { resources } from './resources'

/** Keep decoded images alive through upload. Wait for every in-flight decoder before release. */
export async function withTextures<T>(
  bundle: ReturnType<typeof parseK2DBundle>,
  signal: AbortSignal | undefined,
  upload: (images: ImageBitmap[]) => Promise<T>,
) {
  const images: ImageBitmap[] = []
  const { model, payload } = bundle
  try {
    for (let start = 0; start < model.layers.length; start += 4) {
      signal?.throwIfAborted()
      const batch = await Promise.allSettled(model.layers.slice(start, start + 4).map(async (layer, index) => {
        const bytes = payload.slice(layer.off, layer.off + layer.len)
        const image = await createImageBitmap(new Blob([bytes], { type: layer.mime }))
        images[start + index] = image
        if (import.meta.env.DEV)
          resources.bitmaps++
        if (image.width !== layer.w || image.height !== layer.h)
          throw new Error('K2D_TEXTURE_DIMENSIONS')
      }))
      signal?.throwIfAborted()
      const failure = batch.find(item => item.status === 'rejected')
      if (failure)
        throw new Error('K2D_TEXTURE_DECODE', { cause: failure.reason })
    }
    return await upload(images)
  }
  finally {
    for (const image of images) {
      image?.close()
      if (import.meta.env.DEV && image)
        resources.bitmaps--
    }
  }
}
