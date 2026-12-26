import type { ComputerUseConfig, DesktopExecutor, ExecutionTarget, ScreenshotArtifact, ScreenshotRequest } from '../types'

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

function screenshotPath(screenshotsDir: string, label?: string) {
  return join(screenshotsDir, `${Date.now()}-${sanitizeFileSegment(label, 'desktop')}-${randomUUID()}.png`)
}

interface ScreenshotMetadata {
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
  const dimensions = readPngDimensions(params.buffer)

  return {
    dataBase64: params.buffer.toString('base64'),
    mimeType: 'image/png',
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
  const capturedAt = new Date().toISOString()
  const outputPath = screenshotPath(params.screenshotsDir, params.label)
  await writeFile(outputPath, params.buffer)
  return buildScreenshotArtifact({ ...params, outputPath, capturedAt })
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
