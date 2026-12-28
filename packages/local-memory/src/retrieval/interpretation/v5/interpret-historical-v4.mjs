import { coreference, matchKey, terms } from '../../classification/evidence'
import { clauses, hits, lex, nameHits, relationHits, span, syntax } from './language-v4'
import { qualifiersFor, scopedClauses } from './qualifiers-compound-v4'

export const interpretationContract = 'classification-r2/1.0.0'
export const bounds = Object.freeze({ textUnits: 1024, contextTurns: 4, aliases: 64, clauses: 12 })
const participantParticles = /^(?:[はがをのに]|को|ने|কে)/u
const simpleValue = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._+/#'’:-]{0,79}$/u
const clauseConnective = /\b(?:and|or|because|when|that|though|unless|whether|neither|nor)\b|そして|または/u
const hasConnective = text => clauseConnective.test(text) || hits(text, ['और', 'या', 'এবং', 'অথবা']).length > 0
const explicitYear = /\bin\s+((?:19|20)\d{2})(?!\p{N})|(?<!\p{N})((?:19|20)\d{2})(?:年|\s+में|\s+সালে)/giu
const obviousStem = /^[a-z][a-z-]{2,23}$/iu

function position(clause, hit) {
  return { ...clause, start: clause.start + hit.start + (clause.spanOffset ?? 0), end: clause.start + hit.end + (clause.spanOffset ?? 0), text: clause.text.slice(hit.start, hit.end) }
}

function mentions(clause, aliases, roleIds) {
  const bySpan = new Map()
  const forms = [
    ...aliases.map(alias => ({ ...alias, kind: 'name' })),
    ...syntax.pronoun.map(form => ({ form, kind: 'pronoun' })),
    ...syntax.speaker.map(form => ({ form, kind: 'speaker', id: roleIds.speaker })),
    ...syntax.addressee.map(form => ({ form, kind: 'addressee', id: roleIds.addressee })),
  ]
  for (const item of forms) {
    for (const hit of item.kind === 'name' ? nameHits(clause.text, item.form) : hits(clause.text, [item.form])) {
      const key = JSON.stringify([hit.start, hit.end, item.kind])
      const result = bySpan.get(key) ?? { ...hit, span: position(clause, hit), kind: item.kind, candidates: [] }
      if (item.id && !result.candidates.includes(item.id))
        result.candidates.push(item.id)
      bySpan.set(key, result)
    }
  }
  const ordered = [...bySpan.values()].sort((a, b) => a.start - b.start || b.end - a.end)
  return ordered.filter(item => !ordered.some(other => other.start <= item.start && other.end >= item.end
    && (other.start < item.start || other.end > item.end) && other.kind === 'name'))
}

function temporal(text, now, observedAt) {
  const years = [...new Set([...text.matchAll(explicitYear)].map(value => value[1] ?? value[2]))]
  if (years.length > 1 || hits(text, syntax.timeVague).length)
    return { mode: 'unknown' }
  if (years.length === 1) {
    const year = Number(years[0])
    return { mode: 'window', start: Temporal.Instant.from(`${year}-01-01T00:00:00Z`).epochMilliseconds, end: Temporal.Instant.from(`${year + 1}-01-01T00:00:00Z`).epochMilliseconds }
  }
  const past = hits(text, syntax.past).length
  if (past && hits(text, syntax.now).length)
    return { mode: 'unknown' }
  if (past)
    return { mode: 'historical', end: observedAt ?? now }
  return { mode: 'current', asOf: now }
}

function markers(text) {
  const scan = kind => hits(text, syntax[kind])
  const negatives = scan('negate')
  const modalities = ['report', 'hypothetical', 'possible', 'plan'].filter(kind => scan(kind).length)
  return {
    polarity: negatives.length > 1 ? 'unknown' : negatives.length ? 'negative' : 'positive',
    modality: modalities[0] ?? 'asserted',
    nestedModality: modalities.length > 1,
    negation: negatives,
    correction: scan('correction').length > 0,
  }
}

function clean(text) {
  const edits = [
    ...['negate', 'plan', 'possible', 'hypothetical', 'past', 'now', 'correction', 'recall'].flatMap(kind => hits(text, syntax[kind])),
    ...[...text.matchAll(explicitYear)].map(hit => ({ start: hit.index, end: hit.index + hit[0].length })),
  ]
  const units = text.split('')
  for (const edit of edits) units.fill(' ', edit.start, edit.end)
  return units.join('').trim().replace(participantParticles, '').trim().replace(/^(?:ko|ne)\s+|^(?:ko|ne)$|^[はがをのに]+|[をがに]+$/gu, '').trim().replace(/(?:[\s,、]|です|है|हैं|करता है|करती है|করত|করে)+$/u, '').trim().replace(/^[,、]+\s*/u, '')
}

