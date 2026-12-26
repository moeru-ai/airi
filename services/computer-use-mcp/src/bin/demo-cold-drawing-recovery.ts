import type { FileHandle } from 'node:fs/promises'

import process, { argv, execPath } from 'node:process'

import { deepEqual, equal } from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fstatSync, readSync, writeSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { drawingSource, sheets } from '../contracts/drawing-export-session'
import { releaseDrawings, reserveDrawings } from '../contracts/private-drawing-files'

const checkpoint = Buffer.from('airi-cold-drawing-fixture/1\n')
const slots = ['checkpoint', ...sheets.flatMap(sheet => [sheet, `${sheet}.svg`])]
const firstDescriptor = 3

/** The reader receives only a fixed-length file. A missing or changing file supplies no evidence. */
function readSlot(fd: number, expected: Buffer) {
  const before = fstatSync(fd, { bigint: true })
  if (!before.isFile() || before.nlink !== 0n || before.size !== BigInt(expected.length))
    return undefined
  const bytes = Buffer.alloc(expected.length)
  if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length)
    return undefined
  const after = fstatSync(fd, { bigint: true })
  if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.nlink !== 0n)
    return undefined
  return bytes.equals(expected)
}

function writeEmptySlot(fd: number, bytes: Buffer) {
  const stat = fstatSync(fd, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 0n || stat.size !== 0n)
    throw new Error('The fixture slot is not private and empty.')
  equal(writeSync(fd, bytes, 0, bytes.length, 0), bytes.length)
}

function publish() {
  for (const [index, sheet] of sheets.entries()) {
    const bytes = drawingSource(sheet)
    for (const fd of [firstDescriptor + 1 + index * 2, firstDescriptor + 2 + index * 2])
      writeEmptySlot(fd, bytes)
  }
  // The checkpoint identifies the fixture. It contains no approvals, action records or precomputed results.
  writeEmptySlot(firstDescriptor, checkpoint)
  return { pid: process.pid, instanceId: randomUUID(), exports: sheets.length }
}

function inspect() {
  const metadataMatches = readSlot(firstDescriptor, checkpoint) === true
  let artifactReads = 0
  const steps = sheets.map((sheet, index) => {
    if (!metadataMatches)
      return { sheet, state: 'unknown' }
    const sourceFd = firstDescriptor + 1 + index * 2
    const expected = drawingSource(sheet)
    const source = readSlot(sourceFd, expected)
    if (source === undefined)
      return { sheet, state: 'unknown' }
    if (!source)
      return { sheet, state: 'source_changed' }
    artifactReads++
    const artifact = readSlot(sourceFd + 1, expected)
    if (readSlot(sourceFd, expected) !== true)
      return { sheet, state: 'unknown' }
    const state = artifact === undefined ? 'unknown' : artifact ? 'verified' : 'content_mismatch'
    return { sheet, state }
  })
  return { pid: process.pid, instanceId: randomUUID(), metadataMatches, artifactReads, exports: 0, steps }
}

function launch<T>(mode: 'fixture:publish' | 'fixture:inspect', files: ReadonlyMap<string, FileHandle>): T {
  const descriptors = slots.map((slot) => {
    const handle = files.get(slot)
    if (!handle)
      throw new Error('A fixture slot is missing.')
    return handle.fd
  })
  const child = spawnSync(execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(import.meta.url), mode], {
    stdio: ['ignore', 'pipe', 'pipe', ...descriptors],
    timeout: 15000,
    maxBuffer: 32 * 1024,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (child.status !== 0 || child.error)
    throw new Error('The isolated drawing process did not exit successfully.')
  return JSON.parse(child.stdout) as T
}

async function replaceFixtureBytes(files: ReadonlyMap<string, FileHandle>, slot: string, bytes: Buffer) {
  const handle = files.get(slot)
  if (!handle)
    throw new Error('The fixture mutation has no slot.')
  const { bytesWritten } = await handle.write(bytes, 0, bytes.length, 0)
  equal(bytesWritten, bytes.length)
}

/**
 * Publish in one process and verify in fresh processes using only inherited read-only fixture slots.
 * The orchestrator keeps file handles alive, not the publisher's runtime state.
 *
 * Call stack:
 * runColdRestartDemo
 *   -> reserveDrawings -> launch publisher -> publish -> writeSync
 *   -> launch readback -> inspect -> readSlot
 */
export async function runColdRestartDemo() {
  const readers = new Map<string, FileHandle>()
  const writers = await reserveDrawings(slots, readers)
  try {
    const before = launch<ReturnType<typeof publish>>('fixture:publish', writers)
    const read = () => launch<ReturnType<typeof inspect>>('fixture:inspect', readers)
    const after = read()
    const edited = Buffer.from(drawingSource('c').toString().replace('V24', 'V26'))
    await replaceFixtureBytes(writers, 'c', edited)
    const sourceChanged = read()
    await replaceFixtureBytes(writers, 'c', drawingSource('c'))
    const damaged = Buffer.from(drawingSource('c'))
    damaged[0] = 0
    await replaceFixtureBytes(writers, 'c.svg', damaged)
    const contentChanged = read()
    await replaceFixtureBytes(writers, 'c.svg', drawingSource('c'))
    const malformed = Buffer.from(checkpoint)
    malformed[0] = 0
    await replaceFixtureBytes(writers, 'checkpoint', malformed)
    const badCheckpoint = read()
    const staleMetadata = Buffer.from('airi-cold-drawing-fixture/0\n')
    await replaceFixtureBytes(writers, 'checkpoint', staleMetadata)
    const staleCheckpoint = read()

    const variants = [after, sourceChanged, contentChanged, badCheckpoint, staleCheckpoint]
    equal(new Set([before, ...variants].map(frame => frame.instanceId)).size, 6)
    equal(before.exports, 3)
    deepEqual(variants.map(frame => frame.exports), [0, 0, 0, 0, 0])
    deepEqual(variants.map(frame => frame.artifactReads), [3, 2, 3, 0, 0])
    deepEqual(variants.map(frame => frame.steps.map(step => step.state)), [
      ['verified', 'verified', 'verified'],
      ['verified', 'verified', 'source_changed'],
      ['verified', 'verified', 'content_mismatch'],
      ['unknown', 'unknown', 'unknown'],
      ['unknown', 'unknown', 'unknown'],
    ])
    return { fixture: 'isolated-drawing-app', restartScope: 'publisher-process', before, after, sourceChanged, contentChanged, badCheckpoint, staleCheckpoint }
  }
  finally {
    await Promise.all([releaseDrawings(writers), releaseDrawings(readers)])
  }
}

if (argv[1] && pathToFileURL(argv[1]).href === import.meta.url) {
  if (argv.length === 3 && argv[2] === 'fixture:publish') {
    console.info(JSON.stringify(publish()))
  }
  else if (argv.length === 3 && argv[2] === 'fixture:inspect') {
    console.info(JSON.stringify(inspect()))
  }
  else if (argv.length === 2) {
    runColdRestartDemo().then(result => console.info(JSON.stringify(result, null, 2))).catch((error) => {
      process.exitCode = 1
      console.error(error)
    })
  }
  else {
    throw new Error('This demo accepts no file paths or options.')
  }
}
