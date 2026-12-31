import type { FormationAdmission, FormationScope } from '../src/formation-contract'

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { parse } from 'valibot'
import { describe, expect, it } from 'vitest'

import { MemoryOwner } from '../src/client'
import { formationAdmissionSchema, formationControlSchema, formationVersion } from '../src/formation-contract'
import { catalogRoot, context, slot } from './fixtures'

const scope: FormationScope = { user: 'synthetic-user', character: 'synthetic-character', session: 'session-a' }
const selection = { version: formationVersion, type: 'select', scope, enabled: true, consentEpoch: 1, authorizationEpoch: 1 } as const

function admission(operation: string, content: string, at: number, patch: Partial<FormationAdmission['event']> = {}): FormationAdmission {
  return {
    content,
    event: {
      version: formationVersion,
      scope,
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
      ...patch,
    },
  }
}

describe('committed memory formation', () => {
  it('accepts the exact published SYS fixture and rejects its ineligible alternatives', async () => {
    const fixture = JSON.parse(readFileSync(new URL('./formation-fixtures.json', import.meta.url), 'utf8'))
    const owner = slot()
    try {
      expect(await owner.formationControl(parse(formationControlSchema, fixture.select))).toMatchObject({ status: 'committed' })
      for (const invalid of fixture.invalid)
        expect(await owner.formationAdmit(parse(formationAdmissionSchema, invalid))).toMatchObject({ status: 'rejected' })
      const valid = parse(formationAdmissionSchema, fixture.valid)
      expect(await owner.formationAdmit(valid)).toMatchObject({ status: 'queued' })
      expect(await owner.formationStep()).toMatchObject({ status: 'committed', revision: 1 })
      expect(await owner.formationEpochs(valid.event.scope)).toEqual({ authorizationEpoch: 1, consentEpoch: 1, paused: false, enabled: true })
    }
    finally {
      await owner.stop()
    }
  })

  it('closes the general preference when explicitly clarified and binds an edited source revision', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selection)
      const original = admission('general', 'I prefer tea.', 100)
      await owner.formationAdmit(original)
      const general = await owner.formationStep()
      await owner.formationAdmit(admission('clarified', 'I only prefer tea for work.', 200))
      const scoped = await owner.formationStep()
      expect(scoped).toMatchObject({ status: 'committed', reason: 'scope-clarified', revision: 1 })
      expect(scoped.item).not.toBe(general.item)
      expect(await owner.audit()).toMatchObject({ items: 2, projections: 1, integrity: 'ok' })
      const { enabled: _, ...authority } = selection
      const replacement = admission('replacement', 'I prefer cocoa.', 300)
      replacement.event.userMessage = { ...replacement.event.userMessage, id: original.event.userMessage.id, revision: 2 }
      expect(await owner.formationAdmit(replacement)).toMatchObject({ reason: 'source-revision-fenced' })
      expect(await owner.formationControl({ ...authority, type: 'delete-source', message: original.event.userMessage.id, revision: 1 })).toMatchObject({ status: 'forgotten' })
      expect(await owner.formationAdmit(original)).toMatchObject({ status: 'forgotten', duplicate: true })
      expect(await owner.formationAdmit(replacement)).toMatchObject({ status: 'queued' })
      expect(await owner.formationStep()).toMatchObject({ status: 'committed', revision: 1 })
      expect(await owner.formationControl({ ...authority, type: 'delete-source', message: original.event.userMessage.id, revision: 1 })).toMatchObject({ reason: 'stale-revision' })
      expect(await owner.audit()).toMatchObject({ items: 2, projections: 2, integrity: 'ok' })
      const other = { ...selection, scope: { ...scope, session: 'other-session' }, authorizationEpoch: 2 }
      await owner.formationAdmit(admission('scope-pending', 'I visited Star Museum.', 500))
      expect(await owner.formationControl(other)).toMatchObject({ status: 'committed' })
      expect(await owner.formationStatus('scope-pending')).toMatchObject({ reason: 'unknown-operation' })
      expect(await owner.formationControl(selection)).toMatchObject({ reason: 'stale-authority' })
      expect(await owner.formationHealth()).toMatchObject({ queued: 0 })
      expect(await owner.formationEpochs(scope)).toEqual({ authorizationEpoch: 2, consentEpoch: 1, paused: false, enabled: true })
    }
    finally {
      await owner.stop()
    }
  })

  it('binds revisions, repeats, conflicts, corrections and source deletion', async () => {
    const owner = slot()
    const first = admission('first', 'I prefer tea.', 100)
    try {
      expect(await owner.formationAdmit(first)).toMatchObject({ status: 'rejected', reason: 'stale-authority' })
      expect(await owner.formationControl(selection)).toMatchObject({ status: 'committed' })
      expect(await owner.formationAdmit(first)).toMatchObject({ status: 'queued' })
      expect(await owner.formationAdmit(first)).toMatchObject({ status: 'queued', duplicate: true })
      expect(await owner.audit()).toMatchObject({ items: 0 })
      const formed = await owner.formationStep()
      expect(formed).toMatchObject({ status: 'committed', revision: 1 })
      expect(await owner.formationAdmit(admission('repeat', 'I prefer Tea.', 200))).toMatchObject({ status: 'queued' })
      expect(await owner.formationStep()).toMatchObject({ status: 'equivalent', item: formed.item, revision: 1 })
      await owner.formationAdmit(admission('older', 'I now prefer coffee.', 150))
      expect(await owner.formationStep()).toMatchObject({ status: 'stale' })
      await owner.formationAdmit(admission('conflict', 'I prefer cocoa.', 250))
      expect(await owner.formationStep()).toMatchObject({ status: 'deferred' })
      await owner.backup('backup-before')
      await owner.formationAdmit(admission('changed', 'I now prefer coffee.', 300))
      expect(await owner.formationStep()).toMatchObject({ status: 'committed', item: formed.item, revision: 2 })
      expect((await owner.recall(context({ scope: { user: scope.user, character: scope.character }, session: scope.session }), { query: 'prefer tea', asOf: 200 })).status).toBe('attachable')
      expect((await owner.recall(context({ scope: { user: scope.user, character: scope.character }, session: scope.session }), { query: 'prefer coffee' })).status).toBe('attachable')
      await owner.formationAdmit(admission('scoped', 'For work, I prefer water.', 400))
      expect(await owner.formationStep()).toMatchObject({ status: 'committed', revision: 1 })
      await owner.formationAdmit(admission('pending', 'I now prefer juice.', 500))
      const { enabled: _, ...authority } = selection
      expect(await owner.formationControl({ ...authority, type: 'delete-source', message: first.event.userMessage.id, revision: 1 })).toMatchObject({ status: 'forgotten' })
      expect(await owner.formationStatus('pending')).toMatchObject({ status: 'stale' })
      expect(await owner.audit()).toMatchObject({ items: 2, integrity: 'ok', foreignKeyErrors: 0 })
      expect((await owner.recall(context({ session: scope.session }), { query: 'prefer tea', asOf: 200 })).status).toBe('no-relevant-evidence')
      expect((await owner.recall(context({ session: scope.session }), { query: 'prefer coffee' })).status).toBe('attachable')
      await expect(owner.restore('backup-before')).rejects.toThrow('stale-formation-backup')
    }
    finally {
      await owner.stop()
    }
  })

  // https://github.com/moeru-ai/airi/pull/4014#discussion_r5106644664
  // ROOT CAUSE: The grammar treated all supported assertions as ordinary.
  // Check every field before a source can enter the durable queue.
  it('rejects protected details anywhere in a supported assertion before queueing', async ({ onTestFinished }) => {
    const owner = slot()
    onTestFinished(() => owner.stop())
    await owner.formationControl(selection)
    const protectedTurns = [
      'My goal is to get HIV treatment.',
      'For diabetes, I prefer green tea.',
      'I only prefer cocoa for chemotherapy.',
      'I prefer my API-key Canary.',
      'My project is my bank account.',
      'I commit to paying my credit card.',
      'I know my passport number.',
      'I visited 22 Cedar Street.',
      'I prefer １２３ ４５ ６７８.',
      'During recovery on 2026-01-01, I completed dialysis.',
      'I was at home during spring, we checked my medication.',
      '私は医療情報が好きです。',
      'मुझे इलाज पसंद है।',
      'আমি চিকিৎসা পছন্দ করি।',
      'mujhe ilaaj pasand hai.',
    ]
    for (const [index, text] of protectedTurns.entries())
      expect(await owner.formationAdmit(admission(`private-${index}`, text, 100)), text).toMatchObject({ status: 'rejected', reason: 'unsupported-or-private' })
    expect(await owner.formationHealth()).toMatchObject({ queued: 0, rejected: protectedTurns.length })
    expect(await owner.audit()).toMatchObject({ items: 0, projections: 0 })
    for (const [index, text] of ['My goal is to learn piano.', 'I prefer street art.', 'During sprint 2 on 2026-01-01, I completed testing.'].entries()) {
      expect(await owner.formationAdmit(admission(`ordinary-${index}`, text, 200 + index))).toMatchObject({ status: 'queued' })
      expect(await owner.formationStep()).toMatchObject({ status: 'committed' })
    }
  })

  it('keeps street addresses out of the residence queue', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selection)
      const addresses = [
        'I live in 12 Cedar Street.',
        'I reside in 7B Maple Rd.',
        'I moved to １２ Oak Lane.',
        'I live in Pine Avenue.',
        'I moved to Apartment Five.',
      ]
      for (const [index, text] of addresses.entries())
        expect(await owner.formationAdmit(admission(`address-${index}`, text, 100))).toMatchObject({ status: 'rejected' })
      expect(await owner.formationHealth()).toMatchObject({ queued: 0, rejected: addresses.length })
    }
    finally {
      await owner.stop()
    }
  })

  it('rejects ineligible and private source content before persistence, with bounded queue', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selection)
      for (const completion of ['streaming', 'interrupted', 'regenerating', 'partial-transcript', 'persistence-failed'] as const)
        expect(await owner.formationAdmit(admission(completion, 'I prefer tea.', 100, { completion }))).toMatchObject({ status: 'rejected' })
      for (const mode of ['task', 'ephemeral'] as const)
        expect(await owner.formationAdmit(admission(mode, 'I prefer tea.', 100, { mode }))).toMatchObject({ status: 'rejected' })
      for (const classification of ['sensitive', 'disallowed'] as const)
        expect(await owner.formationAdmit(admission(classification, 'I prefer tea.', 100, { classification }))).toMatchObject({ status: 'rejected' })
      for (const [index, text] of ['I prefer secret CanaryPrivacy.', 'I prefer tea today.', 'She said I prefer tea.', 'I would prefer tea.', 'I prefer tea?', 'I prefer tea and coffee.'].entries())
        expect(await owner.formationAdmit(admission(`negative-${index}`, text, 100))).toMatchObject({ status: 'rejected' })
      expect(await owner.formationAdmit({ ...admission('changed-hash', 'I prefer tea.', 100), content: 'I prefer cocoa.' })).toMatchObject({ status: 'rejected', reason: 'invalid-source' })
      for (let index = 0; index < 64; index++)
        expect(await owner.formationAdmit(admission(`load-${index}`, `I visited Gallery ${index}.`, 100 + index))).toMatchObject({ status: 'queued' })
      expect(await owner.formationAdmit(admission('overflow', 'I visited Gallery.', 250))).toMatchObject({ reason: 'queue-full' })
      expect(await owner.formationHealth()).toMatchObject({ queued: 64, committed: 0, rejected: 17 })
      expect(await owner.formationControl({ ...selection, enabled: false, consentEpoch: 2, authorizationEpoch: 2 })).toMatchObject({ status: 'committed' })
      expect(await owner.formationHealth()).toMatchObject({ queued: 0, bytes: 0, accepting: false })
      expect(await owner.formationStep()).toMatchObject({ reason: 'queue-empty' })
    }
    finally {
      await owner.stop()
    }
    for (const name of readdirSync(owner.directory).filter(name => name.includes('.sqlite')))
      expect(readFileSync(join(owner.directory, name)).includes('CanaryPrivacy')).toBe(false)
  })

  it('recovers a durable checkpoint after a transaction crash and fences forgotten work', async () => {
    const name = `development-formation-${crypto.randomUUID()}`
    const first = new MemoryOwner(name, { catalogRoot, keyMode: 'development', faults: true })
    try {
      await first.formationControl(selection)
      await first.formationAdmit(admission('crash', 'I prefer tea.', 100))
      await expect(first.formationStep('transaction-crash')).rejects.toThrow('worker-unavailable')
      await first.start()
      expect(await first.audit()).toMatchObject({ items: 0 })
      expect(await first.formationStatus('crash')).toMatchObject({ status: 'queued' })
    }
    finally {
      await first.stop()
    }
    const second = new MemoryOwner(name, { catalogRoot, keyMode: 'development' })
    try {
      expect(await second.formationControl(selection)).toMatchObject({ duplicate: true })
      const result = await second.formationStep()
      expect(result).toMatchObject({ status: 'committed', revision: 1 })
      expect(await second.formationHealth()).toMatchObject({ retries: 1 })
      await second.formationAdmit(admission('pending', 'I now prefer cocoa.', 200))
      const { enabled: _, ...authority } = selection
      expect(await second.formationControl({ ...authority, type: 'forget', item: result.item!, expectedRevision: 1 })).toMatchObject({ status: 'forgotten' })
      expect(await second.formationControl({ ...authority, type: 'forget', item: result.item!, expectedRevision: 1 })).toMatchObject({ status: 'forgotten', duplicate: true })
      expect(await second.formationStatus('pending')).toMatchObject({ status: 'forgotten' })
      await second.formationAdmit(admission('resurrect', 'I prefer tea.', 300))
      expect(await second.formationStep()).toMatchObject({ status: 'forgotten', reason: 'suppressed' })
      expect(await second.audit()).toMatchObject({ items: 0, projections: 0, integrity: 'ok' })
    }
    finally {
      await second.stop()
    }
  })

  it('pauses without withdrawing consent, fences pending work and resumes at a newer epoch', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selection)
      await owner.formationAdmit(admission('keep', 'I prefer tea.', 100))
      expect(await owner.formationStep()).toMatchObject({ status: 'committed' })
      await owner.formationAdmit(admission('pause-pending', 'I visited Violet Studio.', 200))
      const pause = { version: formationVersion, scope, consentEpoch: 1, authorizationEpoch: 2 } as const
      expect(await owner.formationPause(pause)).toMatchObject({ status: 'committed', reason: 'authority-paused' })
      expect(await owner.formationPause(pause)).toMatchObject({ duplicate: true })
      expect(await owner.formationHealth()).toMatchObject({ queued: 0, accepting: false })
      expect(await owner.formationEpochs(scope)).toEqual({ authorizationEpoch: 2, consentEpoch: 1, paused: true, enabled: true })
      expect(await owner.audit()).toMatchObject({ items: 1 })
      expect(await owner.formationControl({ ...selection, authorizationEpoch: 3 })).toMatchObject({ status: 'committed' })
      expect(await owner.formationStatus('pause-pending')).toMatchObject({ status: 'stale' })
      expect(await owner.formationControl({ ...selection, authorizationEpoch: 4, consentEpoch: 2, enabled: false })).toMatchObject({ status: 'committed' })
      expect(await owner.audit()).toMatchObject({ items: 0 })
    }
    finally {
      await owner.stop()
    }
  })

  it('expires staged content on restart and limits durable retries after interrupted work', async () => {
    const name = `development-formation-expiry-${crypto.randomUUID()}`
    const first = new MemoryOwner(name, { catalogRoot, keyMode: 'development' })
    try {
      await first.formationControl(selection)
      await first.formationAdmit(admission('expired', 'I visited Coral Museum.', 100))
      await first.formationAdmit(admission('retry', 'I visited Quartz Library.', 200))
    }
    finally {
      await first.stop()
    }
    const db = new DatabaseSync(join(first.directory, 'memory.sqlite'))
    try {
      db.prepare('UPDATE formation_receipts SET admitted_at = 0 WHERE operation = ?').run('expired')
      db.prepare('UPDATE formation_receipts SET attempts = 3 WHERE operation = ?').run('retry')
    }
    finally {
      db.close()
    }
    const second = new MemoryOwner(name, { catalogRoot, keyMode: 'development' })
    try {
      expect(await second.formationStatus('expired')).toMatchObject({ status: 'stale', reason: 'source-expired' })
      expect(await second.formationStep()).toMatchObject({ status: 'deferred', reason: 'retry-limit' })
      expect(await second.formationHealth()).toMatchObject({ queued: 0, bytes: 0, committed: 0 })
    }
    finally {
      await second.stop()
    }
  })

  it('keeps multiple synthetic users and characters isolated and supports bounded multilingual assertions', async () => {
    const owner = slot()
    try {
      const samples = ['मुझे चाय पसंद है।', 'আমি চা পছন্দ করি।', 'mujhe chai pasand hai', '私はお茶が好きです。', 'I know Alex.', 'I visited Cedar Museum.', 'My project is Amber Atlas.', 'My goal is learn piano.', 'I live in Cedar Town.']
      for (const [index, text] of samples.entries()) {
        const isolated = { user: `development-user-${index % 2}`, character: `development-character-${index}`, session: 'session-b' }
        const selected = { ...selection, scope: isolated, authorizationEpoch: index + 1 }
        expect(await owner.formationControl(selected)).toMatchObject({ status: 'committed' })
        expect(await owner.formationAdmit(admission(`language-${index}`, text, 100, { scope: isolated, authorizationEpoch: index + 1 }))).toMatchObject({ status: 'queued' })
        expect(await owner.formationStep()).toMatchObject({ status: 'committed', revision: 1 })
      }
      expect(await owner.audit()).toMatchObject({ items: samples.length, projections: samples.length, integrity: 'ok' })
      expect((await owner.recall(context({ scope: { user: scope.user, character: scope.character }, session: scope.session }), { query: 'Cedar Town' })).status).toBe('restricted')
    }
    finally {
      await owner.stop()
    }
  })
})

