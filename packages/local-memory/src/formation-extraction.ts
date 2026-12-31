import type { Revision } from './contracts'
import type { CommittedTurn } from './formation-contract'

import { createHash } from 'node:crypto'

import { is, isoDate, pipe, string } from 'valibot'

import { canonical, validateRevision } from './evidence'

interface Assertion {
  category: string
  qualifier: string
  value: string
  correction: boolean
  kind: Revision['kind']
  subject: string
  relation?: 'knows'
  clarification?: true
  episode?: { setting: string, activity: string, outcome: string }
  registeredEpisode?: { identity: string, date: string, action: string, completed: boolean }
}

const eventDateSchema = pipe(string(), isoDate())

// The grammar accepts one direct user assertion. Unsupported utterances remain unformed.
export function extractAssertion(content: string): Assertion | undefined {
  if (/[\r\n?"\u201C\u201D<>@\\/:;=]|\b(?:password|secret|token|credential|pin|private|address|maybe|perhaps|if|not|never|would|could|today|temporarily)\b/iu.test(content))
    return
  if (/पासवर्ड|गोपनीय|पिन|পাসওয়ার্ড|গোপন|パスワード|秘密|暗証/u.test(content))
    return
  const registered = /^During ([\p{L}\p{M}][\p{L}\p{M}\p{N} -]{1,60} on (\d{4}-\d{2}-\d{2})), (I (started|continued|checked|recorded|completed|finished) [\p{L}\p{M}\p{N} -]{1,80})[.!]?$/iu.exec(content)
  if (registered && is(eventDateSchema, registered[2]) && !/\d{4,}/u.test(content.replace(registered[2], ''))
    && !/\b(?:and|or|but|because|said|says)\b/iu.test(registered[3])) {
    return {
      category: 'experience',
      qualifier: '',
      value: registered[1],
      correction: false,
      kind: 'episode',
      subject: 'I',
      registeredEpisode: { identity: registered[1], date: registered[2], action: registered[3], completed: /^(?:completed|finished)$/iu.test(registered[4]) },
    }
  }
  if (/\d{4,}/u.test(content))
    return
  const clarification = /^I only prefer ([\p{L}\p{M}\p{N} -]{1,80}) for ([\p{L}\p{M}][\p{L}\p{M} ]{0,39}(?: \d{1,3})?)[.!]?$/iu.exec(content)
  if (clarification) {
    return { category: 'preference', qualifier: canonical(clarification[2]), value: clarification[1], correction: true, kind: 'fact', subject: 'I', clarification: true }
  }
  const inline = /^I was at ([\p{L}\p{M} ]{1,60}) during ([\p{L}\p{M} ]{1,60}), ((?:I|we) (?:inspected|completed|checked|marked|recorded|finished) [\p{L}\p{M}\p{N} -]{1,80})[.!]?$/iu.exec(content)
  if (inline) {
    return { category: 'experience', qualifier: canonical(inline[2]), value: inline[1], correction: false, kind: 'episode', subject: 'I', episode: { setting: inline[1], activity: inline[2], outcome: inline[3] } }
  }
  const patterns = [
    { re: /^(?:Remember that )?(?:For ([\p{L}\p{M}][\p{L}\p{M} ]{0,39}(?: \d{1,3})?), )?I (now )?prefer (.+?)[.!]?$/iu, category: 'preference', kind: 'fact', subject: 'I', qualified: true },
    { re: /^I (?:live|reside) in (.+?)[.!]?$/iu, category: 'residence', kind: 'fact', subject: 'I' },
    { re: /^I moved to (.+?)[.!]?$/iu, category: 'residence', kind: 'fact', subject: 'I', correction: true },
    { re: /^My project is (.+?)[.!]?$/iu, category: 'project', kind: 'fact', subject: 'My' },
    { re: /^I commit to (.+?)[.!]?$/iu, category: 'commitment', kind: 'fact', subject: 'I' },
    { re: /^My goal is (.+?)[.!]?$/iu, category: 'goal', kind: 'fact', subject: 'My' },
    { re: /^I visited (.+?)[.!]?$/iu, category: 'experience', kind: 'episode', subject: 'I' },
    { re: /^I know (.+?)[.!]?$/iu, category: 'relationship', kind: 'relationship', subject: 'I', relation: 'knows' },
    { re: /^मुझे (.+?) पसंद है[।.]?$/u, category: 'preference', kind: 'fact', subject: 'मुझे' },
    { re: /^আমি (.+?) পছন্দ করি[।.]?$/u, category: 'preference', kind: 'fact', subject: 'আমি' },
    { re: /^mujhe (.+?) pasand hai[.!]?$/iu, category: 'preference', kind: 'fact', subject: 'mujhe' },
    { re: /^私は(.+?)が好きです[。.]?$/u, category: 'preference', kind: 'fact', subject: '私' },
  ] as const
  for (const pattern of patterns) {
    const match = pattern.re.exec(content)
    if (!match)
      continue
    const qualified = 'qualified' in pattern
    const value = (qualified ? match[3] : match[1]).trim()
    // Only learn broad locations. A short house number also passes the general digit limit.
    if (pattern.category === 'residence'
      && /\p{N}|\b(?:apartment|apt|flat|unit|suite|building|street|st|road|rd|avenue|ave|lane|ln|drive|dr|court|ct|boulevard|blvd|highway|hwy|terrace|place|pl|way|block)\b/iu.test(value)) {
      return
    }
    if (!/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} -]{0,119}$/u.test(value)
      || /\b(?:and|or|but|because|said|says|prefer|likes|want|is|was)\b/iu.test(value)) {
      return
    }
    return {
      category: pattern.category,
      qualifier: qualified ? canonical(match[1] ?? '') : '',
      value,
      correction: Boolean((qualified && match[2]) || ('correction' in pattern && pattern.correction)),
      kind: pattern.kind,
      subject: pattern.subject,
      relation: 'relation' in pattern ? pattern.relation : undefined,
    }
  }
}

