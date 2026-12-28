import type { FormationAdmission } from '../src/formation-contract'

import { createHash, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { MemoryOwner } from '../src/client'
import { formationVersion } from '../src/formation-contract'
import { managementVersion } from '../src/management-contract'
import { catalogRoot, context, fact, scope, slot } from './fixtures'

const activeScope = { ...scope, session: 'synthetic-session' }
const selected = { version: formationVersion, type: 'select', scope: activeScope, enabled: true, consentEpoch: 1, authorizationEpoch: 1 } as const
const authority = { version: managementVersion, scope: activeScope, consentEpoch: 1, authorizationEpoch: 1 } as const
const page = { ...authority, type: 'list', view: 'all', sort: 'newest', pageSize: 2 } as const

function admission(operation: string, content: string, at: number): FormationAdmission {
  return {
    content,
    event: {
      version: formationVersion,
      scope: activeScope,
      operation,
      turn: `turn-${operation}`,
      consentEpoch: 1,
      authorizationEpoch: 1,
      userMessage: { id: `msg-${operation}`, revision: 1, at, contentRef: `ref-${operation}`, sha256: createHash('sha256').update(content).digest('hex') },
      assistantMessage: { id: `reply-${operation}`, revision: 1, at: at + 1 },
      completion: 'committed',
      mode: 'durable',
      classification: 'ordinary',
      intent: 'observe',
    },
  }
}

async function form(owner: MemoryOwner, operation: string, content: string, at: number) {
  expect(await owner.formationAdmit(admission(operation, content, at))).toMatchObject({ status: 'queued' })
  const receipt = await owner.formationStep()
  expect(receipt.status).toBe('committed')
  return receipt.item!
}

describe('authoritative memory management', () => {
  it('bounds pages, verifies the active scope and never discloses vault data', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selected)
      await owner.write(scope, fact('first', 'Quartz instrumentation.'))
      await owner.write(scope, fact('second', 'A copper station.', { at: 200 }))
      await owner.write(scope, fact('sensitive', 'CanaryPrivateVault', { classification: 'sensitive', at: 300 }))
      await owner.write({ ...scope, character: 'synthetic-other' }, fact('other', 'Other character.'))
      await owner.write({ ...scope, user: 'synthetic-user-other' }, fact('other-user', 'Other user.'))

      const first = await owner.management(page)
      expect(first.status).toBe('ok')
      expect(first.items?.map(item => item.item)).toEqual(['sensitive', 'second'])
      expect(first.items?.[0]).toMatchObject({ value: null, source: { status: 'restricted' } })
      expect(first.nextCursor).toBeTruthy()
      const second = await owner.management({ ...page, cursor: first.nextCursor })
      expect(second.items?.map(item => item.item)).toEqual(['first'])
      expect(JSON.stringify(first)).not.toContain('CanaryPrivateVault')
      expect(await owner.management({ ...page, scope: { ...activeScope, character: 'synthetic-other' } })).toMatchObject({ status: 'rejected', reason: 'stale-authority' })
      expect(await owner.management({ ...page, scope: { ...activeScope, user: 'synthetic-user-other' } })).toMatchObject({ status: 'rejected' })
      expect(await owner.management({ ...authority, type: 'detail', item: 'other', revision: 1 })).toMatchObject({ status: 'unavailable' })
      expect(await owner.management({ ...authority, type: 'history', item: 'other-user', sort: 'newest', pageSize: 2 })).toMatchObject({ items: [] })
      expect(await owner.management({ ...authority, type: 'forget', operation: 'unauthorized-user', selection: [{ item: 'other-user', expectedRevision: 1 }], confirmed: true })).toMatchObject({ status: 'stale' })

      expect(await owner.management({ ...page, cursor: first.nextCursor, sort: 'oldest' })).toMatchObject({ status: 'stale' })
      expect(await owner.management({ ...page, cursor: 'malformed' })).toMatchObject({ status: 'rejected' })
      expect(await owner.management({ ...page, type: 'search', query: 'quartz', mode: 'keyword' })).toMatchObject({ status: 'ok', items: [{ item: 'first' }] })
      const exported = await owner.management({ ...page, type: 'export', confirmed: true })
      expect(exported.items?.map(item => item.item)).toEqual(['second', 'first'])
      expect(exported.exportVersion).toBe('memory-catalog/1')
      await owner.write(scope, fact('third', 'Other observation.', { at: 400 }))
      expect(await owner.management({ ...page, cursor: first.nextCursor })).toMatchObject({ status: 'stale' })
      const otherUser = { ...activeScope, user: 'synthetic-user-other' }
      expect(await owner.formationControl({ ...selected, scope: otherUser, authorizationEpoch: 2 })).toMatchObject({ status: 'committed' })
      expect(await owner.management({ ...authority, scope: otherUser, authorizationEpoch: 2, type: 'detail', item: 'other-user', revision: 1 })).toMatchObject({ status: 'ok' })
    }
    finally {
      await owner.stop()
    }
  })

  it('retains independent current evidence when an old source retires and does not resurrect earlier truth', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selected)
      const item = await form(owner, 'first', 'I prefer tea.', 100)
      expect(await form(owner, 'current', 'I now prefer coffee.', 200)).toBe(item)
      const sibling = await form(owner, 'sibling', 'For work, I prefer water.', 300)
      const history = await owner.management({ ...authority, type: 'history', item, sort: 'oldest', pageSize: 10 })
      expect(history.items?.map(item => item.revision)).toEqual([1, 2])
      expect(history.items?.[0].source).toMatchObject({ type: 'conversation', message: 'msg-first', sourceRevision: 1 })
      const retire = { version: formationVersion, scope: activeScope, consentEpoch: 1, authorizationEpoch: 1, type: 'delete-sources', operation: 'retire-old', sources: [{ message: 'msg-first', revision: 1 }] } as const
      expect(await owner.formationReconcile({ ...retire, sources: [...retire.sources] })).toMatchObject({ status: 'forgotten' })
      expect(await owner.formationReconcile({ ...retire, sources: [...retire.sources] })).toMatchObject({ status: 'forgotten', duplicate: true })
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 1 })).toMatchObject({ status: 'unavailable' })
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 2 })).toMatchObject({ status: 'ok', item: { value: 'I now prefer coffee.' } })
      expect(await owner.management({ ...authority, type: 'detail', item: sibling, revision: 1 })).toMatchObject({ status: 'ok' })
      expect(await owner.formationReconcile({ ...retire, operation: 'retire-current', sources: [{ message: 'msg-current', revision: 1 }] })).toMatchObject({ status: 'forgotten' })
      expect(await owner.management({ ...authority, type: 'history', item, sort: 'oldest', pageSize: 10 })).toMatchObject({ items: [] })
      expect(await owner.audit()).toMatchObject({ items: 1, foreignKeyErrors: 0 })
    }
    finally {
      await owner.stop()
    }
  })

  it('makes manual corrections traceable, rejects stale writes and protects them from queued formation', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selected)
      const item = await form(owner, 'original', 'I prefer tea.', 100)
      await owner.formationAdmit(admission('background', 'I now prefer lemonade.', 200))
      const correction = { ...authority, type: 'correct', item, expectedRevision: 1, operation: 'manual-change', text: 'I prefer coffee.', confirmed: true } as const
      const result = await owner.management(correction)
      expect(result).toMatchObject({ status: 'committed', receipt: { revision: 2 }, item: { value: 'I prefer coffee.', source: { type: 'manual' } } })
      expect(result.item?.source.message).toBeUndefined()
      expect(await owner.management(correction)).toMatchObject({ status: 'committed', receipt: { duplicate: true } })
      expect(await owner.management({ ...correction, text: 'I prefer cocoa.' })).toMatchObject({ status: 'rejected', reason: 'operation-id-reused' })

      expect(await owner.management({ ...correction, operation: 'stale-edit', text: 'I prefer water.' })).toMatchObject({ status: 'stale' })
      expect(await owner.formationStep()).toMatchObject({ status: 'deferred', reason: 'user-corrected' })
      expect((await owner.recall(context(), { query: 'prefer coffee' })).status).toBe('attachable')
      expect((await owner.recall(context(), { query: 'prefer tea' })).status).toBe('no-relevant-evidence')
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 1 })).toMatchObject({ status: 'ok', item: { source: { type: 'conversation' } } })
      expect(await owner.formationReconcile({ version: formationVersion, type: 'delete-sources', scope: activeScope, consentEpoch: 1, authorizationEpoch: 1, operation: 'retire-original', sources: [{ message: 'msg-original', revision: 1 }] })).toMatchObject({ status: 'forgotten' })
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 1 })).toMatchObject({ status: 'unavailable' })
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 2 })).toMatchObject({ status: 'ok', item: { source: { type: 'manual' } } })

      const policy = await owner.management({ ...authority, type: 'policy' })
      expect(await owner.management({ ...authority, type: 'set-recall', operation: 'disable', expectedPolicy: policy.policy!.policyEpoch, enabled: false, confirmed: true })).toMatchObject({ status: 'committed', policy: { formationEnabled: true, recallEnabled: false } })
      expect((await owner.recall(context(), { query: 'prefer coffee' })).status).toBe('restricted')
      expect(await owner.management(page)).toMatchObject({ status: 'ok' })
    }
    finally {
      await owner.stop()
    }
  })

  it('rejects concurrent correction of a superseded revision', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selected)
      const item = await form(owner, 'original', 'I prefer tea.', 100)
      const first = { ...authority, type: 'correct', item, expectedRevision: 1, operation: 'first-correction', text: 'I prefer cocoa.', confirmed: true } as const
      const second = { ...first, operation: 'second-correction', text: 'I prefer water.' }
      const [committed, concurrent] = await Promise.all([owner.management(first), owner.management(second)])
      expect(committed.status).toBe('committed')
      expect(['stale', 'overload']).toContain(concurrent.status)
      expect(await owner.management(second)).toMatchObject({ status: 'stale' })
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 2 })).toMatchObject({ item: { value: 'I prefer cocoa.' } })
    }
    finally {
      await owner.stop()
    }
  })

  it('retires equivalent sources without replacing the original provenance', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selected)
      const item = await form(owner, 'original', 'I prefer tea.', 100)
      await owner.formationAdmit(admission('equivalent', 'I prefer Tea.', 200))
      expect(await owner.formationStep()).toMatchObject({ status: 'equivalent', item, revision: 1 })
      const retire = { version: formationVersion, scope: activeScope, consentEpoch: 1, authorizationEpoch: 1, type: 'delete-sources' } as const
      expect(await owner.formationReconcile({ ...retire, operation: 'retire-equivalent', sources: [{ message: 'msg-equivalent', revision: 1 }] })).toMatchObject({ status: 'forgotten' })
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 1 })).toMatchObject({ item: { source: { message: 'msg-original' } } })
      await owner.formationAdmit(admission('another-equivalent', 'I prefer Tea.', 300))
      expect(await owner.formationStep()).toMatchObject({ status: 'equivalent' })
      expect(await owner.formationReconcile({ ...retire, operation: 'retire-original', sources: [{ message: 'msg-original', revision: 1 }] })).toMatchObject({ status: 'forgotten' })
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 1 })).toMatchObject({ status: 'unavailable' })
    }
    finally {
      await owner.stop()
    }
  })

  it('validates every bulk revision before accepting and preserves unaffected episode members', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selected)
      const first = await form(owner, 'episode-first', 'During Cedar Review on 2026-02-03, I started the draft.', 100)
      const second = await form(owner, 'episode-final', 'During Cedar Review on 2026-02-03, I finished the draft.', 200)
      const stale = { ...authority, type: 'forget', operation: 'stale-bulk', selection: [{ item: first, expectedRevision: 1 }, { item: second, expectedRevision: 2 }], confirmed: true } as const
      expect(await owner.management({ ...stale, selection: [...stale.selection] })).toMatchObject({ status: 'stale' })
      expect(await owner.management({ ...authority, type: 'detail', item: first, revision: 1 })).toMatchObject({ status: 'ok' })
      expect(await owner.management({ ...authority, type: 'detail', item: second, revision: 1 })).toMatchObject({ status: 'ok' })
      expect(await owner.formationReconcile({
        version: formationVersion,
        type: 'delete-sources',
        operation: 'retire-member',
        scope: activeScope,
        authorizationEpoch: 1,
        consentEpoch: 1,
        sources: [{ message: 'msg-episode-first', revision: 1 }],
      })).toMatchObject({ status: 'forgotten' })
      expect(await owner.management({ ...authority, type: 'detail', item: first, revision: 1 })).toMatchObject({ status: 'unavailable' })
      expect(await owner.management({ ...authority, type: 'detail', item: second, revision: 1 })).toMatchObject({ status: 'ok', item: { kind: 'episode', eventDate: '2026-02-03' } })
    }
    finally {
      await owner.stop()
    }
  })

  it('rejects cross-character selection and preserves the inherited same-user quote suppression policy', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selected)
      const item = await form(owner, 'same-quote', 'I prefer tea.', 100)
      const otherScope = { ...activeScope, character: 'synthetic-other' }
      await owner.formationControl({ ...selected, scope: otherScope, authorizationEpoch: 2 })
      const other = admission('other-character', 'I prefer tea.', 200)
      other.event.scope = otherScope
      other.event.authorizationEpoch = 2
      expect(await owner.formationAdmit(other)).toMatchObject({ status: 'queued' })
      const otherReceipt = await owner.formationStep()
      expect(otherReceipt.status).toBe('committed')
      await owner.formationControl({ ...selected, authorizationEpoch: 3 })
      const own = { ...authority, authorizationEpoch: 3 }
      expect(await owner.management({ ...own, type: 'forget', operation: 'cross-character', selection: [{ item: otherReceipt.item!, expectedRevision: 1 }], confirmed: true })).toMatchObject({ status: 'stale' })
      expect(await owner.management({ ...own, type: 'forget', operation: 'same-user-suppression', selection: [{ item, expectedRevision: 1 }], confirmed: true })).toMatchObject({ status: 'forgotten' })
      await owner.formationControl({ ...selected, scope: otherScope, authorizationEpoch: 4 })
      expect(await owner.management({ ...authority, scope: otherScope, authorizationEpoch: 4, type: 'detail', item: otherReceipt.item!, revision: 1 })).toMatchObject({ status: 'unavailable' })
      const later = admission('later-other-character', 'I now prefer coffee.', 400)
      later.event.scope = otherScope
      later.event.authorizationEpoch = 4
      expect(await owner.formationAdmit(later)).toMatchObject({ status: 'queued' })
      expect(await owner.formationStep()).toMatchObject({ status: 'forgotten', reason: 'suppressed' })
    }
    finally {
      await owner.stop()
    }
  })

  it('retains data during pause and distinguishes recall restriction from consent withdrawal', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selected)
      const item = await form(owner, 'policy-record', 'I prefer tea.', 100)
      const pause = { version: formationVersion, scope: activeScope, consentEpoch: 1, authorizationEpoch: 2 } as const
      expect(await owner.formationPause(pause)).toMatchObject({ status: 'committed' })
      const paused = { ...authority, authorizationEpoch: 2 } as const
      expect(await owner.management({ ...paused, type: 'policy' })).toMatchObject({ policy: { consent: true, formationEnabled: false, recallEnabled: true, recallPermitted: true } })
      expect(await owner.management({ ...paused, type: 'detail', item, revision: 1 })).toMatchObject({ status: 'ok' })
      expect(await owner.management({ ...authority, type: 'policy' })).toMatchObject({ status: 'rejected' })
      expect(await owner.formationControl({ ...selected, authorizationEpoch: 3 })).toMatchObject({ status: 'committed' })
      const resumed = { ...authority, authorizationEpoch: 3 } as const
      expect(await owner.management({ ...resumed, type: 'policy' })).toMatchObject({ policy: { consent: true, formationEnabled: true, recallPermitted: true, retention: { stagedSourceDays: 7, configurable: false } } })
      expect(await owner.management({ ...resumed, type: 'restore', operation: 'restore-rejected', confirmed: true })).toMatchObject({ status: 'rejected', reason: 'portable-restore-unsupported' })
      expect(await owner.formationReconcile({ version: formationVersion, type: 'withdraw', operation: 'withdraw', scope: activeScope, consentEpoch: 2, authorizationEpoch: 4 })).toMatchObject({ status: 'forgotten' })
      const withdrawn = { ...authority, consentEpoch: 2, authorizationEpoch: 4 } as const
      expect(await owner.management({ ...withdrawn, type: 'policy' })).toMatchObject({ policy: { consent: false, formationEnabled: false, recallPermitted: false } })
      expect(await owner.management({ ...withdrawn, type: 'detail', item, revision: 1 })).toMatchObject({ status: 'unavailable' })
    }
    finally {
      await owner.stop()
    }
  })

  it('accepts deletion intent while formation is active and recovers before acknowledging', async () => {
    let reached!: () => void
    let armed = false
    const phase = new Promise<void>((resolve) => {
      reached = resolve
    })
    const owner = slot({ faults: true, observe: (event) => {
      if (armed && event.phase === 'native')
        reached()
    } })
    try {
      await owner.formationControl(selected)
      const item = await form(owner, 'existing', 'I prefer tea.', 100)
      await owner.formationAdmit(admission('active', 'I now prefer coffee.', 200))
      armed = true
      const forming = owner.formationStep('native-hold').catch(error => error.message)
      await phase
      const deletion = await owner.management({ ...authority, type: 'forget', operation: 'during-formation', selection: [{ item, expectedRevision: 1 }], confirmed: true })
      await forming
      expect(deletion).toMatchObject({ status: 'forgotten' })
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 1 })).toMatchObject({ status: 'unavailable' })
    }
    finally {
      await owner.stop()
    }
  }, 15000)

  it.each(['fts-hold', 'interpret-hold', 'hydrate-hold', 'serialize-hold'] as const)('invalidates in-flight historical evidence during %s', async (fault) => {
    let reached!: () => void
    let armed = false
    const observed = new Promise<void>((resolve) => {
      reached = resolve
    })
    const phase = fault.replace('-hold', '')
    const owner = slot({ faults: true, observe: (event) => {
      if (armed && event.phase === phase)
        reached()
    } })
    try {
      await owner.formationControl(selected)
      await owner.write(scope, fact('historical', 'The amber bicycle uses a synthetic bell.'))
      await owner.write(scope, fact('historical', 'The amber bicycle uses a copper horn.', { expected: 1, at: 200 }))
      const query = { query: 'amber bicycle', asOf: 150 }
      const before = await owner.recall(context(), query)
      expect(before.status).toBe('attachable')
      armed = true
      const started = performance.now()
      const active = owner.recall(context(), query, undefined, fault).then(result => ({ result, elapsed: performance.now() - started }))
      await observed
      const deletion = owner.management({ ...authority, type: 'forget', operation: 'historical-forget', selection: [{ item: 'historical', expectedRevision: 2 }], confirmed: true })
      const caller = await active
      expect(caller.result.status).toBe('restricted')
      expect(caller.elapsed).toBeLessThanOrEqual(150)
      if (before.status === 'attachable')
        expect(owner.authorize(before.authority)).toBeTruthy()
      expect(await deletion).toMatchObject({ status: 'forgotten' })
      const timeline = owner.health().timeline
      const dispatch = timeline.findLast(row => row.phase === 'caller-dispatch')!
      const exited = timeline.find(row => row.phase === 'owner-exit-confirmed' && row.generation === dispatch.generation)!
      expect(exited.at - dispatch.at).toBeLessThanOrEqual(2000)
      const after = await owner.recall(context(), query)
      expect(after.status).toBe('no-relevant-evidence')
    }
    finally {
      await owner.stop()
    }
  }, 15000)

  it('revokes prepared authority when a fatal forget error is reported before owner exit', async () => {
    const owner = slot({ faults: true })
    try {
      await owner.formationControl(selected)
      const item = await form(owner, 'before-failure', 'I prefer QuartzCanary.', 100)
      const prior = await owner.recall(context(), { query: 'prefer QuartzCanary' })
      expect(prior.status).toBe('attachable')
      const receipt = await owner.management({ ...authority, type: 'forget', operation: 'fatal-forget', selection: [{ item, expectedRevision: 1 }], confirmed: true }, undefined, 'transaction-failure')
      expect(receipt.status).toBe('unavailable')
      if (prior.status === 'attachable')
        expect(owner.authorize(prior.authority)).toBe('worker-unavailable')
      const timeline = owner.health().timeline
      const invalidated = timeline.find(event => event.phase === 'owner-authority-invalidated')!
      const exited = timeline.find(event => event.phase === 'owner-exit-confirmed' && event.generation === invalidated.generation)!
      expect(exited.at - invalidated.at).toBeLessThanOrEqual(2000)
      await owner.start()
      expect(await owner.management({ ...authority, type: 'status', operation: 'fatal-forget' })).toMatchObject({ status: 'forgotten', receipt: { completed: 1 } })
      expect(await owner.management({ ...authority, type: 'detail', item, revision: 1 })).toMatchObject({ status: 'unavailable' })
    }
    finally {
      await owner.stop()
    }
  })

  it('fences in-flight recall and atomically accepts a durable bulk forget before worker failure', async () => {
    const name = `development-management-${randomUUID()}`
    const owner = new MemoryOwner(name, { catalogRoot, keyMode: 'development', faults: true })
    let selection: { item: string, expectedRevision: number }[] = []
    try {
      await owner.formationControl(selected)
      const first = await form(owner, 'forget-a', 'I prefer QuartzCanary.', 100)
      const second = await form(owner, 'forget-b', 'For work, I prefer CopperCanary.', 200)
      selection = [first, second].map(item => ({ item, expectedRevision: 1 }))
      const before = await owner.recall(context(), { query: 'prefer QuartzCanary' })
      expect(before.status).toBe('attachable')
      const pending = owner.recall(context(), { query: 'prefer QuartzCanary' }, undefined, 'hydrate-hold')
      const deletion = owner.management({ ...authority, type: 'forget', operation: 'bulk-crash', selection, confirmed: true }, undefined, 'transaction-crash')
      expect((await pending).status).toBe('restricted')
      if (before.status === 'attachable')
        expect(owner.authorize(before.authority)).toBe('restricted')
      expect(await deletion).toMatchObject({ status: 'unavailable' })
      await owner.start()
      expect(await owner.management({ ...authority, type: 'status', operation: 'bulk-crash' })).toMatchObject({ status: 'forgotten', receipt: { completed: 2, total: 2 } })
      expect(await owner.management({ ...authority, type: 'forget', operation: 'bulk-crash', selection, confirmed: true })).toMatchObject({ status: 'forgotten', receipt: { duplicate: true } })
      expect(await owner.management(page)).toMatchObject({ items: [] })
      expect(await owner.formationAdmit(admission('replay', 'I prefer QuartzCanary.', 400))).toMatchObject({ status: 'queued' })
      expect(await owner.formationStep()).toMatchObject({ status: 'forgotten' })
    }
    finally {
      await owner.stop()
    }
    for (const file of readdirSync(owner.directory).filter(file => file.includes('.sqlite'))) {
      expect(readFileSync(join(owner.directory, file)).includes('QuartzCanary')).toBe(false)
      expect(readFileSync(join(owner.directory, file)).includes('CopperCanary')).toBe(false)
    }
  }, 15000)
})