describe('r1 formation reconciliation', () => {
  it('retains regeneration aliases and revision-bound replacement receipts across restart', async () => {
    const first = slot()
    let second: MemoryOwner | undefined
    try {
      await first.formationControl(selection)
      const original = admission('r1-original', 'I prefer tea.', 100)
      await first.formationAdmit(original)
      const old = await first.formationStep()
      const regenerated = { ...original, event: { ...original.event, operation: 'r1-regenerated', assistantMessage: { ...original.event.assistantMessage, id: 'r1-other-reply', revision: 2 } } }
      expect(await first.formationAdmit(regenerated)).toMatchObject({ operation: 'r1-regenerated', duplicate: true, item: old.item })
      expect(await first.formationReceipt({ scope, operation: 'r1-regenerated' })).toMatchObject({ status: 'committed', item: old.item })
      const revised = admission('r1-revised', 'I prefer coffee.', 200)
      revised.event.userMessage.id = original.event.userMessage.id
      revised.event.userMessage.revision = 2
      const replacement = { version: formationVersion, type: 'replace-source', operation: 'r1-replace', scope, consentEpoch: 1, authorizationEpoch: 1, message: original.event.userMessage.id, revision: 1, replacement: { message: revised.event.userMessage.id, revision: 2, sha256: revised.event.userMessage.sha256 } } as const
      expect(await first.formationAdmit(revised)).toMatchObject({ reason: 'source-revision-fenced' })
      expect(await first.formationReconcile(replacement)).toMatchObject({ status: 'forgotten', operation: replacement.operation })
      expect(await first.audit()).toMatchObject({ items: 0 })
      await first.stop()
      second = new MemoryOwner(first.directory.split(/[\\/]/u).at(-1)!, { catalogRoot, keyMode: 'development' })
      expect(await second.formationReconcile(replacement)).toMatchObject({ duplicate: true, status: 'forgotten' })
      expect(await second.formationReceipt({ scope, operation: replacement.operation })).toMatchObject({ status: 'forgotten' })
      expect(await second.formationAdmit(original)).toMatchObject({ status: 'forgotten' })
      const tampered = admission('r1-tampered', 'I prefer cocoa.', 200, { userMessage: { ...revised.event.userMessage, sha256: createHash('sha256').update('I prefer cocoa.').digest('hex') } })
      expect(await second.formationAdmit(tampered)).toMatchObject({ reason: 'replacement-mismatch' })
      expect(await second.formationAdmit(revised)).toMatchObject({ status: 'queued' })
      const corrected = await second.formationStep()
      expect(corrected).toMatchObject({ status: 'committed', revision: 1 })
      expect(corrected.item).not.toBe(old.item)
      expect(await second.formationReceipt({ scope, operation: 'r1-regenerated' })).toMatchObject({ status: 'forgotten' })
      expect(await second.formationReconcile({ ...replacement, operation: 'r1-old-control' })).toMatchObject({ reason: 'stale-revision' })
    }
    finally {
      await first.stop()
      await second?.stop()
    }
  })

  it('retires inactive sessions and bulk source revisions without reselecting them', async () => {
    const owner = slot()
    try {
      await owner.formationControl(selection)
      const left = admission('r1-left', 'I know Aster Vale.', 100)
      const right = admission('r1-right', 'I know Robin Fern.', 200)
      for (const event of [left, right]) {
        await owner.formationAdmit(event)
        await owner.formationStep()
      }
      const other = { ...scope, session: 'session-b' }
      await owner.formationControl({ ...selection, scope: other, authorizationEpoch: 2 })
      const deletion = { version: formationVersion, type: 'delete-sources', operation: 'r1-bulk', scope, consentEpoch: 1, authorizationEpoch: 1, sources: [left, right].map(({ event }) => ({ message: event.userMessage.id, revision: 1 })) } as const
      expect(await owner.formationReconcile(deletion)).toMatchObject({ status: 'forgotten' })
      expect(await owner.formationReceipt({ scope, operation: deletion.operation })).toMatchObject({ status: 'forgotten' })
      expect(await owner.formationReceipt({ scope: other, operation: deletion.operation })).toMatchObject({ status: 'rejected' })
      expect(await owner.audit()).toMatchObject({ items: 0 })
      expect(await owner.formationReconcile({ version: formationVersion, type: 'delete-session', operation: 'r1-session', scope, consentEpoch: 1, authorizationEpoch: 1 })).toMatchObject({ status: 'forgotten' })
      await owner.formationControl({ ...selection, authorizationEpoch: 3 })
      expect(await owner.formationAdmit(admission('r1-after-session', 'I know Quinn Vale.', 300, { authorizationEpoch: 3 }))).toMatchObject({ reason: 'session-deleted' })
    }
    finally {
      await owner.stop()
    }
  })

  it('fences active native work, confirms pause after recovery, and preserves committed data', async () => {
    const owner = slot({ faults: true })
    try {
      await owner.formationControl(selection)
      await owner.formationAdmit(admission('r1-keep', 'I prefer tea.', 100))
      await owner.formationStep()
      await owner.formationAdmit(admission('r1-active', 'I know Robin Fern.', 200))
      const active = owner.formationStep('native-hold').catch(error => error.message)
      const pause = { version: formationVersion, type: 'pause', operation: 'r1-pause', scope, consentEpoch: 1, authorizationEpoch: 2 } as const
      const done = owner.formationReconcile(pause)
      expect(await owner.recall(context({ session: scope.session }), { query: 'tea' })).toMatchObject({ status: 'overload' })
      expect(await active).toBe('worker-unavailable')
      expect(await done).toMatchObject({ status: 'committed' })
      expect(await owner.formationReceipt({ scope, operation: 'r1-active' })).toMatchObject({ status: 'stale' })
      expect(await owner.audit()).toMatchObject({ items: 1 })
      expect(await owner.formationReconcile(pause)).toMatchObject({ status: 'committed', duplicate: true })
      expect(await owner.formationReconcile({ ...pause, operation: 'r1-withdraw', type: 'withdraw', consentEpoch: 2, authorizationEpoch: 3 })).toMatchObject({ status: 'forgotten' })
      expect(await owner.audit()).toMatchObject({ items: 0, integrity: 'ok' })
    }
    finally {
      await owner.stop()
    }
  })
})

