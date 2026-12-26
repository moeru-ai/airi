import type { FileHandle } from 'node:fs/promises'

import type { AgentExecutionContracts, ExecutionContract } from './agent-execution'
import type { ObservedArtifact, ReadbackSlot } from './task-recovery-readback'

import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'

import { releaseDrawings, reserveDrawings } from './private-drawing-files'
import { TaskRecoveryController } from './task-recovery-readback'

export const sheets = ['a', 'b', 'c'] as const
export type DrawingSheet = typeof sheets[number]

type Deliveries = Readonly<Partial<Record<DrawingSheet, AgentExecutionContracts>>>
type Handles = Map<DrawingSheet, FileHandle>

const attempted = new WeakSet<ExecutionContract>()
const drawings = {
  a: { path: 'M8 8H56V40H8Z', sha256: '787ca1bba13e867eaf1e60b47e041b90b1e6674fa414be4b982c111cacbc367b' },
  b: { path: 'M8 40L32 8L56 40Z', sha256: '457a8eadbd06ad3d30b14372791324e5f2594c56cd51610f39f43556afcce704' },
  c: { path: 'M8 8H56V24H32V40H8Z', sha256: '46081f2cbf2d3325c5512565123a7075f9084a801bf16f9257f237c2923c237d' },
}

export function drawingSource(sheet: DrawingSheet) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 48"><path d="${drawings[sheet].path}"/></svg>`)
}

interface PublishedDrawing extends ReadbackSlot {
  stepId: DrawingSheet
  slot: ReadbackSlot
  length: number
}

class DrawingExportSession {
  readonly #deliveries: Deliveries
  readonly #task: TaskRecoveryController
  readonly #files: Handles
  readonly #published = new Map<ReadbackSlot, PublishedDrawing>()
  readonly #counts = { writeAttempts: 0, published: 0, reads: 0, readSuccesses: 0 }
  readonly #digests: Partial<Record<DrawingSheet, string>> = {}
  #connected = true
  #epoch = 0
  #closing?: Promise<void>

  constructor(deliveries: Deliveries, files: Handles) {
    this.#files = files
    this.#deliveries = deliveries
    const taskId = randomUUID()
    this.#task = new TaskRecoveryController(sheets.map(stepId => ({
      taskId,
      stepId,
      get contracts() { return deliveries[stepId] },
      expected: { objectId: `drawing-${stepId}`, version: 'r1', check: 'content_digest', sha256: drawings[stepId].sha256 },
    })), slot => this.#observe(slot))
  }

  /** Only the isolated application publishes. Verification never calls this method. */
  async publish(sheet: DrawingSheet) {
    const slot = this.#task.slotFor(sheet)
    const file = this.#files.get(sheet)
    const execution = this.#deliveries[sheet]?.execution
    if (!this.#connected || !slot || !file || !execution || attempted.has(execution))
      return false

    // Spend the attempt before the first await, including failed or interrupted writes.
    attempted.add(execution)
    const epoch = this.#epoch
    const bytes = drawingSource(sheet)
    this.#counts.writeAttempts++
    try {
      const { bytesWritten } = await file.write(bytes, 0, bytes.length, 0)
      if (bytesWritten !== bytes.length || epoch !== this.#epoch || this.#task.slotFor(sheet) !== slot)
        return false

      this.#published.set(slot, {
        slot,
        taskId: slot.taskId,
        stepId: sheet,
        executionId: execution.executionId,
        objectId: `drawing-${sheet}`,
        version: 'r1',
        length: bytesWritten,
      })
      this.#counts.published++
      return true
    }
    catch {
      return false
    }
  }

  async #observe(slot: ReadbackSlot): Promise<ObservedArtifact | undefined> {
    const record = this.#published.get(slot)
    if (!record || !this.#connected)
      return

    const file = this.#files.get(record.stepId)
    if (!file)
      return

    const epoch = this.#epoch
    const state = await file.stat()
    if (!state.isFile() || state.nlink !== 0 || state.size !== record.length || epoch !== this.#epoch || this.#task.slotFor(record.stepId) !== slot)
      return

    // The size comes from the fixed SVG write, never a file or model-supplied length.
    const bytes = Buffer.alloc(record.length)
    this.#counts.reads++
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== bytes.length || epoch !== this.#epoch || this.#task.slotFor(record.stepId) !== slot)
      return

    this.#counts.readSuccesses++
    this.#digests[record.stepId] = createHash('sha256').update(bytes).digest('hex')
    return { ...record, bytes }
  }

  snapshot() {
    return this.#task.snapshot()
  }

  verify(sheet: DrawingSheet) {
    return this.#task.verify(sheet)
  }

  /** Historical I/O counters and digests, not current proof or authorization. */
  metrics() {
    return { ...this.#counts, digests: { ...this.#digests } }
  }

  setConnected(connected: boolean) {
    if (!this.#closing && connected !== this.#connected) {
      this.#epoch++
      this.#connected = connected
    }
  }

  edit(sheet: DrawingSheet) {
    this.#task.invalidate([sheet])
  }

  close() {
    this.#task.close()
    this.#published.clear()
    this.setConnected(false)
    this.#closing ??= releaseDrawings(this.#files)
    return this.#closing
  }
}

/** Internal demo only. The trusted harness supplies simulated deliveries, never renderer or MCP input. */
export async function createDrawingExportSession(deliveries: Deliveries) {
  const files = await reserveDrawings(sheets)
  try {
    return new DrawingExportSession(deliveries, files)
  }
  catch (error) {
    await releaseDrawings(files)
    throw error
  }
}