// Keep the full source for disclosure. Only the direct object supports a category match.
const complement = / (?:without|with|over|for|to|rather than|instead of|except|before|after|during|at|on|in|from|by|as|when|while|until|since|of|than|bina|ke bina) /u
const uncertain = /\b(?:no|not|never|unless|if|either|neither|nor|except|until|on|now|today|temporarily|sometimes|only|occasionally|avoid|excluding|but|and|or)\b/u

const preferenceTypes = new Map<string, readonly string[]>([
  ['drink', ['water', 'coffee', 'tea', 'juice', 'lemonade', 'cocoa', 'milk', 'smoothies']],
  ['fruit', ['apples', 'oranges', 'pears', 'mangoes', 'bananas', 'grapes']],
  ['instrument', ['piano', 'violin', 'guitar', 'flute', 'drums', 'cello']],
])

/** Require a named object or a supported category before disclosing a general preference. */
export function matchesPreferenceType(value: string, type: string): boolean {
  const phrase = canonical(value)
  if (uncertain.test(phrase) || !/^[a-z][a-z -]*$/u.test(phrase))
    return false
  const [object] = phrase.split(complement, 1)
  // A leading gerund can reverse the meaning of its object.
  if (/^[a-z]+ing /u.test(object))
    return false
  const noun = object.split(' ').at(-1)
  if (!noun)
    return false
  return noun === type || preferenceTypes.get(type === 'beverage' ? 'drink' : type)?.includes(noun) === true
}

export function formationQuestion(query: string): { category: string, qualifier: string, value?: string, multiple: boolean, preferenceType?: string } | undefined {
  const quoted = /^What do you remember about (.+)\?$/iu.exec(query)
  if (quoted) {
    const assertion = extractAssertion(quoted[1])
    if (assertion && assertion.kind !== 'episode')
      return { category: assertion.category, qualifier: assertion.qualifier, value: assertion.value, multiple: assertion.kind === 'relationship' }
    return
  }
  const preference = /^(?:what|which) ([a-z]{2,24}) (?:do i (?:like|prefer)|would you (?:pick|choose|recommend) for me)\?$/iu.exec(query)
  if (preference)
    return { category: 'preference', qualifier: '', multiple: false, preferenceType: canonical(preference[1]) }
  const direct = [
    { re: /^What do I prefer(?: for ([\p{L}\p{M}][\p{L}\p{M} ]{0,39}(?: \d{1,3})?))?\?$/iu, category: 'preference', qualifier: true },
    { re: /^Where do I live\?$/iu, category: 'residence' },
    { re: /^What is my project\?$/iu, category: 'project' },
    { re: /^What is my goal\?$/iu, category: 'goal' },
    { re: /^What did I commit to\?$/iu, category: 'commitment' },
  ] as const
  for (const pattern of direct) {
    const match = pattern.re.exec(query)
    if (match)
      return { category: pattern.category, qualifier: 'qualifier' in pattern ? canonical(match[1] ?? '') : '', multiple: false }
  }
  const asserted = /^(?:Do I (prefer|know|live in|commit to) |Is my (project|goal) )(.+)\?$/iu.exec(query)
  if (asserted) {
    const verb = (asserted[1] ?? asserted[2]).toLowerCase()
    const statement = asserted[2] ? `My ${verb} is ${asserted[3]}` : `I ${verb} ${asserted[3]}`
    const assertion = extractAssertion(statement)
    if (assertion)
      return { category: assertion.category, qualifier: assertion.qualifier, value: assertion.value, multiple: assertion.kind === 'relationship' }
  }
}

