import { admitClassification } from '../classification/admission'
import { bounds, interpretMemory } from './interpret'

export const provenanceContract = 'classification-r1/provenance/1.0.0'
const maxLineage = 32
const issuedNormal = new WeakSet()

export function sameScope(a, b) {
  return !!a && !!b && a.userId === b.userId && a.characterId === b.characterId
}

export function scopeKey(scope) {
  return JSON.stringify([scope.userId, scope.characterId])
}

function envelope(source, ref, scope) {
  return !!source && source.id === ref.id && source.revision === ref.revision
    && Number.isSafeInteger(source.revision) && source.revision > 0 && sameScope(source.scope, scope)
    && source.provenance === 'verified' && Number.isFinite(source.observedAt)
    && ['active', 'superseded', 'closed'].includes(source.state)
    && typeof source.text === 'string' && source.text.length <= bounds.textUnits
}

export function admitSource(ref, { scope, read, allowedHistorical = false }) {
  const visiting = new Set()
  const checked = new Map()
  function visit(pointer) {
    if (!pointer || typeof pointer.id !== 'string' || !Number.isSafeInteger(pointer.revision))
      return { label: 'quarantine' }
    const key = JSON.stringify([pointer.id, pointer.revision])
    if (visiting.has(key) || checked.size + visiting.size >= maxLineage)
      return { label: 'quarantine' }
    if (checked.has(key))
      return checked.get(key)
    const source = read(pointer.id)
    if (!envelope(source, pointer, scope) || (!allowedHistorical && source.state !== 'active'))
      return { label: 'quarantine' }
    visiting.add(key)
    const parents = source.parents ?? []
    const lineage = Array.isArray(parents) && parents.length < maxLineage ? parents.map(visit) : [{ label: 'quarantine' }]
    visiting.delete(key)
    const labels = lineage.map(item => item.label)
    const label = labels.some(item => !['normal', 'sensitive'].includes(item))
      ? 'quarantine'
      : admitClassification(source, labels)
    const receipt = { label, source: label === 'normal' ? source : undefined }
    checked.set(key, receipt)
    return receipt
  }
  const receipt = visit(ref)
  if (receipt.label !== 'normal')
    return Object.freeze(receipt)
  const { id, revision, text, state, validFrom, validTo, observedAt, roles, origin, provenance } = receipt.source
  const admitted = Object.freeze({ label: 'normal', source: Object.freeze({ id, revision, text, state, validFrom, validTo, observedAt, origin, provenance, reviewedLabel: 'normal', scope: Object.freeze({ userId: scope.userId, characterId: scope.characterId }), roles: Object.freeze({ speaker: roles?.speaker, addressee: roles?.addressee }) }) })
  issuedNormal.add(admitted)
  return admitted
}

// A source-bound derivative shares the source admission, including parent taint.
export function commonDerivatives(receipt, env) {
  if (!issuedNormal.has(receipt))
    return []
  const interpretation = interpretMemory(receipt.source, { ...env, context: [] })
  const { id, revision, scope } = receipt.source
  return interpretation.frames.filter(frame => frame.kind === 'provisional-claim').flatMap((frame) => {
    return [
      { kind: 'relation', value: frame.relation, source: { id, revision, scope }, span: frame.relationSpan },
      ...frame.mentions.filter(item => item.kind === 'name' && item.candidates.length === 1)
        .map(item => ({ kind: 'mention', value: item.span.text, source: { id, revision, scope }, span: item.span })),
    ]
  })
}
