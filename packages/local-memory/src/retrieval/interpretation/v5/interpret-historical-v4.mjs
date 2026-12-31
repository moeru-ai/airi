import { matchKey } from '../../classification/evidence'
import { bounds, hasConnective, parseClause, validInterpretationInput } from '../v2/interpret-lifecycle'
import { hits, span, syntax } from './language-v4'
import { scopedClauses } from './qualifiers-compound-v4'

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
  if (!validInterpretationInput(source, env))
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
