import type { ExportFiles } from './types'

import { parseISO } from 'date-fns'

/** The file name of a path inside an archive. An export can sit in a root folder of any name. */
export function fileNameOf(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** Reads one file of an export as JSON. A file with broken JSON reads as `undefined`, so its source does not match. */
export async function readJson(files: ExportFiles, path: string): Promise<unknown> {
  try {
    return JSON.parse(await files.readText(path)) as unknown
  }
  catch {
    return undefined
  }
}

/**
 * Converts a time of an export to Unix milliseconds.
 *
 * @example
 * timeOf(1700000000.5) // seconds => 1700000000500
 * timeOf('2026-01-02T03:04:05Z') // => 1767323045000
 * timeOf(0) // => undefined
 */
export function timeOf(value: unknown): number | undefined {
  if (typeof value === 'number')
    return value > 0 && Number.isFinite(value) ? Math.round(value * 1000) : undefined
  if (typeof value !== 'string' || !value)
    return undefined
  const time = parseISO(value).getTime()
  return Number.isNaN(time) ? undefined : time
}
