import type { ComputerUseConfig, DesktopExecutor, ExecutionTarget, ScreenshotArtifact, ScreenshotMimeType, ScreenshotRequest } from '../types'

import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { platform } from 'node:process'

import { errorMessageFromValue } from './error-message'
import { runProcess, sanitizeFileSegment } from './process'

const placeholderPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9pP8WwAAAABJRU5ErkJggg=='

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
const pngEndChunk = Buffer.from('0000000049454e44ae426082', 'hex')

/** Stops waiting for pixels at the deadline, including while the shared AUV Runner is starting. */
export async function captureScreenshotWithDeadline(executor: DesktopExecutor, request: ScreenshotRequest, config: ComputerUseConfig, requestSignal?: AbortSignal) {
  const deadline = AbortSignal.timeout(config.screenshotTimeoutMs ?? config.timeoutMs)
  const signal = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline
  signal.throwIfAborted()

  const aborted = Promise.withResolvers<never>()
  const listener = addAbortListener(signal, () => aborted.reject(signal.reason))
  try {
    const capture = Promise.try(() => executor.takeScreenshot(request, { signal }))
    return await Promise.race([aborted.promise, capture])
  }
  finally {
    listener[Symbol.dispose]()
  }
}

function readPngDimensions(buffer: Buffer) {
  // The signature and the complete IHDR chunk occupy 33 bytes.
  if (buffer.length < 33)
    return {}

  if (!buffer.subarray(0, 8).equals(pngSignature)
    || buffer.readUInt32BE(8) !== 13
    || buffer.toString('latin1', 12, 16) !== 'IHDR') {
    return {}
  }

  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  }
}

function isJpegSofMarker(marker: number) {
  return (marker >= 0xC0 && marker <= 0xC3)
    || (marker >= 0xC5 && marker <= 0xC7)
    || (marker >= 0xC9 && marker <= 0xCB)
    || (marker >= 0xCD && marker <= 0xCF)
}

function hasJpegMarkers(buffer: Buffer) {
  return buffer.length >= 4
    && buffer[0] === 0xFF
    && buffer[1] === 0xD8
    && buffer[buffer.length - 2] === 0xFF
    && buffer[buffer.length - 1] === 0xD9
}

function readJpegDimensions(buffer: Buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xFF || buffer[1] !== 0xD8)
    return {}

  let offset = 2
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xFF)
      return {}
    while (offset < buffer.length && buffer[offset] === 0xFF)
      offset += 1
    if (offset >= buffer.length)
      return {}

    const marker = buffer[offset++]
    if (marker === 0xD9 || marker === 0xDA)
      return {}
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8))
      continue
    if (offset + 2 > buffer.length)
      return {}

    const segmentLength = buffer.readUInt16BE(offset)
    if (segmentLength < 2 || offset + segmentLength > buffer.length)
      return {}
    if (isJpegSofMarker(marker)) {
      if (segmentLength < 7)
        return {}
      return {
        height: buffer.readUInt16BE(offset + 3),
        width: buffer.readUInt16BE(offset + 5),
      }
    }
    offset += segmentLength
  }

  return {}
}

function readWebpDimensions(buffer: Buffer) {
  if (buffer.length < 16
    || buffer.toString('ascii', 0, 4) !== 'RIFF'
    || buffer.toString('ascii', 8, 12) !== 'WEBP') {
    return {}
  }

  const chunkType = buffer.toString('ascii', 12, 16)
  if (chunkType === 'VP8X' && buffer.length >= 30) {
    return {
      width: 1 + buffer.readUIntLE(24, 3),
      height: 1 + buffer.readUIntLE(27, 3),
    }
  }
  if (chunkType === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2F) {
    const b0 = buffer[21]
    const b1 = buffer[22]
    const b2 = buffer[23]
    const b3 = buffer[24]
    return {
      width: 1 + (b0 | ((b1 & 0x3F) << 8)),
      height: 1 + (((b1 & 0xC0) >> 6) | (b2 << 2) | ((b3 & 0x0F) << 10)),
    }
  }
  if (chunkType === 'VP8 '
    && buffer.length >= 30
    && buffer[23] === 0x9D
    && buffer[24] === 0x01
    && buffer[25] === 0x2A) {
    return {
      width: buffer.readUInt16LE(26) & 0x3FFF,
      height: buffer.readUInt16LE(28) & 0x3FFF,
    }
  }

  return {}
}

function readImageDimensions(buffer: Buffer, mimeType: ScreenshotMimeType) {
  switch (mimeType) {
    case 'image/jpeg':
      return readJpegDimensions(buffer)
    case 'image/webp':
      return readWebpDimensions(buffer)
    default:
      return readPngDimensions(buffer)
  }
}

/**
 * Checks PNG markers and dimensions for a non-placeholder capture. Image decoding stays unverified.
 */
