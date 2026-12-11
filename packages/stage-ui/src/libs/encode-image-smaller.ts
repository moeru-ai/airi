const JPEG_QUALITY = 0.82

function blobToDataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('The image could not be read'))
    reader.readAsDataURL(blob)
  })
}

/**
 * Encodes an image data URL as JPEG at the same pixel size.
 * A desktop screenshot as PNG is often several times larger than as JPEG. The size stays the same, so screen
 * coordinates that the model reads from the image stay valid. Attached chat images are resized elsewhere, when they
 * are added (see `use-chat-images`).
 *
 * Returns the input when the image cannot be decoded, or when JPEG is not smaller.
 */
export async function encodeImageSmaller(dataUrl: string): Promise<string> {
  try {
    const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob())
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')
      if (!context)
        return dataUrl
      // JPEG has no transparency. White keeps transparent screenshot areas readable.
      context.fillStyle = '#fff'
      context.fillRect(0, 0, bitmap.width, bitmap.height)
      context.drawImage(bitmap, 0, 0)
      const encoded = await blobToDataUrl(await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY }))
      return encoded.length < dataUrl.length ? encoded : dataUrl
    }
    finally {
      bitmap.close()
    }
  }
  catch {
    return dataUrl
  }
}
