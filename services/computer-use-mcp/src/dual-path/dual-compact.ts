import type { AppliedSummarySnapshot, TaskScope } from './types'

import { createHash } from 'node:crypto'

import { errorMessageFrom } from '@moeru/std'

function hashPrefixItems(prefixItems: string[]): string {
  return createHash('sha256').update(JSON.stringify(prefixItems)).digest('hex')
}

interface ExpectedKey {
  task: string
  generation: number
  intentRevision: number
  preferenceRevision: number
  prefixHash?: string
}

interface InFlightJob {
  jobId: number
  controller: AbortController
  task: string
  generation: number
  intentRevision: number
  preferenceRevision: number
  prefixHash: string
  aborted: boolean
}

export class DualLineCompactor {
  private readonly summarizer: (prefixItems: string[], signal: AbortSignal) => Promise<string>
  private readonly onEvent?: (event: string, detail?: Record<string, unknown>) => void

  private appliedSummary?: AppliedSummarySnapshot
  private inFlight?: InFlightJob
  private activePromises = new Set<Promise<void>>()
  private jobCounter = 0
  private expected: ExpectedKey | undefined

  private stats = {
    scheduled: 0,
    applied: 0,
    discarded: 0,
    aborted: 0,
  }

  constructor(
    summarizer: (prefixItems: string[], signal: AbortSignal) => Promise<string>,
    options?: { onEvent?: (event: string, detail?: Record<string, unknown>) => void },
  ) {
    this.summarizer = summarizer
    this.onEvent = options?.onEvent
  }

  schedule(params: {
    scope: TaskScope
    intentRevision: number
    preferenceRevision?: number
    prefixItems: string[]
    coveredThroughSeq: number
  }): void {
    const preferenceRevision = params.preferenceRevision ?? 0
    const prefixHash = hashPrefixItems(params.prefixItems)

    if (this.inFlight && !this.inFlight.aborted) {
      this.inFlight.aborted = true
      this.inFlight.controller.abort()
      this.stats.aborted += 1
      this.emit('aborted', {
        reason: 'superseded_by_new_schedule',
        jobId: this.inFlight.jobId,
      })
    }

    this.expected = {
      task: params.scope.task,
      generation: params.scope.generation,
      intentRevision: params.intentRevision,
      preferenceRevision,
      prefixHash,
    }

    this.jobCounter += 1
    const jobId = this.jobCounter
    const controller = new AbortController()
    const job: InFlightJob = {
      jobId,
      controller,
      task: params.scope.task,
      generation: params.scope.generation,
      intentRevision: params.intentRevision,
      preferenceRevision,
      prefixHash,
      aborted: false,
    }
    this.inFlight = job
    this.stats.scheduled += 1
    this.emit('scheduled', {
      jobId,
      task: job.task,
      generation: job.generation,
      intentRevision: job.intentRevision,
      preferenceRevision: job.preferenceRevision,
      prefixHash,
      coveredThroughSeq: params.coveredThroughSeq,
    })

    const itemsCopy = [...params.prefixItems]
    const taskPromise = this.runJob(job, itemsCopy, params.coveredThroughSeq)
    this.activePromises.add(taskPromise)
    void taskPromise.finally(() => {
      this.activePromises.delete(taskPromise)
    })
  }

