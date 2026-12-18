import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fstatSync, readSync } from 'node:fs'
import { argv, execPath } from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { array, nullable, object, parse, string } from 'valibot'

/** The worker sees only read-only file descriptors. It cannot request a path, authorize a retry, or dispatch an export. */
export interface DrawingPair {
  source: number
  pdf: number
}

const observed = nullable(object({
  sourceId: string(),
  sourceDigest: string(),
  pdfId: string(),
  pdf: string(),
}))

/** Reject named files, oversized content and unstable reads before returning any bytes. */
function readPrivate(fd: number) {
  const stat = fstatSync(fd, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 0n || !stat.ino || stat.size <= 0n || stat.size > 512n * 1024n)
    throw new Error('Invalid drawing descriptor.')

  const bytes = Buffer.alloc(Number(stat.size))
  const length = readSync(fd, bytes, 0, bytes.length, 0)
  const after = fstatSync(fd, { bigint: true })
  if (length !== bytes.length || stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || after.nlink !== 0n)
    throw new Error('Drawing changed during readback.')

  return { id: `${stat.dev}:${stat.ino}`, bytes }
}

function observe(sourceFd: number) {
  try {
    const source = readPrivate(sourceFd)
    const pdf = readPrivate(sourceFd + 1)
    if (!readPrivate(sourceFd).bytes.equals(source.bytes))
      return null

    return {
      sourceId: source.id,
      sourceDigest: createHash('sha256').update(source.bytes).digest('hex'),
      pdfId: pdf.id,
      pdf: pdf.bytes.toString('base64'),
    }
  }
  catch {
    // One unavailable drawing does not erase evidence for the other drawings.
    return null
  }
}

/**
 * Each call waits for a new observer process to exit. Only the fixture owner retains the files between calls.
 *
 * Call stack:
 * readDrawings -> node --import tsx -> observe -> readPrivate
 */
export function readDrawings(pairs: readonly DrawingPair[]) {
  if (pairs.length < 1 || pairs.length > 3)
    throw new Error('Expected one to three drawing pairs.')

  const descriptors = pairs.flatMap(pair => [pair.source, pair.pdf])
  const child = spawnSync(execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(import.meta.url), String(pairs.length)], {
    stdio: ['ignore', 'pipe', 'pipe', ...descriptors],
    timeout: 15000,
    maxBuffer: 3 * 1024 * 1024,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (child.status !== 0 || child.error)
    throw new Error('Drawing observer did not complete.')

  const result = parse(array(observed), JSON.parse(child.stdout))
  if (result.length !== pairs.length)
    throw new Error('Incomplete drawing observations.')

  return result
}

if (argv[1] && pathToFileURL(argv[1]).href === import.meta.url) {
  if (argv.length !== 3 || !/^[123]$/.test(argv[2]))
    throw new Error('Invalid observer request.')

  // Node reserves descriptors 0, 1 and 2 for standard streams.
  console.info(JSON.stringify(Array.from({ length: Number(argv[2]) }, (_, index) => observe(3 + 2 * index))))
}