describe('r1 durable authority recovery', () => {
  it('accepts source retirement before registration and withdrawal of an inactive scope', async () => {
    const owner = slot()
    try {
      const pending = { version: formationVersion, type: 'delete-sources', operation: 'r1-before-registration', scope, consentEpoch: 1, authorizationEpoch: 1, sources: [{ message: 'msg-never-admitted', revision: 1 }] } as const
      expect(await owner.formationReconcile({ ...pending, sources: [...pending.sources] })).toMatchObject({ status: 'forgotten' })
      await owner.formationControl(selection)
      expect(await owner.formationAdmit(admission('never-admitted', 'I prefer tea.', 100))).toMatchObject({ reason: 'source-revision-fenced' })
      await owner.formationAdmit(admission('r1-inactive', 'I prefer tea.', 200))
      await owner.formationStep()
      const other = { ...scope, character: 'synthetic-other', session: 'session-other' }
      await owner.formationControl({ ...selection, scope: other, authorizationEpoch: 2 })
      const withdraw = { version: formationVersion, type: 'withdraw', operation: 'r1-inactive-withdrawal', scope, consentEpoch: 2, authorizationEpoch: 3 } as const
      expect(await owner.formationReconcile(withdraw)).toMatchObject({ status: 'forgotten' })
      expect(await owner.formationEpochs(scope)).toEqual({ authorizationEpoch: 3, consentEpoch: 2, paused: true, enabled: false })
      expect(await owner.formationEpochs(other)).toEqual({ authorizationEpoch: 3, consentEpoch: 1, paused: true, enabled: true })
      expect(await owner.audit()).toMatchObject({ items: 0 })
    }
    finally {
      await owner.stop()
    }
  })

  it('reconciles a crash between the suppression append and the primary deletion receipt', async () => {
    const owner = slot({ faults: true })
    try {
      await owner.formationControl(selection)
      await owner.formationAdmit(admission('r1-journal', 'I prefer tea.', 100))
      const formed = await owner.formationStep()
      const forget = { version: formationVersion, type: 'forget', operation: 'r1-crash-forget', scope, consentEpoch: 1, authorizationEpoch: 1, item: formed.item!, expectedRevision: 1 } as const
      await expect(owner.formationReconcile(forget, 'transaction-crash')).rejects.toThrow('worker-unavailable')
      await owner.start()
      expect(await owner.formationReceipt({ scope, operation: forget.operation })).toMatchObject({ status: 'deferred', reason: 'forget-pending' })
      expect(await owner.recall(context({ session: scope.session }), { query: 'tea' })).toMatchObject({ status: 'restricted' })
      expect(await owner.formationReconcile(forget)).toMatchObject({ status: 'forgotten' })
      expect(await owner.formationReconcile(forget)).toMatchObject({ status: 'forgotten', duplicate: true })
      expect(await owner.audit()).toMatchObject({ items: 0, integrity: 'ok' })
      expect(await owner.formationAdmit(admission('r1-new-tea', 'I prefer coffee.', 200))).toMatchObject({ status: 'queued' })
      expect(await owner.formationStep()).toMatchObject({ status: 'forgotten', reason: 'suppressed' })
    }
    finally {
      await owner.stop()
    }
  })
})