export function hasPngHeaderAndEndChunk(screenshot: ScreenshotArtifact) {
  if (screenshot.placeholder === true || screenshot.mimeType !== 'image/png' || !screenshot.dataBase64)
    return false
  const buffer = Buffer.from(screenshot.dataBase64, 'base64')
  if (!buffer.subarray(-pngEndChunk.length).equals(pngEndChunk))
    return false

  const dimensions = readPngDimensions(buffer.subarray(0, -pngEndChunk.length))
  return (dimensions.width ?? 0) >= 2 && (dimensions.height ?? 0) >= 2
}

/** Checks container markers and dimensions for PNG, JPEG, or WebP captures. Image decoding stays unverified. */
export function hasValidScreenshotImage(screenshot: ScreenshotArtifact) {
  if (screenshot.placeholder === true || !screenshot.dataBase64)
    return false
  if (screenshot.mimeType === 'image/png')
    return hasPngHeaderAndEndChunk(screenshot)

  const buffer = Buffer.from(screenshot.dataBase64, 'base64')
  if (screenshot.mimeType === 'image/jpeg') {
    if (!hasJpegMarkers(buffer))
      return false
    const dimensions = readJpegDimensions(buffer)
    return (dimensions.width ?? 0) >= 2 && (dimensions.height ?? 0) >= 2
  }
  if (screenshot.mimeType === 'image/webp') {
    const dimensions = readWebpDimensions(buffer)
    return (dimensions.width ?? 0) >= 2 && (dimensions.height ?? 0) >= 2
  }
  return false
}

function screenshotExtension(mimeType: ScreenshotMimeType) {
  switch (mimeType) {
    case 'image/jpeg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    default:
      return 'png'
  }
}

function screenshotPath(screenshotsDir: string, label?: string, mimeType: ScreenshotMimeType = 'image/png') {
  return join(screenshotsDir, `${Date.now()}-${sanitizeFileSegment(label, 'desktop')}-${randomUUID()}.${screenshotExtension(mimeType)}`)
}

interface ScreenshotMetadata {
  mimeType?: ScreenshotMimeType
  publicUrl?: string
  note?: string
  executionTarget?: ExecutionTarget
  sourceWindowId?: string
}

interface ScreenshotOutput extends ScreenshotMetadata {
  label?: string
  screenshotsDir: string
}

function buildScreenshotArtifact(params: ScreenshotMetadata & {
  outputPath: string
  buffer: Buffer
  capturedAt: string
  placeholder?: boolean
}): ScreenshotArtifact {
  const mimeType = params.mimeType ?? 'image/png'
  const dimensions = readImageDimensions(params.buffer, mimeType)

  return {
    dataBase64: params.buffer.toString('base64'),
    mimeType,
    path: params.outputPath,
    publicUrl: params.publicUrl,
    observationRef: `screenshot:${basename(params.outputPath)}`,
    capturedAt: params.capturedAt,
    placeholder: params.placeholder ?? false,
    note: params.note,
    executionTargetMode: params.executionTarget?.mode,
    sourceHostName: params.executionTarget?.hostName,
    sourceDisplayId: params.executionTarget?.displayId,
    sourceWindowId: params.sourceWindowId,
    sourceSessionTag: params.executionTarget?.sessionTag,
    ...dimensions,
  }
}

async function persistScreenshotBuffer(params: ScreenshotOutput & {
  buffer: Buffer
  placeholder?: boolean
}): Promise<ScreenshotArtifact> {
  const mimeType = params.mimeType ?? 'image/png'
  const capturedAt = new Date().toISOString()
  const outputPath = screenshotPath(params.screenshotsDir, params.label, mimeType)
  await writeFile(outputPath, params.buffer)
  return buildScreenshotArtifact({ ...params, mimeType, outputPath, capturedAt })
}

/** Copies the AUV frame or decodes the X11 runner payload before the asynchronous write. */
export async function writeScreenshotArtifact(params: ScreenshotOutput & ({ data: Uint8Array } | { dataBase64: string })): Promise<ScreenshotArtifact> {
  const buffer = 'dataBase64' in params
    ? Buffer.from(params.dataBase64, 'base64')
    : Buffer.from(params.data)

  return await persistScreenshotBuffer({ ...params, buffer, placeholder: false })
}

export async function captureScreenshotArtifact(params: {
  label?: string
  screenshotsDir: string
  screenshotBinary: string
  timeoutMs: number
  executionTarget?: ExecutionTarget
}): Promise<ScreenshotArtifact> {
  const outputPath = screenshotPath(params.screenshotsDir, params.label)

  try {
    if (platform !== 'darwin') {
      throw new Error('real screenshots are only implemented for host-side macOS dry-run capture')
    }

    await runProcess(params.screenshotBinary, ['-x', outputPath], {
      timeoutMs: params.timeoutMs,
    })

    const buffer = await readFile(outputPath)
    return buildScreenshotArtifact({
      outputPath,
      buffer,
      capturedAt: new Date().toISOString(),
      executionTarget: params.executionTarget,
    })
  }
  catch (error) {
    const buffer = Buffer.from(placeholderPngBase64, 'base64')
    return await persistScreenshotBuffer({
      label: params.label,
      screenshotsDir: params.screenshotsDir,
      buffer,
      placeholder: true,
      note: errorMessageFromValue(error),
      executionTarget: params.executionTarget,
    })
  }
}
