export function planRecall(typed, mode) {
  if (['claim', 'episode', 'association'].includes(typed.intent))
    return 'complete'
  if (typed.intent === 'ambiguous')
    return 'ambiguous'
  if (typed.intent === 'none')
    return 'no-recall-needed'
  const frame = typed.frames?.[0]
  if (!mode || typed.intent !== 'unsupported' || typed.frames.length !== 1 || !frame
    || (!frame.clause.question && !frame.relation)
    || !typed.time || typed.time.mode === 'unknown' || frame.clause.hasQuote
    || frame.issues.some(issue => ['negation_scope', 'modality_scope', 'qualifier_scope', 'time'].includes(issue))
    || (!frame.mentions.length && !frame.relation)) {
    return 'unsupported'
  }
  return 'search-only'
}
