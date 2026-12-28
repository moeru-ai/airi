import type { Evidence, Proof, Recall, Revision, Span } from './contracts'

const terms = new Set(['what', 'when', 'where', 'which', 'who', 'how', 'the', 'with', 'was', 'were', 'and', 'are', 'you', 'your', 'for', 'that', 'this', 'about', 'did', 'kya', 'hai', 'क्या', 'कौन', 'को', 'है', 'कि', 'কি', 'কে', 'কোন', 'は', 'を', 'の'])

export function canonical(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

export function queryTerms(value: string): string[] {
  const words = canonical(value).match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  return [...new Set(words.filter(word => !terms.has(word)))].slice(0, 14)
}

export function containsTerm(source: string, term: string): boolean {
  const normalized = canonical(source)
  const needle = canonical(term)
  if (!needle)
    return false
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(needle))
    return normalized.includes(needle)
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{M}\\p{N}])`, 'u').test(normalized)
}

function splitSurrogate(text: string, offset: number): boolean {
  if (offset === 0 || offset === text.length)
    return false
  const point = text.charCodeAt(offset)
  return point >= 0xDC00 && point <= 0xDFFF
}

export function validSpan(text: string, [begin, end]: Span): boolean {
  return begin < end && end <= text.length && !splitSurrogate(text, begin)
    && !splitSurrogate(text, end) && Boolean(text.slice(begin, end).trim())
}

/** Formation is explicit. A trusted ingestion caller attests the statement and its classification. */
export function validateRevision(input: Revision): void {
  const { source, episode, intention, relations, entities, claim } = input
  const spans = [input.quote, ...entities?.map(entity => entity.span) ?? [], ...relations?.map(relation => relation.span) ?? [], ...episode?.sequence ?? [], ...episode?.outcome ? [episode.outcome] : []]
  if ((input.closedAt !== undefined && input.closedAt <= input.at) || spans.some(span => !validSpan(source.text, span)))
    throw new Error('invalid-source-provenance')
  if ((input.kind === 'episode') !== Boolean(episode) || (input.kind === 'intention') !== Boolean(intention)
    || (intention && intention.due >= intention.expires)) {
    throw new Error('invalid-memory-kind')
  }

  const names = new Map(entities?.map(entity => [entity.id, entity]))
  if (names.size !== (entities?.length ?? 0)
    || entities?.some(entity => !containsTerm(source.text.slice(...entity.span), entity.name)
      || entity.aliases.some(alias => !containsTerm(source.text, alias)))) {
    throw new Error('entity-without-source')
  }
  if (claim && (!names.has(claim.subject) || !containsTerm(source.text.slice(...input.quote), names.get(claim.subject)!.name)))
    throw new Error('claim-without-source')
  if (episode && [episode.setting, episode.activity, episode.eventIdentity, ...episode.participants].some(id => id !== undefined && !names.has(id)))
    throw new Error('episode-without-source')
  if (episode?.eventIdentity) {
    const identity = names.get(episode.eventIdentity)!
    if (!episode.participants.length || new Set(episode.participants).size !== episode.participants.length
      || episode.eventIdentity === episode.setting || episode.eventIdentity === episode.activity
      || identity.span[0] < input.quote[0] || identity.span[1] > input.quote[1]
      || episode.sequence.length === 0 || [...episode.sequence, ...episode.outcome ? [episode.outcome] : []].some(span => span[0] < input.quote[0] || span[1] > input.quote[1])) {
      throw new Error('invalid-registered-episode')
    }
  }
  if (episode?.eventDate && (!episode.eventIdentity || !validSpan(source.text, episode.eventDate.span)
    || episode.eventDate.span[0] < input.quote[0] || episode.eventDate.span[1] > input.quote[1]
    || source.text.slice(...episode.eventDate.span) !== episode.eventDate.date)) {
    throw new Error('event-date-without-source')
  }
  for (const relation of relations ?? []) {
    const quoted = source.text.slice(...relation.span)
    const from = names.get(relation.from)
    const to = names.get(relation.to)
    if (!from || !to || relation.from === relation.to
      || !containsTerm(quoted, from.name) || !containsTerm(quoted, to.name)) {
      throw new Error('relation-without-source')
    }
  }
}

export interface Candidate {
  evidence: Evidence
  lexical: boolean
  dense: number
  alias: boolean
  text: string
}

/** Candidate lanes propose evidence. Source span, polarity and useful overlap govern delivery. */
export function validateCandidates(input: Recall, words: string[], candidates: Candidate[]): Proof[] {
  const proofs: Proof[] = []
  for (const { evidence, lexical, dense, alias, text } of candidates) {
    const hits = words.filter(word => containsTerm(text, word)).length
    const useful = alias || (lexical && hits >= Math.min(2, words.length))
      || (dense >= 0.84 && hits >= 1)
    if (!useful)
      continue
    const negativeQuery = /\bnot\b|\bnever\b|\bno longer\b|नहीं|नही|না\b|ない|ません/iu.test(input.query)
    if (evidence.claim && negativeQuery && evidence.claim.polarity !== 'negative')
      continue
    evidence.rank = Math.min(1, (alias ? 0.42 : 0) + hits / words.length * 0.56 + Math.max(0, dense) * 0.31)
    if (evidence.rank >= 0.29)
      proofs.push({ terminal: evidence })
  }
  return proofs.sort((a, b) => b.terminal.rank - a.terminal.rank || a.terminal.item.localeCompare(b.terminal.item, 'en'))
}
