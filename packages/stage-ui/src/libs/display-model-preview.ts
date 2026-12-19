/** The account keeps a card thumbnail. A generated VRM preview is 1440 by 2560, so it is scaled down first. */
const PREVIEW_MAX_HEIGHT = 480
const PREVIEW_QUALITY = 0.8

/**
 * Scales a generated model preview to a card thumbnail and encodes it as WebP, for the account directory.
 * WebP keeps the transparent background. A browser that cannot encode WebP returns PNG, which the account also takes.
 *
 * Rejects when the preview cannot be decoded or drawn.
 */
export async function encodeDisplayModelPreview(dataUrl: string): Promise<Blob> {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob())
  try {
    const scale = Math.min(1, PREVIEW_MAX_HEIGHT / bitmap.height)
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    if (!context)
      throw new Error('The preview could not be drawn')
    context.drawImage(bitmap, 0, 0, width, height)
    return await canvas.convertToBlob({ type: 'image/webp', quality: PREVIEW_QUALITY })
  }
  finally {
    bitmap.close()
  }
}