describe('r1 shutdown and restoration fences', () => {
  it('preserves the source deletion obligation when shutdown interrupts active work', async () => {
    const owner = slot({ faults: true })
    let recovered: MemoryOwner | undefined
    try {
      await owner.formationControl(selection)
      const pending = admission('r1-shutdown-source', 'I know Aster Vale.', 100)
      await owner.formationAdmit(pending)
      const step = owner.formationStep('native-hold').catch(error => error.message)
      const control = { version: formationVersion, type: 'delete-sources', operation: 'r1-shutdown-delete', scope, consentEpoch: 1, authorizationEpoch: 1, sources: [{ message: pending.event.userMessage.id, revision: 1 }] } as const
      const receipt = owner.formationReconcile({ ...control, sources: [...control.sources] }).catch(error => error.message)
      await owner.stop()
      expect(await step).toBe('worker-unavailable')
      expect(await receipt).toBe('memory-closed')
      recovered = new MemoryOwner(owner.directory.split(/[\\/]/u).at(-1)!, { catalogRoot, keyMode: 'development' })
      expect(await recovered.formationReceipt({ scope, operation: control.operation })).toMatchObject({ reason: 'unknown-operation' })
      expect(await recovered.formationReconcile({ ...control, sources: [...control.sources] })).toMatchObject({ status: 'forgotten' })
      expect(await recovered.formationReceipt({ scope, operation: pending.event.operation })).toMatchObject({ status: 'forgotten' })
      expect(await recovered.formationStep()).toMatchObject({ reason: 'queue-empty' })
      expect(await recovered.audit()).toMatchObject({ items: 0, integrity: 'ok' })
    }
    finally {
      await owner.stop()
      await recovered?.stop()
    }
  })

  it('refuses a stale backup after retiring one source and preserves unaffected current evidence', async () => {
    const owner = slot()
    let recovered: MemoryOwner | undefined
    try {
      await owner.formationControl(selection)
      const first = admission('r1-backup-remove', 'I know Aster Vale.', 100)
      const second = admission('r1-backup-keep', 'I prefer tea.', 200)
      for (const event of [first, second]) {
        await owner.formationAdmit(event)
        await owner.formationStep()
      }
      await owner.backup('backup-r1-older')
      const deletion = { version: formationVersion, type: 'delete-sources', operation: 'r1-backup-delete', scope, consentEpoch: 1, authorizationEpoch: 1, sources: [{ message: first.event.userMessage.id, revision: 1 }] } as const
      expect(await owner.formationReconcile({ ...deletion, sources: [...deletion.sources] })).toMatchObject({ status: 'forgotten' })
      await expect(owner.restore('backup-r1-older')).rejects.toThrow('stale-formation-backup')
      await owner.stop()
      recovered = new MemoryOwner(owner.directory.split(/[\\/]/u).at(-1)!, { catalogRoot, keyMode: 'development' })
      expect(await recovered.audit()).toMatchObject({ items: 1, integrity: 'ok' })
      expect(await recovered.formationReceipt({ scope, operation: first.event.operation })).toMatchObject({ status: 'forgotten' })
      expect(await recovered.formationReceipt({ scope, operation: second.event.operation })).toMatchObject({ status: 'committed' })
    }
    finally {
      await owner.stop()
      await recovered?.stop()
    }
  })
})

