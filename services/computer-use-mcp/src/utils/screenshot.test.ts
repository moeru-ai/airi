import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { hasValidScreenshotImage, writeScreenshotArtifact } from './screenshot'

const temporaryDirectories: string[] = []
const validPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAAD5407hAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function createJpegFixture(width: number, height: number): Buffer {
  const sof0 = Buffer.alloc(11)
  sof0[0] = 0xFF
  sof0[1] = 0xC0
  sof0.writeUInt16BE(9, 2)
  sof0[4] = 8
  sof0.writeUInt16BE(height, 5)
  sof0.writeUInt16BE(width, 7)
  sof0[9] = 3
  sof0[10] = 1
  return Buffer.concat([
    Buffer.from([0xFF, 0xD8]),
    sof0,
    Buffer.from([0xFF, 0xD9]),
  ])
}

function createWebpVp8xFixture(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(30)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(buffer.length - 8, 4)
  buffer.write('WEBP', 8, 'ascii')
  buffer.write('VP8X', 12, 'ascii')
  buffer.writeUInt32LE(10, 16)
  buffer.writeUIntLE(width - 1, 24, 3)
  buffer.writeUIntLE(height - 1, 27, 3)
  return buffer
}

async function createTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'airi-screenshot-utils-'))
  temporaryDirectories.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of temporaryDirectories.splice(0))
    await rm(dir, { recursive: true, force: true })
})

describe('screenshot artifacts', () => {
  it('validates PNG, JPEG, and WebP containers and reads their dimensions', async () => {
    const dir = await createTempDir()

    const png = await writeScreenshotArtifact({
      label: 'png-case',
      screenshotsDir: dir,
      dataBase64: validPngBase64,
      mimeType: 'image/png',
    })
    expect(png.path.endsWith('.png')).toBe(true)
    expect(png.mimeType).toBe('image/png')
    expect(png.width).toBe(2)
    expect(png.height).toBe(2)
    expect(hasValidScreenshotImage(png)).toBe(true)

    const jpeg = await writeScreenshotArtifact({
      label: 'jpeg-case',
      screenshotsDir: dir,
      data: createJpegFixture(3413, 1440),
      mimeType: 'image/jpeg',
    })
    expect(jpeg.path.endsWith('.jpg')).toBe(true)
    expect(jpeg.mimeType).toBe('image/jpeg')
    expect(jpeg.width).toBe(3413)
    expect(jpeg.height).toBe(1440)
    expect(hasValidScreenshotImage(jpeg)).toBe(true)

    const webp = await writeScreenshotArtifact({
      label: 'webp-case',
      screenshotsDir: dir,
      data: createWebpVp8xFixture(1920, 1080),
      mimeType: 'image/webp',
    })
    expect(webp.path.endsWith('.webp')).toBe(true)
    expect(webp.mimeType).toBe('image/webp')
    expect(webp.width).toBe(1920)
    expect(webp.height).toBe(1080)
    expect(hasValidScreenshotImage(webp)).toBe(true)
  })

  it('rejects truncated JPEG bytes and placeholder screenshots', async () => {
    const dir = await createTempDir()
    const validJpeg = createJpegFixture(1280, 720)
    const truncated = validJpeg.subarray(0, validJpeg.length - 2)

    const badArtifact = await writeScreenshotArtifact({
      label: 'bad-jpeg',
      screenshotsDir: dir,
      data: truncated,
      mimeType: 'image/jpeg',
    })
    expect(hasValidScreenshotImage(badArtifact)).toBe(false)

    const placeholder = await writeScreenshotArtifact({
      label: 'placeholder-jpeg',
      screenshotsDir: dir,
      data: validJpeg,
      mimeType: 'image/jpeg',
    })
    expect(hasValidScreenshotImage({ ...placeholder, placeholder: true })).toBe(false)
  })
})
