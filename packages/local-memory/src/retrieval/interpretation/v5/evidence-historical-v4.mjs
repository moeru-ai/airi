import { temporalEligibility, validate } from '../../classification/evidence'
import { recordKey } from '../../evidence/contract'
import { interpretMemory } from './interpret-historical-v4'
import { compatibleQualifiers, qualifierSignature } from './qualifiers-compound-v4'

export function formEvidence(source, env, scope) {
  const formation = interpretMemory(source, { ...env, context: [] })
  const key = recordKey(source)
  const records = formation.frames.flatMap((frame) => {
    if (!['provisional-claim', 'episode'].includes(frame.kind))
      return []
    const signature = qualifierSignature(frame.qualifiers)
    const claim = frame.kind === 'episode'
      ? undefined
      : {
          subject: frame.anchor.id,
          relation: frame.relation,
          object: frame.object,
          modality: frame.modality,
          polarity: frame.polarity,
          qualifiers: { scope: signature },
        }
    return [{
      id: key,
      source,
      revision: source.revision,
      scope,
      visibility: 'normal',
      frame,
      state: frame.time.mode !== 'current' && source.state === 'active' ? 'closed' : source.state,
      validFrom: source.validFrom ?? frame.time.start,
      validTo: source.validTo ?? frame.time.end,
      evidenceKey: claim
        ? JSON.stringify([claim.subject, claim.relation, claim.object, claim.modality, claim.polarity, signature])
        : JSON.stringify([key, frame.clause.start]),
      claim,
      episode: frame.episode,
    }]
  })
  const surviving = records.filter(row => !row.claim || !records.some(fix => fix.claim && fix.frame.lifecycle === 'correction'
    && fix.state === 'active' && fix.frame.clause.start > row.frame.clause.start && fix.claim.subject === row.claim.subject
    && fix.claim.relation === row.claim.relation && fix.claim.modality === row.claim.modality
    && fix.claim.qualifiers.scope === row.claim.qualifiers.scope))
  return { formation, records: surviving }
}

function contradictionKey(row) {
  const { subject, relation, object, modality, qualifiers } = row.claim
  return JSON.stringify([subject, relation, object, modality, qualifiers.scope])
}

export function validateEvidence(typed, records, edgeRecords) {
  const decisions = []
  const timeGrounded = records.filter((row) => {
    const pass = temporalEligibility(row, typed.time)
    if (!pass)
      decisions.push({ key: row.id, verdict: 'temporal' })
    return pass
  })
  const qualified = timeGrounded.filter((row) => {
    const pass = compatibleQualifiers(typed.qualifiers ?? [], row.frame.qualifiers)
    if (!pass)
      decisions.push({ key: row.id, verdict: 'qualifier' })
    return pass
  })
  const polarities = new Map()
  for (const row of qualified.filter(item => item.claim)) {
    const group = contradictionKey(row)
    const current = polarities.get(group) ?? new Set()
    current.add(row.claim.polarity)
    polarities.set(group, current)
  }
  const usable = qualified.filter((row) => {
    const pass = !row.claim || polarities.get(contradictionKey(row)).size === 1
    if (!pass)
      decisions.push({ key: row.id, verdict: 'conflicting_polarity' })
    return pass
  })
  const edges = edgeRecords.filter(({ claim, frame }) => claim?.relation === typed.edgeRelation
    && claim.polarity === 'positive' && claim.modality === 'asserted' && !frame.qualifiers.length
    && frame.participantRoles.object === typed.anchor.id)
    .map(row => ({ ...row, from: typed.anchor.id, to: row.claim.subject, relation: row.claim.relation, verified: true }))
  const qualifiers = typed.intent === 'claim' ? { scope: qualifierSignature(typed.qualifiers) } : undefined
  const result = validate({ ...typed, qualifiers }, usable, edges)
  // Retain individual decisions as well as the aggregate from the accepted validator.
  const accepted = new Map()
  for (const row of usable) {
    const verdict = validate({ ...typed, qualifiers }, [row], edges)
    const proof = verdict.ranked[0]
    decisions.push({ key: row.id, spanStart: row.frame.clause.start, verdict: proof?.kind ?? Object.keys(verdict.rejected)[0] ?? verdict.reason })
    if (proof)
      accepted.set(JSON.stringify([proof.id, proof.evidenceKey]), row)
  }
  const seen = new Set()
  const ranked = result.ranked.flatMap((proof) => {
    if (seen.has(proof.id))
      return []
    seen.add(proof.id)
    const row = accepted.get(JSON.stringify([proof.id, proof.evidenceKey]))
    const { source, frame, claim } = row
    const range = span => ({ start: span.start, end: span.end })
    return [{ proof, key: proof.id, slot: claim ? JSON.stringify([claim.subject, claim.relation, claim.qualifiers.scope]) : proof.evidenceKey, evidence: { id: source.id, scope: source.scope, revision: source.revision, proof: proof.kind, span: range(frame.clause), text: source.text.slice(frame.clause.start, frame.clause.end), ...(typed.time.mode !== 'current' ? { temporal: { observedAt: source.observedAt, validFrom: source.validFrom, validTo: source.validTo ?? null } } : {}), qualifierSpans: frame.qualifiers.map(q => ({ kind: q.kind, cue: range(q.cueSpan), value: range(q.valueSpan) })), ...(proof.kind === 'association'
      ? { edges: edges.filter(edge => edge.to === claim.subject
        && temporalEligibility(edge, typed.time)).slice(0, 1).map(edge => ({ id: edge.source.id, scope: edge.source.scope, revision: edge.source.revision, span: range(edge.frame.clause), text: edge.source.text.slice(edge.frame.clause.start, edge.frame.clause.end) })) }
      : {}) } }]
  })
  return { ranked, decisions, reason: result.reason, rejected: result.rejected }
}
