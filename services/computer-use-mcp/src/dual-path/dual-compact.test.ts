import type { TaskScope } from './types'

import { describe, expect, it } from 'vitest'

import { DualLineCompactor } from './dual-compact'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const SCOPE_A: TaskScope = {
  project: 'airi-mcp',
  session: 'sess-1',
  generation: 1,
  task: 'task-a',
}

describe('dualLineCompactor', () => {
  it('applies background summary when scope, intentRevision, and prefixHash remain unchanged', async () => {
    const events: string[] = []
    const compactor = new DualLineCompactor(
      async items => `Summary of ${items.length} items`,
      { onEvent: event => events.push(event) },
    )

    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      prefixItems: ['step 1', 'step 2'],
      coveredThroughSeq: 2,
    })

    // Non-blocking before flush
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })).toBeUndefined()

    await compactor.flushForTest()

    const applied = compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })
    expect(applied).toBeDefined()
    expect(applied?.text).toBe('Summary of 2 items')
    expect(applied?.coveredThroughSeq).toBe(2)
    expect(applied?.intentRevision).toBe(1)
    expect(applied?.task).toBe('task-a')
    expect(applied?.generation).toBe(1)
    expect(compactor.getStats()).toEqual({
      scheduled: 1,
      applied: 1,
      discarded: 0,
      aborted: 0,
    })
    expect(events).toEqual(['scheduled', 'applied'])
  })

  it('discards late background summary when intentRevision drifts', async () => {
    const d = deferred<string>()
    let observedAborted = false

    const compactor = new DualLineCompactor(async (_items, signal) => {
      signal.addEventListener('abort', () => {
        observedAborted = true
      })
      return d.promise
    })

    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      prefixItems: ['step 1'],
      coveredThroughSeq: 1,
    })

    // Intent revision bumps before background summarizer resolves
    compactor.onIntentOrPrefixChanged({
      scope: SCOPE_A,
      intentRevision: 2,
      currentPrefixItems: ['step 1'],
    })
    expect(observedAborted).toBe(true)

    // Even if summarizer ignores abort and resolves late, result must be discarded
    d.resolve('stale summary')
    await compactor.flushForTest()

    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })).toBeUndefined()
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 2 })).toBeUndefined()
    expect(compactor.getStats()).toEqual({
      scheduled: 1,
      applied: 0,
      discarded: 1,
      aborted: 1,
    })
  })

  it('discards late background summary when prefixHash or task drifts', async () => {
    const d1 = deferred<string>()
    const d2 = deferred<string>()
    let callCount = 0

    const compactor = new DualLineCompactor(async () => {
      callCount += 1
      return callCount === 1 ? d1.promise : d2.promise
    })

    // Case 1: prefixHash drift
    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      prefixItems: ['step 1'],
      coveredThroughSeq: 1,
    })
    compactor.onIntentOrPrefixChanged({
      scope: SCOPE_A,
      intentRevision: 1,
      currentPrefixItems: ['step 1', 'corrected step 2'],
    })
    d1.resolve('stale prefix summary')
    await compactor.flushForTest()
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })).toBeUndefined()

    // Case 2: task drift
    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      prefixItems: ['step 1', 'corrected step 2'],
      coveredThroughSeq: 2,
    })
    const scopeB: TaskScope = { ...SCOPE_A, task: 'task-b' }
    compactor.onIntentOrPrefixChanged({
      scope: scopeB,
      intentRevision: 1,
      currentPrefixItems: ['step 1', 'corrected step 2'],
    })
    d2.resolve('stale task summary')
    await compactor.flushForTest()

    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })).toBeUndefined()
    expect(compactor.getAppliedSummary({ scope: scopeB, intentRevision: 1 })).toBeUndefined()
    expect(compactor.getStats().applied).toBe(0)
    expect(compactor.getStats().discarded).toBe(2)
  })

  it('immediately evicts an already-applied summary on revocation or prefix correction', async () => {
    const events: string[] = []
    const compactor = new DualLineCompactor(
      async items => `Applied: ${items.join(', ')}`,
      { onEvent: event => events.push(event) },
    )

    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      prefixItems: ['draft A'],
      coveredThroughSeq: 1,
    })
    await compactor.flushForTest()

    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })?.text).toBe('Applied: draft A')

    // Revoke intent (intentRevision increments to 2) -> immediate eviction
    compactor.onIntentOrPrefixChanged({
      scope: SCOPE_A,
      intentRevision: 2,
    })

    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })).toBeUndefined()
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 2 })).toBeUndefined()
    expect(events).toContain('evicted')
  })

  it('aborts superseded in-flight summarizer cleanly without unhandled rejections', async () => {
    const first = deferred<string>()
    const second = deferred<string>()
    let run = 0

    const compactor = new DualLineCompactor(async (_items, signal) => {
      run += 1
      if (run === 1) {
        signal.addEventListener('abort', () => {
          first.reject(new Error('AbortError'))
        })
        return first.promise
      }
      return second.promise
    })

    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      prefixItems: ['a'],
      coveredThroughSeq: 1,
    })
    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      prefixItems: ['a', 'b'],
      coveredThroughSeq: 2,
    })

    second.resolve('Fresh summary')
    await compactor.flushForTest()

    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })?.text).toBe('Fresh summary')
    expect(compactor.getStats()).toEqual({
      scheduled: 2,
      applied: 1,
      discarded: 0,
      aborted: 1,
    })
  })

  it('evicts applied summary when generation drifts and handles summarizer rejection safely', async () => {
    const compactor = new DualLineCompactor(async (items) => {
      if (items[0] === 'boom') {
        throw new Error('summarizer failed')
      }
      return `ok: ${items.join(',')}`
    })

    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      prefixItems: ['ok-item'],
      coveredThroughSeq: 1,
    })
    await compactor.flushForTest()
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })?.text).toBe('ok: ok-item')

    const gen2Scope: TaskScope = { ...SCOPE_A, generation: 2 }
    compactor.onIntentOrPrefixChanged({
      scope: gen2Scope,
      intentRevision: 1,
      currentPrefixItems: ['ok-item'],
    })
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1 })).toBeUndefined()

    compactor.schedule({
      scope: gen2Scope,
      intentRevision: 1,
      prefixItems: ['boom'],
      coveredThroughSeq: 2,
    })
    await compactor.flushForTest()
    expect(compactor.getAppliedSummary({ scope: gen2Scope, intentRevision: 1 })).toBeUndefined()
    expect(compactor.getStats().discarded).toBe(1)
  })

  it('aborts in-flight compaction and evicts applied summary when preferenceRevision increments', async () => {
    const events: string[] = []
    const d = deferred<string>()
    let observedAborted = false

    const compactor = new DualLineCompactor(
      async (items, signal) => {
        if (items[0] === 'slow') {
          signal.addEventListener('abort', () => {
            observedAborted = true
          })
          return d.promise
        }
        return `Summary: ${items.join(',')}`
      },
      { onEvent: event => events.push(event) },
    )

    // First verify applied summary eviction on preferenceRevision increment
    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      preferenceRevision: 1,
      prefixItems: ['pref-1-step'],
      coveredThroughSeq: 1,
    })
    await compactor.flushForTest()

    const applied = compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1, preferenceRevision: 1 })
    expect(applied?.text).toBe('Summary: pref-1-step')
    expect(applied?.preferenceRevision).toBe(1)
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1, preferenceRevision: 2 })).toBeUndefined()

    compactor.onIntentOrPrefixChanged({
      scope: SCOPE_A,
      intentRevision: 1,
      preferenceRevision: 2,
      currentPrefixItems: ['pref-1-step'],
    })
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1, preferenceRevision: 1 })).toBeUndefined()
    expect(events).toContain('evicted')

    // Next verify in-flight abort when preferenceRevision increments
    compactor.schedule({
      scope: SCOPE_A,
      intentRevision: 1,
      preferenceRevision: 2,
      prefixItems: ['slow'],
      coveredThroughSeq: 2,
    })
    compactor.onIntentOrPrefixChanged({
      scope: SCOPE_A,
      intentRevision: 1,
      preferenceRevision: 3,
      currentPrefixItems: ['slow'],
    })
    expect(observedAborted).toBe(true)

    d.resolve('stale pref-2 summary')
    await compactor.flushForTest()
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1, preferenceRevision: 2 })).toBeUndefined()
    expect(compactor.getAppliedSummary({ scope: SCOPE_A, intentRevision: 1, preferenceRevision: 3 })).toBeUndefined()
    expect(compactor.getStats().aborted).toBe(1)
    expect(compactor.getStats().discarded).toBe(1)
  })
})
