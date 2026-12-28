const MAX_NEIGHBORS = 24

export function matchKey(text) {
  return text.normalize('NFC').toLowerCase().normalize('NFC').trim().replace(/\s+/gu, ' ')
}

export function terms(text, locale = 'und') {
  const segmenter = new Intl.Segmenter(locale, { granularity: 'word' })
  return new Set([...segmenter.segment(matchKey(text))]
    .filter(part => part.isWordLike)
    .map(part => part.segment))
}

export function verifiedAlias(name, aliases, { scope, kind }) {
  const exact = aliases.filter(alias => alias.verified && alias.scope === scope
    && alias.kind === kind && matchKey(alias.form) === matchKey(name))
  const ids = [...new Set(exact.map(alias => alias.id))]
  if (ids.length === 1)
    return { state: 'resolved', id: ids[0] }
  return { state: ids.length > 1 ? 'ambiguous' : 'ungrounded' }
}

export function coreference(antecedents) {
  const bestById = new Map()
  for (const { id, binding, compatible, grounded } of antecedents) {
    if (!compatible || !grounded || !Number.isFinite(binding) || binding <= 0 || binding > 1)
      continue
    bestById.set(id, Math.max(binding, bestById.get(id) ?? 0))
  }
  const ordered = [...bestById].sort((a, b) => b[1] - a[1])
  const mass = ordered.reduce((sum, [, binding]) => sum + binding, 0.25)
  const [id, best = 0] = ordered[0] ?? []
  const second = ordered[1]?.[1] ?? 0
  if (best / mass >= 0.72 && (best - second) / mass >= 0.25)
    return { state: 'resolved', id }
  if (best / mass >= 0.30 && second / mass >= 0.25 && (best - second) / mass < 0.25)
    return { state: 'ambiguous' }
  return { state: 'ungrounded' }
}

export function temporalEligibility(record, time) {
  const from = record.validFrom ?? -Infinity
  const to = record.validTo ?? Infinity
  if (!(from < to))
    return false
  if (time.mode === 'current')
    return record.state === 'active' && from <= time.asOf && time.asOf < to
  if (!['active', 'superseded', 'closed'].includes(record.state))
    return false
  if (time.mode === 'as-of')
    return from <= time.asOf && time.asOf < to
  return time.mode === 'window' && time.start < time.end && from < time.end && time.start < to
}

function slotVerdict(claim, query, subject) {
  if (claim.subject !== subject)
    return 'entity_mismatch'
  if (claim.relation !== query.relation)
    return 'predicate_mismatch'
  if (query.object !== undefined && query.object !== claim.object)
    return 'object_mismatch'
  if (query.polarity !== undefined && query.polarity !== claim.polarity)
    return 'polarity_mismatch'
  if (query.modality !== undefined && query.modality !== claim.modality)
    return 'modality_mismatch'
  return Object.entries(query.qualifiers ?? {}).every(([key, value]) => claim.qualifiers?.[key] === value)
    ? 'claim'
    : 'qualifier_mismatch'
}

function episodeVerdict(episode, query, subject) {
  if (episode.participant !== subject)
    return 'entity_mismatch'
  if (episode.eventRole !== query.eventRole || episode.mode !== query.episodeMode)
    return 'pragmatic_mismatch'
  const cues = new Set(query.spanCues.map(matchKey))
  const span = terms(episode.evidenceSpan, episode.locale)
  if (cues.size < 2 || ![...cues].every(cue => span.has(cue)))
    return 'insufficient_span'
  return 'episode'
}

function relationTargets(query, edges) {
  const targets = new Map()
  const eligible = edges.filter(edge => edge.from === query.anchor.id && edge.relation === query.edgeRelation
    && edge.verified && edge.scope === query.scope && edge.visibility === 'normal'
    && temporalEligibility(edge, query.time))
  if (eligible.length > MAX_NEIGHBORS)
    return { reason: 'ambiguous', targets }
  for (const edge of eligible)
    targets.set(edge.to, 0.65 / (1 + Math.log(Math.max(1, edge.degree ?? eligible.length))))
  if (targets.size > 1 && query.targetCardinality !== 'set')
    return { reason: 'ambiguous', targets }
  return { targets }
}

export function validate(query, eligibleCandidates, eligibleEdges = []) {
  if (!['claim', 'episode', 'association'].includes(query.intent))
    return { reason: 'no_evidence', ranked: [], rejected: {} }
  if (query.anchor.state !== 'resolved')
    return { reason: query.anchor.state, ranked: [], rejected: {} }

  const path = query.intent === 'association' ? relationTargets(query, eligibleEdges) : undefined
  if (path?.reason)
    return { reason: path.reason, ranked: [], rejected: {} }

  const proofs = []
  const rejected = {}
  for (const record of eligibleCandidates) {
    const subject = record.claim?.subject ?? record.episode?.participant
    const target = path?.targets.has(subject) ? subject : undefined
    let verdict
    if (record.scope !== query.scope || record.visibility !== 'normal')
      verdict = 'policy'
    else if (!temporalEligibility(record, query.time))
      verdict = 'temporal'
    else if (path && target === undefined)
      verdict = 'missing_link'
    else if (query.intent === 'episode' && record.episode)
      verdict = episodeVerdict(record.episode, query, query.anchor.id)
    else if (query.intent !== 'episode' && record.claim)
      verdict = slotVerdict(record.claim, query, target ?? query.anchor.id)
    else
      verdict = 'insufficient_evidence'

    if (verdict === 'claim' || verdict === 'episode') {
      proofs.push({
        id: record.id,
        revision: record.revision,
        kind: path ? 'association' : verdict,
        evidenceKey: record.evidenceKey,
        utility: path ? path.targets.get(target) : 1,
        tokenCost: record.tokenCost,
      })
    }
    else {
      rejected[verdict] = (rejected[verdict] ?? 0) + 1
    }
  }
  proofs.sort((a, b) => b.utility - a.utility || (a.id < b.id ? -1 : Number(a.id > b.id)))
  return { reason: proofs.length ? 'supported' : 'no_evidence', ranked: proofs, rejected }
}

export function packEvidence(ranked, { budget, shadowPrice, workingEvidenceKeys }) {
  const seen = new Set(workingEvidenceKeys)
  const selected = []
  let remaining = Math.min(4096, budget)
  for (const proof of ranked) {
    if (!Number.isInteger(proof.tokenCost) || proof.tokenCost <= 0 || proof.tokenCost > remaining
      || proof.utility <= proof.tokenCost * shadowPrice || seen.has(proof.evidenceKey)) {
      continue
    }
    seen.add(proof.evidenceKey)
    selected.push(proof)
    remaining -= proof.tokenCost
  }
  return selected
}
