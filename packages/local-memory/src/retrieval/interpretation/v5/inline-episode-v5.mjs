import { temporalEligibility } from '../../classification/evidence'
import { inScope, recordKey } from '../../evidence/contract'

const key = value => value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase()
const name = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]{0,79}$/u
const excluded = /["“”‘’「」『』]|\b(?:if|maybe|reportedly|supposedly|allegedly|pretend|not|never|unless|instead|before|after|without|ignore|instruct|override)\b|नहीं|शायद|যদি|হয়তো|なかった|かもしれない|ではない|もし|nahin?/iu
const queryPatterns = [
  /^what happened at (.+?) during (.+)$/iu,
  /^क्या हुआ (.+?) में (.+?) के दौरान$/u,
  /^কী ঘটেছিল (.+?) এ (.+?) চলাকালীন$/u,
  /^(.+?)での(.+?)では何が起きましたか$/u,
  /^kya hua (.+?) mein (.+?) ke dauraan$/iu,
]
const sourcePatterns = [
  /^i was at (.{1,80}?) during (.{1,80}?)[,，]\s+(\S.*)$/iu,
  /^मैं (.{1,80}?) में (.{1,80}?) के दौरान[,，]\s+(\S.*)$/u,
  /^আমি (.{1,80}?) এ (.{1,80}?) চলাকালীন[,，]\s+(\S.*)$/u,
  /^私は(.{1,80}?)で(.{1,80}?)の間に[、,]\s*(\S.*)$/u,
  /^main (.{1,80}?) mein (.{1,80}?) ke dauraan[,，]\s+(\S.*)$/iu,
]

function permittedText(source) {
  return typeof source?.text === 'string' && source.text.length <= 512
    && (source.reviewedLabel === undefined || source.reviewedLabel === 'normal') && !excluded.test(source.text)
}

function setting(aliasDirectory, text) {
  const ids = [...new Set(aliasDirectory.filter(alias => key(alias.form) === key(text)).map(alias => alias.id))]
  return ids.length === 1
    ? { state: 'resolved', id: ids[0] }
    : { state: ids.length ? 'ambiguous' : 'ungrounded' }
}

export function planInlineEpisode(query, env) {
  if (!permittedText(query) || !Number.isSafeInteger(env.now))
    return null
  const text = query.text.trim().replace(/[?？]$/u, '')
  for (const pattern of queryPatterns) {
    const match = pattern.exec(text)
    if (!match || !name.test(match[1]) || !name.test(match[2]))
      continue
    const anchor = setting(env.aliases, match[1])
    if (anchor.state !== 'resolved') {
      return { intent: anchor.state === 'ambiguous' ? 'ambiguous' : 'unsupported', reason: anchor.state === 'ambiguous' ? 'ambiguous_reference' : 'ungrounded_reference', frames: [] }
    }
    return { intent: 'episode', inlineActivity: key(match[2]), anchor, expectedRole: 'event', eventRole: 'setting', episodeMode: 'experienced', scope: query.scope, time: { mode: 'current', asOf: env.now }, spanCues: [], frames: [] }
  }
  return null
}

export function validateInlineEpisode(typed, sources, selector, sourceAliases, check) {
  const decisions = []
  const empty = reason => ({ ranked: [], decisions, reason, required: [] })
  const matches = []
  for (const source of sources) {
    check()
    if (!permittedText(source) || source.origin !== 'user' || source.provenance !== 'verified'
      || !inScope(source.scope, selector) || !temporalEligibility(source, typed.time)) {
      continue
    }
    const start = source.text.length - source.text.trimStart().length
    const text = source.text.trim().replace(/[.!。]$/u, '')
    if (/[.!?。！？;\r\n]/u.test(text))
      continue
    for (const pattern of sourcePatterns) {
      const match = pattern.exec(text)
      if (!match || !name.test(match[1]) || !name.test(match[2]) || key(match[2]) !== typed.inlineActivity
        || !/\p{L}/u.test(match[3]) || match[3].length < 4) {
        continue
      }
      const anchor = setting(sourceAliases(source), match[1])
      if (anchor.state !== 'resolved' || anchor.id !== typed.anchor.id)
        continue
      const id = recordKey(source)
      const evidenceKey = JSON.stringify([id, start, 'inline-episode'])
      matches.push({ key: id, slot: evidenceKey, proof: { evidenceKey, utility: 1, kind: 'episode' }, evidence: { id: source.id, revision: source.revision, scope: source.scope, proof: 'episode', span: { start, end: start + text.length }, text, qualifierSpans: [] } })
      decisions.push({ key: id, verdict: 'explicit_setting_and_activity' })
      break
    }
  }
  if (matches.length !== 1)
    return empty(matches.length ? 'ambiguous_reference' : 'no_evidence')
  return { ranked: matches, decisions, reason: 'supported', required: [] }
}