  onIntentOrPrefixChanged(params: {
    scope: TaskScope
    intentRevision: number
    preferenceRevision?: number
    currentPrefixItems?: string[]
  }): void {
    const preferenceRevision = params.preferenceRevision ?? 0
    const currentPrefixHash = params.currentPrefixItems !== undefined
      ? hashPrefixItems(params.currentPrefixItems)
      : undefined

    this.expected = {
      task: params.scope.task,
      generation: params.scope.generation,
      intentRevision: params.intentRevision,
      preferenceRevision,
      prefixHash: currentPrefixHash,
    }

    if (this.inFlight && !this.inFlight.aborted && !this.matchesExpected(this.inFlight, this.expected)) {
      this.inFlight.aborted = true
      this.inFlight.controller.abort()
      this.stats.aborted += 1
      this.emit('aborted', {
        reason: this.inFlight.preferenceRevision !== preferenceRevision
          ? 'preference_revision_changed'
          : 'intent_or_prefix_changed',
        jobId: this.inFlight.jobId,
        intentRevision: params.intentRevision,
        preferenceRevision,
      })
    }

    if (this.appliedSummary && !this.matchesExpected(this.appliedSummary, this.expected)) {
      const evicted = this.appliedSummary
      this.appliedSummary = undefined
      this.emit('evicted', {
        task: evicted.task,
        generation: evicted.generation,
        intentRevision: evicted.intentRevision,
        preferenceRevision: evicted.preferenceRevision,
        prefixHash: evicted.prefixHash,
      })
    }
  }

  getAppliedSummary(params: {
    scope: TaskScope
    intentRevision: number
    preferenceRevision?: number
  }): AppliedSummarySnapshot | undefined {
    if (!this.appliedSummary) {
      return undefined
    }
    const preferenceRevision = params.preferenceRevision ?? 0
    if (
      this.appliedSummary.task !== params.scope.task
      || this.appliedSummary.generation !== params.scope.generation
      || this.appliedSummary.intentRevision !== params.intentRevision
      || this.appliedSummary.preferenceRevision !== preferenceRevision
    ) {
      return undefined
    }
    return { ...this.appliedSummary }
  }

  async flushForTest(): Promise<void> {
    while (this.activePromises.size > 0) {
      await Promise.allSettled(this.activePromises)
    }
  }

  getStats(): { scheduled: number, applied: number, discarded: number, aborted: number } {
    return { ...this.stats }
  }

  private async runJob(
    job: InFlightJob,
    prefixItems: string[],
    coveredThroughSeq: number,
  ): Promise<void> {
    try {
      const text = await this.summarizer(prefixItems, job.controller.signal)

      if (
        job.aborted
        || job.controller.signal.aborted
        || this.inFlight?.jobId !== job.jobId
        || !this.expected
        || !this.matchesExpected(job, this.expected)
      ) {
        this.stats.discarded += 1
        this.emit('discarded', {
          jobId: job.jobId,
          reason: job.aborted || job.controller.signal.aborted ? 'aborted_before_completion' : 'state_drifted',
        })
        return
      }

      this.appliedSummary = {
        text,
        coveredThroughSeq,
        prefixHash: job.prefixHash,
        intentRevision: job.intentRevision,
        preferenceRevision: job.preferenceRevision,
        generation: job.generation,
        task: job.task,
        appliedAt: new Date().toISOString(),
      }
      this.stats.applied += 1
      this.emit('applied', {
        jobId: job.jobId,
        coveredThroughSeq,
        intentRevision: job.intentRevision,
        preferenceRevision: job.preferenceRevision,
        prefixHash: job.prefixHash,
      })
    }
    catch (error) {
      if (job.aborted || job.controller.signal.aborted) {
        return
      }
      this.stats.discarded += 1
      this.emit('error', {
        jobId: job.jobId,
        message: errorMessageFrom(error) ?? String(error),
      })
    }
    finally {
      if (this.inFlight?.jobId === job.jobId) {
        this.inFlight = undefined
      }
    }
  }

  private matchesExpected(
    candidate: {
      task: string
      generation: number
      intentRevision: number
      preferenceRevision: number
      prefixHash: string
    },
    expected: ExpectedKey,
  ): boolean {
    if (
      candidate.task !== expected.task
      || candidate.generation !== expected.generation
      || candidate.intentRevision !== expected.intentRevision
      || candidate.preferenceRevision !== expected.preferenceRevision
    ) {
      return false
    }
    if (expected.prefixHash !== undefined && candidate.prefixHash !== expected.prefixHash) {
      return false
    }
    return true
  }

  private emit(event: string, detail?: Record<string, unknown>): void {
    this.onEvent?.(event, detail)
  }
}