it('scrubs exact source hashes and content after confirmed forgetting', async () => {
  const owner = slot()
  const source = admission('r1-hash-scrub', 'I prefer lantern tea.', 100)
  try {
    await owner.formationControl(selection)
    await owner.formationAdmit(source)
    const formed = await owner.formationStep()
    const forget = { version: formationVersion, type: 'forget', operation: 'r1-hash-forget', scope, consentEpoch: 1, authorizationEpoch: 1, item: formed.item!, expectedRevision: 1 } as const
    expect(await owner.formationReconcile(forget)).toMatchObject({ status: 'forgotten' })
    await owner.stop()
    const db = new DatabaseSync(join(owner.directory, 'memory.sqlite'), { readOnly: true })
    try {
      expect(db.prepare('SELECT sha256 FROM formation_sources WHERE message = ?').get(source.event.userMessage.id)).toEqual({ sha256: null })
      expect(db.prepare('SELECT event, content FROM formation_receipts WHERE operation = ?').get(source.event.operation)).toEqual({ event: null, content: null })
    }
    finally {
      db.close()
    }
    for (const name of readdirSync(owner.directory)) {
      if (/\.sqlite(?:-wal|-shm)?$/u.test(name)) {
        const bytes = readFileSync(join(owner.directory, name))
        expect(bytes.includes(source.content)).toBe(false)
        expect(bytes.includes(source.event.userMessage.sha256)).toBe(false)
      }
    }
  }
  finally {
    await owner.stop()
  }
})
