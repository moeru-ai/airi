import type { FileHandle } from 'node:fs/promises'

import type { DrawingSheet } from '../contracts/drawing-export-session'
import type { ObservedArtifact, ReadbackSlot } from '../contracts/task-recovery-readback'

import process, { argv } from 'node:process'

import { deepEqual, ok } from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'

import { chromium } from 'playwright'

import { buildTraceContracts } from '../contracts/agent-execution'
import { drawingSource, sheets } from '../contracts/drawing-export-session'
import { releaseDrawings, reserveDrawings } from '../contracts/private-drawing-files'
import { TaskRecoveryController } from '../contracts/task-recovery-readback'
import { readDrawings } from './read-pdf-drawings'

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function identity(file: FileHandle) {
  const { dev, ino } = await file.stat({ bigint: true })
  return `${dev}:${ino}`
}

async function printDrawings() {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ offline: true, javaScriptEnabled: false, serviceWorkers: 'block' })
    const drawings = []
    for (const sheet of sheets) {
      const source = drawingSource(sheet)
      await page.setContent(`<!doctype html>
        <title>Drawing ${sheet}</title>
        <style>
          body { margin: 0; }
          svg { display: block; width: 100%; height: 100vh; }
        </style>
        ${source.toString()}`)
      const pdf = await page.pdf({ format: 'A4', landscape: true, printBackground: true })
      ok(pdf.subarray(0, 5).equals(Buffer.from('%PDF-')) && pdf.subarray(-32).includes('%%EOF'))
      drawings.push({ sheet, source, pdf })
    }
    return drawings
  }
  finally {
    await browser.close()
  }
}

async function write(file: FileHandle, bytes: Buffer) {
  const { bytesWritten } = await file.write(bytes, 0, bytes.length, 0)
  if (bytesWritten !== bytes.length)
    throw new Error('Incomplete drawing write.')
}

/**
 * Print offline drawings once. Restart only the readback process, not the application that owns the files and delivery records.
 * The comparison covers the bytes Chromium produced. It does not assess the visual accuracy of a drawing.
 *
 * Call stack:
 * runPdfRecovery -> printDrawings -> Chromium PDF
 *   -> reserveDrawings -> write
 *   -> inspect -> readDrawings -> TaskRecoveryController.verify
 */
async function runPdfRecovery() {
  const drawings = await printDrawings()
  const taskId = randomUUID()
  const observations = new Map<ReadbackSlot, ObservedArtifact>()
  const task = new TaskRecoveryController(drawings.map(({ sheet, source, pdf }) => ({
    taskId,
    stepId: sheet,
    contracts: buildTraceContracts({
      event: 'executed',
      toolName: 'computer_act',
      action: { kind: 'click', input: { x: 10, y: 20 } },
      requiresApproval: true,
      backendResult: { performed: true },
    }),
    expected: { objectId: `drawing-${sheet}`, version: digest(source), check: 'content_digest', sha256: digest(pdf) },
  })), async slot => observations.get(slot))

  const readers = new Map<string, FileHandle>()
  const writers = await reserveDrawings(drawings.flatMap(({ sheet }) => [sheet, `${sheet}.pdf`]), readers)
  const published = new Map<DrawingSheet, { slot: ReadbackSlot, sourceId: string, pdfId: string }>()
  let writes = 0

  async function inspect(available: readonly DrawingSheet[]) {
    observations.clear()
    const records = readDrawings(available.map(sheet => ({
      source: readers.get(sheet)!.fd,
      pdf: readers.get(`${sheet}.pdf`)!.fd,
    })))
    for (const [index, record] of records.entries()) {
      const saved = published.get(available[index])
      if (!saved || !record || record.sourceId !== saved.sourceId || record.pdfId !== saved.pdfId)
        continue

      const { slot } = saved
      if (record.sourceDigest !== slot.version) {
        task.invalidate([slot.stepId])
        continue
      }
      observations.set(slot, { ...slot, slot, bytes: Buffer.from(record.pdf, 'base64') })
    }

    // A previous worker's result never fills a missing record from this worker.
    for (const sheet of sheets)
      await task.verify(sheet)

    return { pdfWrites: writes, pdfReads: records.filter(Boolean).length, steps: task.snapshot() }
  }

  try {
    for (const { sheet, source, pdf } of drawings) {
      const slot = task.slotFor(sheet)
      ok(slot)
      const input = writers.get(sheet)!
      const output = writers.get(`${sheet}.pdf`)!
      await write(input, source)
      writes++
      await write(output, pdf)
      published.set(sheet, { slot, sourceId: await identity(input), pdfId: await identity(output) })
      await output.close()
      writers.delete(`${sheet}.pdf`)
    }

    const beforeRestart = await inspect(['a', 'b'])
    const afterRestart = await inspect(sheets)
    // Keep the same file and byte count. The observer must detect the edit without a UI invalidation event.
    const edited = Buffer.from(drawingSource('c').toString().replace('V24', 'V26'))
    await write(writers.get('c')!, edited)
    const afterEdit = await inspect(sheets)
    deepEqual(beforeRestart.steps.map(step => step.result), ['verified', 'verified', 'unknown'])
    deepEqual(afterRestart.steps.map(step => step.result), ['verified', 'verified', 'verified'])
    deepEqual(afterEdit.steps.map(step => step.result), ['verified', 'verified', 'unknown'])
    deepEqual(afterEdit.steps.map(step => step.freshness), ['unchanged', 'unchanged', 'changed'])
    return {
      fixture: 'isolated-chromium-pdf',
      restartScope: 'readback-process',
      pdfSizes: drawings.map(({ pdf }) => pdf.length),
      beforeRestart,
      afterRestart,
      afterEdit,
    }
  }
  finally {
    task.close()
    await Promise.all([releaseDrawings(writers), releaseDrawings(readers)])
  }
}

if (argv.length !== 2)
  throw new Error('This demo accepts no paths or options.')

runPdfRecovery().then(result => console.info(JSON.stringify(result, null, 2))).catch((error) => {
  process.exitCode = 1
  console.error(error)
})
