import { extractL2DPreview, Layer2DPlayer } from 'layer2d-player'

/** The model picker shows the picture in a 3:4 tile. */
const PREVIEW_SIZE = { width: 540, height: 720 }

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read Layer2D preview blob'))
    reader.readAsDataURL(blob)
  })
}

async function scaleImageBlob(blob: Blob): Promise<string | undefined> {
  const url = URL.createObjectURL(blob)
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Failed to decode Layer2D preview image'))
      el.src = url
    })

    const scale = Math.min(1, PREVIEW_SIZE.width / Math.max(1, image.naturalWidth), PREVIEW_SIZE.height / Math.max(1, image.naturalHeight))
    const width = Math.max(1, Math.round(image.naturalWidth * scale))
    const height = Math.max(1, Math.round(image.naturalHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context)
      return await blobToDataUrl(blob)

    context.drawImage(image, 0, 0, width, height)
    return canvas.toDataURL('image/png')
  }
  finally {
    URL.revokeObjectURL(url)
  }
}

/** Extracts the embedded preview or draws the model at rest as a PNG data URL. */
export async function loadLayer2DModelPreview(file: File): Promise<string | undefined> {
  const embedded = await extractL2DPreview(file)
  if (embedded) {
    const bytes = new Uint8Array(embedded.bytes.byteLength)
    bytes.set(embedded.bytes)
    const blob = new Blob([bytes], { type: embedded.mimeType })
    return await scaleImageBlob(blob)
  }

  const rendered = await Layer2DPlayer.snapshot(file, PREVIEW_SIZE)
  if (!rendered)
    return undefined

  return await blobToDataUrl(rendered)
}
