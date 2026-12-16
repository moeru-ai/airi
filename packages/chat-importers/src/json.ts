import type { ExportFiles } from './types'

import { parseISO } from 'date-fns'

/** The file name of a path inside an archive. An export can sit in a root folder of any name. */
export function fileNameOf(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}

/**
 * Paths whose file name matches `namePattern`. When none match and the caller passed a single `.json` file,
 * that file is returned so a renamed unpacked export still works.
 */
export function candidateJsonPaths(files: ExportFiles, namePattern: RegExp): string[] {
  const matched = files.paths.filter(path => namePattern.test(fileNameOf(path))).sort()
  if (matched.length > 0)
    return matched
  if (files.paths.length === 1 && fileNameOf(files.paths[0]).toLowerCase().endsWith('.json'))
    return [files.paths[0]]
  return []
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

/** Positive timestamps at or above 1e12 are already in milliseconds; smaller values are in seconds. */
const millisecondsThreshold = 1e12

function numericTimeOf(value: number): number | undefined {
  if (!Number.isFinite(value) || value <= 0)
    return undefined
  return value >= millisecondsThreshold ? Math.round(value) : Math.round(value * 1000)
}

/**
 * Converts a time of an export to Unix milliseconds.
 *
 * @example
 * timeOf(1700000000.5) // seconds => 1700000000500
 * timeOf(1700000000500) // milliseconds => 1700000000500
 * timeOf('2026-01-02T03:04:05Z') // => 1767323045000
 * timeOf(0) // => undefined
 */
export function timeOf(value: unknown): number | undefined {
  if (typeof value === 'number')
    return numericTimeOf(value)
  if (typeof value !== 'string')
    return undefined
  const trimmed = value.trim()
  if (!trimmed)
    return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed))
    return numericTimeOf(Number(trimmed))
  const time = parseISO(trimmed).getTime()
  return Number.isNaN(time) ? undefined : time
}