function precedingContext(turns, aliases) {
  const last = turns.at(-1)
  if (!last || /["“「『]/u.test(last.text))
    return []
  const previousClauses = clauses(last)
  if (previousClauses.length !== 1)
    return []
  const found = mentions({ ...previousClauses[0], spanOffset: last.spanOffset }, aliases, last.roles ?? {})
  return found.filter(item => item.kind === 'name').flatMap(item => item.candidates.map(id => ({
    id,
    binding: 1,
    compatible: true,
    grounded: true,
    span: item.span,
  })))
}

function anchorFor(subject, antecedents, opaqueSubject) {
  if (opaqueSubject)
    return { state: 'ungrounded' }
  if (subject?.kind === 'pronoun')
    return coreference(antecedents)
  if (subject?.candidates.length === 1)
    return { state: 'resolved', id: subject.candidates[0] }
  return { state: subject?.candidates.length > 1 ? 'ambiguous' : 'ungrounded' }
}

function openRelation(clause, subject, query) {
  if (!subject || /\P{ASCII}/u.test(clause.text))
    return undefined
  const tail = clause.text.slice(subject.end)
  const remainder = tail.replace(/^\s+(?:(?:did|does|do|will|might|not)\s+)*/iu, '')
  const token = lex(remainder)[0]
  if (!token || !obviousStem.test(token.key) || ['was', 'are', 'has', 'does', 'did', 'never', 'only', 'used', 'been', 'and', 'but', 'the'].includes(token.key))
    return undefined
  const start = subject.end + tail.length - remainder.length + token.start
  return { key: `lex:${token.key}`, start, end: start + token.end, form: token.key, open: true, query }
}

function parseClause(source, original, env, query, predicateScript = false) {
  const oldAux = hits(original.text, ['used to'])
  const relationsIn = text => relationHits(text).filter(hit => !oldAux.some(aux => hit.start === aux.start && hit.end < aux.end))
  const originalRelations = relationsIn(original.text)
  const baseRelation = originalRelations[0]
  const { core: clause, items: scoped } = qualifiersFor(source, original, baseRelation, env.aliases)
  const people = mentions(clause, env.aliases, source.roles ?? {})
  const subject = people[0]
  const frame = clause.text === original.text ? originalRelations : relationsIn(clause.text)
  const relation = frame[0] ?? openRelation(clause, subject, query)
  const qualifiers = markers(clause.text)
  const scriptProbe = predicateScript ? relation?.form ?? '' : clause.text
  const isJapanese = (predicateScript
    ? /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
    : /[\p{Script=Hiragana}\p{Script=Katakana}]/u).test(scriptProbe)
  const isPostposed = isJapanese || /[\p{Script=Devanagari}\p{Script=Bengali}]/u.test(scriptProbe)
    || (!!relation && /^(?:pasand|istemal|gaya|dekha|suggest kiya|zikr)$/u.test(relation.form))
  const prefix = subject && clause.text.slice(0, subject.start)
  // Standalone interrogative pronouns do not contribute a qualifier.
  const nominalQuestion = predicateScript === 'context-ellipsis' && query && !env.context.some(turn => turn.text)
    && /^(?:what|which)\s+ones?\s+(?:did|do|does)\s*$/iu.test(prefix?.trim() ?? '')
  const opaqueSubject = !!(subject && ((relation && relation.start < subject.end)
    || (clean(prefix).length > 0 && !nominalQuestion && !/^\s*(?:remember|tell me)\s*$/iu.test(prefix))))
  const contextual = (predicateScript === 'context' || predicateScript === 'context-ellipsis') && query && isJapanese && clause.question
    && !subject && !clause.hasQuote && !hasConnective(clause.text) && !clause.detachedModifier
    && scoped.every(item => item.state === 'bounded') && env.context.length > 0
    && env.context.every(turn => clauses(turn).length === 1 && !/["“「『]/u.test(turn.text))
  const antecedents = subject?.kind === 'pronoun'
    ? precedingContext(env.context, env.aliases)
    : contextual ? env.context.flatMap(turn => precedingContext([turn], env.aliases)) : []
  const anchor = contextual ? coreference(antecedents) : anchorFor(subject, antecedents, opaqueSubject)
  const omitted = Boolean(contextual && anchor.state === 'resolved')
  const time = temporal(clause.text, env.now, query ? undefined : source.observedAt)
  const relationSpan = relation && position(clause, relation)
  const rawValue = !relation || (!subject && !omitted)
    ? ''
    : isPostposed ? clause.text.slice(subject?.end ?? 0, relation.start) : clause.text.slice(relation.end)
  const cleanValue = clean(qualifiers.negation.filter(hit => hit.start >= (relation?.end ?? Infinity))
    .reduceRight((value, hit) => isPostposed
      ? value
      : value.slice(0, hit.start - relation.end)
        + ' '.repeat(hit.end - hit.start) + value.slice(hit.end - relation.end), rawValue))
  const namedObject = people.find(item => item.start > subject?.start && item.candidates.length === 1
    && matchKey(item.span.text) === matchKey(cleanValue))
  const object = simpleValue.test(cleanValue) ? namedObject?.candidates[0] ?? matchKey(cleanValue) : undefined
  const roleSeparation = people.length <= 1 || (people.length === 2 && !!namedObject)
  const issues = []
  if (!relation)
    issues.push('relation')
  if (relation?.open)
    issues.push('open_lexical_relation')
  if (anchor.state !== 'resolved')
    issues.push(anchor.state)
  if (frame.length > 1 || !roleSeparation || hasConnective(clause.text))
    issues.push('clause_scope')
  if (!isPostposed && subject && relation && clean(clause.text.slice(subject.end, relation.start)).length)
    issues.push('subject_predicate_scope')
  if (qualifiers.polarity === 'unknown')
    issues.push('negation_scope')
  const tail = relation && clause.text.slice(relation.end).trim()
  const historicalCopula = !query && time.mode === 'historical'
    && ['closed', 'superseded'].includes(source.state) && /^(?:でした|だった)$/u.test(tail)
  if (isJapanese && relation && !historicalCopula && !/^(?:です|[かのねよ]|のか|ない|なかった|予定)*$/u.test(tail))
    issues.push('predicate_scope')
  if (qualifiers.nestedModality || hits(clause.text, ['not only', 'no longer', 'not sure', 'never without', 'not necessarily']).length)
    issues.push('modality_scope')
  if (clause.hasQuote)
    issues.push(clause.unclosedQuote ? 'unclosed_quote' : 'quotation')
  if (time.mode === 'unknown')
    issues.push('time')
  if (scoped.some(item => item.state !== 'bounded') || original.detachedModifier)
    issues.push('qualifier_scope')
  if (!query && !object)
    issues.push('object')
  const objectInfix = isPostposed
    ? (subject || omitted) && relation && [subject?.end ?? 0, relation.start]
    : relation && [relation.end, clause.text.length]
  const valueText = objectInfix ? clause.text.slice(...objectInfix) : ''
  const valueStart = objectInfix && objectInfix[0] + valueText.length - valueText.trimStart().length
  const valueEnd = objectInfix && objectInfix[0] + valueText.trimEnd().length
  const rawSpan = valueStart < valueEnd ? span(source, clause.start + valueStart, clause.start + valueEnd) : undefined
  return {
    clause: original,
    qualifiers: scoped,
    mentions: people,
    subject: subject?.span,
    anchor,
    antecedents,
    omittedSubject: omitted,
    relation: relation?.key,
    relationSpan,
    object,
    objectSpan: object ? rawSpan : undefined,
    participantRoles: { subject: anchor.id, object: namedObject?.candidates[0] },
    time,
    polarity: qualifiers.polarity,
    negationSpans: qualifiers.negation.map(hit => position(clause, hit)),
    modality: qualifiers.modality,
    correction: qualifiers.correction,
    confidence: issues.length ? 'uncertain' : 'supported-pattern',
    issues,
  }
}

function guard(source, env) {
  return typeof source?.text === 'string' && source.text.length <= bounds.textUnits
    && Array.isArray(env.aliases) && env.aliases.length <= bounds.aliases
    && Array.isArray(env.context) && env.context.length <= bounds.contextTurns
    && Number.isFinite(env.now)
}

export function interpretQuery(source, env, predicateScript = false) {
  if (!guard(source, env))
    return { intent: 'unsupported', reason: 'input_bound', frames: [] }
  const parsed = scopedClauses(source)
  if (parsed.length > bounds.clauses)
    return { intent: 'unsupported', reason: 'input_bound', frames: [] }
  const recalled = parsed.filter(clause => clause.question || hits(clause.text, syntax.recall).length)
  if (recalled.length !== 1)
    return { intent: recalled.length ? 'ambiguous' : 'none', frames: [], reason: recalled.length ? 'multiple_intents' : 'no_recall_intent' }
  const clause = recalled[0]
  const localEnv = parsed.length === 2 && recalled[0] === parsed[1]
    ? { ...env, context: [{ ...source, text: parsed[0].text, spanOffset: parsed[0].start }] }
    : env
  const frame = parseClause(source, clause, localEnv, true, predicateScript)
  const association = /^what\s{1,32}did\s{1,32}(.{1,160}?)['’]s\s{1,32}(mentor|instructor)\s{1,32}recommend$/iu.exec(clause.text)
  const teacher = /^what\s{1,32}did\s{1,32}the\s{1,32}person\s{1,32}who\s{1,32}taught\s{1,32}(.{1,160}?)\s{1,32}recommend$/iu.exec(clause.text)
  if ((association || teacher) && !frame.qualifiers.length && !clause.detachedModifier && frame.mentions.length === 1 && frame.mentions[0].candidates.length === 1) {
    const mention = frame.mentions[0]
    if (matchKey((association ?? teacher)[1]) === matchKey(mention.span.text)) {
      return { intent: 'association', anchor: { state: 'resolved', id: mention.candidates[0] }, relation: 'recommend', edgeRelation: teacher || association[2].toLowerCase() === 'instructor' ? 'instruct' : 'mentor', expectedRole: 'object', time: frame.time, polarity: 'positive', modality: 'asserted', frames: [{ ...frame, confidence: 'supported-pattern', issues: [], relation: 'recommend', relationSpan: position(clause, relationHits(clause.text).at(-1)), anchor: { state: 'resolved', id: mention.candidates[0] }, participantRoles: { subject: mention.candidates[0] } }] }
    }
  }
  const episode = /^what\s{1,32}happened\s{1,32}(?:at|during)\s{1,32}(\S.*)$/iu.exec(clause.text)
  if (episode && !frame.qualifiers.length && !clause.detachedModifier && frame.anchor.state === 'ungrounded') {
    const mention = frame.mentions[0]
    const cueText = mention && episode[1].slice(mention.span.text.length).trim()
    if (mention?.candidates.length === 1 && frame.mentions.length === 1 && episode[1].startsWith(mention.span.text)
      && simpleValue.test(cueText) && !hasConnective(cueText) && !clause.hasQuote) {
      const spanCues = [...terms(cueText)]
      if (spanCues.length >= 2) {
        return { intent: 'episode', expectedRole: 'event', anchor: { state: 'resolved', id: mention.candidates[0] }, time: frame.time, eventRole: 'setting', episodeMode: 'experienced', spanCues, frames: [frame] }
      }
    }
  }
  const interrogatives = hits(clause.text, syntax.objectQuestion)
  const cueBeforeRelation = interrogatives.some(hit => clause.start + hit.start < (frame.relationSpan?.start ?? -1))
  const objectQuestion = cueBeforeRelation && (!frame.object || (frame.omittedSubject && interrogatives.some(hit => matchKey(hit.form) === frame.object)))
  const polar = (clause.question || hits(clause.text, syntax.polarQuestion).length > 0) && !!frame.object
  const expectedRole = objectQuestion ? 'object' : polar ? 'truth' : undefined
  const fields = { anchor: frame.anchor, expectedRole, relation: frame.relation, object: objectQuestion ? undefined : frame.object, polarity: frame.polarity, modality: frame.modality, time: frame.time, qualifiers: frame.qualifiers, frames: [frame] }
  if (frame.anchor.state === 'ambiguous')
    return { ...fields, intent: 'ambiguous', reason: 'ambiguous_reference' }
  if (frame.anchor.state !== 'resolved')
    return { ...fields, intent: 'unsupported', reason: 'ungrounded_reference' }
  if (!expectedRole || frame.issues.length || !['asserted', 'plan'].includes(frame.modality)) {
    const issue = frame.issues.includes('qualifier_scope') ? 'qualifier_scope' : frame.issues[0] ?? 'answer_role_or_modality'
    return { ...fields, intent: 'unsupported', reason: issue }
  }
  return { ...fields, intent: 'claim' }
}

function explicitRelationshipFrame(piece, parsed) {
  if (piece.hasQuote || piece.detachedModifier || piece.question || parsed.qualifiers.length
    || parsed.modality !== 'asserted' || parsed.polarity !== 'positive' || hasConnective(piece.text)) {
    return
  }
  const named = parsed.mentions.filter(mention => mention.kind === 'name' && mention.candidates.length === 1)
  if (named.length !== 2 || named[0].candidates[0] === named[1].candidates[0])
    return
  const [source, target] = named
  const prefix = piece.text.slice(0, source.start).trim()
  const between = matchKey(piece.text.slice(source.end, target.start))
  const tail = matchKey(piece.text.slice(target.end))
  if (prefix)
    return
  const mentor = (between === 'is' && /^['’]s mentor$/u.test(tail))
    || (between === 'is the mentor of' && tail === '')
    || (between === '' && /^(?:के (?:मार्गदर्शक|मेंटर) हैं|(?:-?এর|র) পরামর্শদাতা)$/u.test(tail))
    || (between === 'は' && /^の(?:指導者|メンター)(?:です)?$/u.test(tail))
  const instructed = (/^(?:taught|instructed|teaches|instructs)$/u.test(between) && /^[\p{L}\p{M}\p{N} -]{0,80}$/u.test(tail))
    || (between === 'ne' && /^ko [\p{L}\p{M}\p{N} -]{1,80} (?:sikhaya|sikhati hai|sikhata hai)$/u.test(tail))
    || (between === 'が' && /^に[\p{L}\p{M}\p{N}]{1,80}を教えた$/u.test(tail))
    || (between === '' && /^কে\s{1,32}[\p{L}\p{M}\p{N} -]{1,80}\s{1,32}শিখিয়েছিল$/u.test(tail))
  if (!mentor && !instructed)
    return
  return {
    ...parsed,
    kind: 'provisional-claim',
    confidence: 'supported-pattern',
    issues: [],
    anchor: { state: 'resolved', id: source.candidates[0] },
    relation: mentor ? 'mentor' : 'instruct',
    object: target.candidates[0],
    participantRoles: { subject: source.candidates[0], object: target.candidates[0] },
    lifecycle: 'assertion',
  }
}

export function interpretMemory(source, env) {
  if (!guard(source, env))
    return { status: 'input_bound', frames: [] }
  const pieces = scopedClauses(source)
  if (pieces.length > bounds.clauses)
    return { status: 'input_bound', frames: [] }
  const frames = pieces.map((piece) => {
    const parsed = parseClause(source, piece, env, false)
    const relationship = explicitRelationshipFrame(piece, parsed)
    if (relationship)
      return relationship
    const episodic = /^i\s{1,32}(?:was at|attended)\s{1,32}(.{1,160}?)[,、]\s{0,32}(\S.*)$/iu.exec(piece.text)
    if (episodic && !piece.detachedModifier && !piece.hasQuote && parsed.modality === 'asserted' && parsed.polarity === 'positive') {
      const setting = parsed.mentions.find(item => item.kind === 'name'
        && matchKey(item.span.text) === matchKey(episodic[1]))
      if (setting?.candidates.length === 1 && parsed.mentions.length === 2) {
        const bodyStart = piece.start + piece.text.lastIndexOf(episodic[2])
        return { ...parsed, kind: 'episode', confidence: 'supported-pattern', episode: { participant: setting.candidates[0], eventRole: 'setting', mode: 'experienced', evidenceSpan: episodic[2], sourceSpan: span(source, bodyStart, piece.end) } }
      }
    }
    const hasQuestion = piece.question || hits(piece.text, syntax.objectQuestion).some(hit => hit.start === 0)
    const supported = !hasQuestion && !parsed.issues.length && !['report', 'hypothetical', 'possible'].includes(parsed.modality)
    if (!supported)
      return { ...parsed, kind: 'fragment', confidence: 'uncertain', issues: hasQuestion ? [...parsed.issues, 'question'] : parsed.issues }
    const lifecycle = parsed.correction
      ? 'correction'
      : parsed.time.mode === 'historical'
        ? 'historical'
        : parsed.modality === 'plan'
          ? 'plan'
          : parsed.relation === 'prefer'
            ? 'preference'
            : /^(?:visited|watched|गया|गई|देखा|গিয়েছিল|দেখেছিল|gaya|dekha|訪れた|見た)$/u.test(parsed.relationSpan.text) ? 'completed' : 'assertion'
    return { ...parsed, kind: 'provisional-claim', lifecycle }
  })
  return { status: 'interpreted', frames }
}
