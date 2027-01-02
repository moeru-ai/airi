import { matchKey } from '../../classification/evidence'
import { clauses, hits, lex, span, syntax } from './language-v4'

const conditional = ['if', 'अगर', 'যদি', 'agar']
const conditionOnly = ['would', 'もし', 'unless', 'provided', 'assuming']
const types = new Map([
  ['for the benefit of', 'beneficiary'],
  ['for the purpose of', 'purpose'],
  ['only for', 'restriction'],
  ['for', 'for-phrase'],
  ['at', 'at-phrase'],
  ['in', 'setting-phrase'],
  ['during', 'time-phrase'],
])
const unsupported = [
  'with',
  'among',
  'around',
  'near',
  'after',
  'before',
  'since',
  'until',
  'by',
  'on',
  'to',
  'from',
  'about',
  'under',
  'without',
  'except',
  'only',
  'whenever',
  'when',
  'because',
  'each',
  'every',
  'indoors',
  'outdoors',
  'locally',
  'privately',
  'publicly',
  'usually',
  'sometimes',
  'always',
  'के लिए',
  'জন্য',
  'ため',
]
const scopeWords = ['and', 'or', 'who', 'which', 'that', 'whoever', 'whose', 'then', 'because', 'और', 'या', 'এবং', 'অথবা']
const contextWords = [...syntax.pronoun, ...syntax.speaker, ...syntax.addressee, 'him', 'her', 'them', 'me', 'us', 'my', 'our', 'your', 'their', 'this', 'there']
const cueForms = [...types.keys(), ...unsupported, ...conditional, ...conditionOnly]
const atom = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} _:+/-]{0,79}$/u
const year = /\bin\s+(?:19|20)\d{2}(?!\p{N})/iu
const accessCompound = /\b(?:read|write|append|execute)-only\b/giu
const markerPriority = (a, b) => a.start - b.start || b.end - a.end

function trimRange(text, start, end) {
  const fragment = text.slice(start, end)
  const value = fragment.trim()
  const left = start + (value ? fragment.indexOf(value) : 0)
  return [left, left + value.length]
}

function item(source, clause, cue, start, end, type, aliases) {
  const [left, right] = trimRange(clause.text, start, end)
  const text = clause.text.slice(left, right)
  const names = aliases.filter(alias => hits(text, [alias.form]).length)
  const exact = names.filter(alias => matchKey(alias.form) === matchKey(text))
  const ids = [...new Set(exact.map(alias => alias.id))]
  const ambiguousEntity = names.length > 0 && (exact.length !== names.length || ids.length !== 1)
  const scoped = hits(text, [...contextWords, ...scopeWords, ...syntax.report, ...syntax.possible, ...syntax.plan, ...syntax.objectQuestion]).length
  const acceptable = type && atom.test(text) && !scoped && !ambiguousEntity
    && (type === 'condition' || (!year.test(text) && !hits(text, syntax.timeVague).length))
    && (type === 'condition' ? lex(text).length >= 2 && !names.length : !hits(text, syntax.negate).length)
  return {
    kind: type ?? 'unresolved',
    cue: cue.form,
    state: acceptable ? 'bounded' : 'unresolved',
    ...(acceptable ? { value: ids.length ? { entityId: ids[0] } : { literal: matchKey(text) } } : {}),
    cueSpan: span(source, clause.start + cue.start, clause.start + cue.end),
    valueSpan: span(source, clause.start + left, clause.start + right),
  }
}

export function qualifiersFor(source, clause, relation, aliases, query) {
  if (clause.hasQuote)
    return { core: clause, items: [] }
  // Only stored statements exempt access modes such as 'read-only' from the qualifier grammar.
  const compounds = query ? [] : [...clause.text.matchAll(accessCompound)]
  const cues = hits(clause.text, cueForms).filter(cue => cue.form !== 'only'
    || !compounds.some(match => cue.start === match.index + match[0].length - 4))
  const items = []
  const units = clause.text.split('')
  const leading = cues.find(cue => cue.start === 0)
  const first = cues.find(cue => cue.start === 0 && conditional.includes(cue.form))
  const comma = first && clause.text.search(/[,，、]/u)
  if (first && comma > first.end && relation?.start > comma) {
    const nested = cues.some(cue => cue.start >= first.end && cue.start < comma)
    items.push(item(source, clause, first, first.end, comma, nested ? undefined : 'condition', aliases))
    units.fill(' ', 0, comma + 1)
  }
  if (relation) {
    const after = cues.filter(cue => cue.start >= relation.end && (cue.form !== 'in'
      || year.exec(clause.text.slice(cue.start))?.index !== 0)).sort(markerPriority)
    const suffix = after.filter((cue, index) => !after.slice(0, index).some(prior => prior.end > cue.start))
    for (const [index, cue] of suffix.entries()) {
      const end = suffix[index + 1]?.start ?? clause.text.length
      const prefix = clause.text.slice(relation.end, cue.start)
      const negatedCue = hits(prefix, syntax.negate).some(hit => !prefix.slice(hit.end).trim())
      const type = negatedCue ? undefined : types.get(cue.form) ?? (conditional.includes(cue.form) ? 'condition' : undefined)
      items.push(item(source, clause, cue, cue.end, end, type, aliases))
    }
    if (suffix.length)
      units.fill(' ', suffix[0].start)
    const before = cues.filter(cue => ['के लिए', 'জন্য', 'ため'].includes(cue.form)
      && cue.start < relation.start && (!first || !(comma > first.end) || cue.start > comma))
    for (const cue of before)
      items.push(item(source, clause, cue, cue.end, relation.start, undefined, aliases))
  }
  if (leading && !first && relation && leading.start < relation.start) {
    const delimiter = clause.text.search(/[,，、]/u)
    items.unshift(item(source, clause, leading, leading.end, delimiter > leading.end ? delimiter : relation.start, undefined, aliases))
  }
  if (first && !items.some(entry => entry.cueSpan.start === clause.start)) {
    // An incomplete fronted condition stays visible to the R1 modality parser.
    items.unshift(item(source, clause, first, first.end, clause.text.length, undefined, aliases))
  }
  const duplicate = new Set()
  for (const entry of items) {
    if (duplicate.has(entry.kind))
      entry.state = 'unresolved'
    duplicate.add(entry.kind)
  }
  return { core: { ...clause, text: units.join('') }, items }
}

export function scopedClauses(source) {
  const pieces = []
  for (const piece of clauses(source)) {
    const prior = pieces.at(-1)
    const leading = hits(piece.text, cueForms).some(cue => cue.start === 0)
      || /^not\s+(?:for|with|when|at|in)\b/iu.test(piece.text)
    const completeCondition = piece.question || /[,，、]/u.test(piece.text)
    if (prior && leading && !completeCondition) {
      const whole = span(source, prior.start, piece.end)
      pieces[pieces.length - 1] = { ...prior, ...whole, detachedModifier: true }
    }
    else {
      pieces.push(piece)
    }
  }
  return pieces
}

export function qualifierSignature(items) {
  if (items.some(item => item.state !== 'bounded'))
    return null
  return JSON.stringify(items.map(item => [
    item.kind,
    item.kind === 'condition' ? 'if' : item.cue,
    item.value,
  ]).sort((a, b) => a[0].localeCompare(b[0], 'en')))
}

export function compatibleQualifiers(query, evidence) {
  const signature = qualifierSignature(query)
  return signature !== null && signature === qualifierSignature(evidence)
}