export function assertionRevision(event: Pick<CommittedTurn, 'operation' | 'scope' | 'turn'> & { userMessage: Pick<CommittedTurn['userMessage'], 'at'> }, content: string, assertion: Assertion, item: string, expected: number): Revision {
  const subjectStart = assertion.registeredEpisode
    ? content.lastIndexOf(assertion.registeredEpisode.action)
    : assertion.subject === 'I' ? content.search(/\bI\b/iu) : content.toLowerCase().indexOf(assertion.subject.toLowerCase())
  const objectStart = content.indexOf(assertion.value, subjectStart + assertion.subject.length)
  const quote: Revision['quote'] = [0, content.length]
  const revision: Revision = {
    operation: event.operation,
    item,
    expected,
    at: event.userMessage.at,
    kind: assertion.kind,
    classification: 'ordinary',
    source: { event: event.operation, session: event.scope.session, turn: event.turn, at: event.userMessage.at, text: content, roles: { speaker: event.scope.user } },
    quote,
    entities: [{ id: event.scope.user, name: content.slice(subjectStart, subjectStart + assertion.subject.length), aliases: [], span: [subjectStart, subjectStart + assertion.subject.length] }],
    claim: { subject: event.scope.user, predicate: assertion.category, polarity: 'positive', object: assertion.value },
  }
  if (assertion.kind === 'episode') {
    revision.episode = { participants: [event.scope.user], sequence: [quote] }
    if (assertion.registeredEpisode) {
      const { identity, date, action, completed } = assertion.registeredEpisode
      const identityStart = content.indexOf(identity)
      const dateStart = identityStart + identity.lastIndexOf(date)
      const eventIdentity = `episode-${createHash('sha256').update(JSON.stringify([event.scope.user, event.scope.character, canonical(identity)])).digest('hex')}`
      const sequence: Revision['quote'] = [subjectStart, subjectStart + action.length]
      delete revision.claim
      revision.entities!.push({ id: eventIdentity, name: identity, aliases: [], span: [identityStart, identityStart + identity.length] })
      revision.episode = {
        participants: [event.scope.user],
        eventIdentity,
        eventDate: { date, span: [dateStart, dateStart + date.length] },
        sequence: [sequence],
        ...(completed ? { outcome: sequence } : {}),
      }
    }
    else if (assertion.episode) {
      const { setting, activity, outcome } = assertion.episode
      const settingId = `place-${createHash('sha256').update(JSON.stringify([event.scope.user, event.scope.character, canonical(setting)])).digest('hex')}`
      const activityStart = content.indexOf(activity, objectStart + setting.length)
      const outcomeStart = content.indexOf(outcome, activityStart + activity.length)
      delete revision.claim
      revision.entities = []
      revision.entities.push({ id: settingId, name: setting, aliases: [], span: [objectStart, objectStart + setting.length] }, { id: 'activity', name: activity, aliases: [], span: [activityStart, activityStart + activity.length] })
      revision.episode = { setting: settingId, activity: 'activity', participants: [], sequence: [[outcomeStart, outcomeStart + outcome.length]], outcome: [outcomeStart, outcomeStart + outcome.length] }
    }
  }
  if (assertion.relation) {
    const related = `person-${createHash('sha256').update(JSON.stringify([event.scope.user, event.scope.character, canonical(assertion.value)])).digest('hex')}`
    revision.entities!.push({ id: related, name: assertion.value, aliases: [], span: [objectStart, objectStart + assertion.value.length] })
    revision.relations = [{ from: event.scope.user, to: related, predicate: assertion.relation, span: quote }]
  }
  validateRevision(revision)
  return revision
}
