import type { Recall, RecallDecision, RecallResult } from './contracts'

import { canonical } from './evidence'
import { extractAssertion, formationQuestion } from './formation-extraction'

interface Plan {
  intent: RecallDecision['intent']
  lookup?: string
  history?: 'previous' | 'change' | 'as-of'
  episode?: string
  topic?: string
  clarify?: true
}

const historicalQuestions = [
  { pattern: /^(?:what did i (?:previously|formerly|use to) prefer|what did i prefer (?:before|previously)|what was my previous preference)\?$/iu, lookup: 'What do I prefer?' },
  { pattern: /^(?:where did i (?:previously|formerly|use to) live|where did i live before|what was my previous residence)\?$/iu, lookup: 'Where do I live?' },
  { pattern: /^what was my previous project\?$/iu, lookup: 'What is my project?' },
  { pattern: /^(?:मुझे पहले क्या पसंद था|আগে আমি কী পছন্দ করতাম|mujhe pehle kya pasand tha|以前は何が好きでしたか)[?？]?$/iu, lookup: 'What do I prefer?' },
]

const directQuestions = [
  { pattern: /^(?:what (?:was|is) the name of my project|what project (?:am i working on|did i tell you about))\?$/iu, lookup: 'What is my project?' },
  { pattern: /^(?:what is my preference|what do i usually prefer|what do i like|मुझे क्या पसंद है|আমি কী পছন্দ করি|mujhe kya pasand hai|私は何が好きですか)[?？]?$/iu, lookup: 'What do I prefer?' },
  { pattern: /^(?:what did i promise to do|what is my commitment)\?$/iu, lookup: 'What did I commit to?' },
  { pattern: /^(?:where am i living|where is my home)\?$/iu, lookup: 'Where do I live?' },
]

const contextPurposes = [
  { pattern: /^(?:let['’]s|i (?:want|need) to) (?:continue|resume|get back to|work on) (?:working on )?my project[.!]?$/iu, lookup: 'What is my project?' },
  { pattern: /^(?:help me|let['’]s) (?:choose|decide|pick) .{1,100} based on my (?:usual )?preferences?[.!?]?$/iu, lookup: 'What do I prefer?' },
  { pattern: /^(?:help me|let['’]s) (?:follow through on|work towards|prepare for) my (?:goal|commitment)[.!?]?$/iu, lookup: 'What is my goal?' },
]

function contextAssertion(input: Recall, category?: string): string | undefined {
  const context = input.v5?.context ?? []
  const eligible = context.flatMap((turn) => {
    if (turn.roles?.speaker !== input.authority.scope.user || turn.observedAt > input.v5!.now)
      return []
    const assertion = extractAssertion(turn.text)
    return assertion && (!category || assertion.category === category) ? [turn.text] : []
  })
  const distinct = new Set(eligible.map(canonical))
  return distinct.size === 1 ? eligible[0] : undefined
}

/** Resolve supported conversational purposes before any search or attachment. */
export function planM3Recall(input: Recall): Plan {
  const query = input.query.trim()
  const mode = input.v5?.m3?.mode
  if (/^(?:please\s+)?(?:forget|delete|erase|remove from memory|remember that|correct my memory)\b|^(?:भूल जाओ|ভুলে যাও|忘れて|削除して)/iu.test(query)
    || /^(?:actually|correction|असल में|আসলে|訂正)\b[^?？]*$/iu.test(query)) {
    return { intent: 'mutation' }
  }
  for (const question of historicalQuestions) {
    if (question.pattern.test(query))
      return { intent: 'historical', lookup: question.lookup, history: input.v5?.history?.asOf !== undefined ? 'as-of' : 'previous' }
  }
  if (/^when did i change my preference\?$/iu.test(query))
    return { intent: 'historical', lookup: 'What do I prefer?', history: 'change' }
  const lookup = formationQuestion(query) ? query : directQuestions.find(question => question.pattern.test(query))?.lookup
  if (lookup)
    return { intent: input.v5?.history ? 'historical' : 'deliberate', lookup, ...(input.v5?.history ? { history: 'as-of' } : {}) }
  const referential = /^(?:what did i tell you about (?:this|that|it|that project)|what (?:was|is) the name of that project|what do you remember about (?:this|that|it))\?$/iu.exec(query)
  if (referential) {
    const source = contextAssertion(input, /project/iu.test(query) ? 'project' : undefined)
    return source
      ? { intent: 'deliberate', lookup: `What do you remember about ${source}?` }
      : { intent: 'deliberate', clarify: true }
  }
  const topic = /^(?:what did i tell you about|what do you remember about)\s+([\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .'-]{1,79})\?$/iu.exec(query)
  if (topic)
    return { intent: 'deliberate', topic: topic[1] }
  if (/^what happened (?:during|in) (?:our (?:previous|last) discussion|that event)\?$/iu.test(query)) {
    const identities = new Set((input.v5?.context ?? []).flatMap((turn) => {
      if (turn.roles?.speaker !== input.authority.scope.user || turn.observedAt > input.v5!.now)
        return []
      const identity = extractAssertion(turn.text)?.registeredEpisode?.identity
      return identity ? [identity] : []
    }))
    const identity = identities.values().next().value
    return identities.size === 1 && identity ? { intent: 'episode', episode: identity } : { intent: 'episode', clarify: true }
  }
  const episode = /^what happened (?:during|at|in)\s+([\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .'-]{1,79})\?$/iu.exec(query)
  if (episode)
    return { intent: 'episode', episode: episode[1] }
  for (const purpose of contextPurposes) {
    if (purpose.pattern.test(query)) {
      const purposeLookup = /commitment/iu.test(query) ? 'What did I commit to?' : purpose.lookup
      return { intent: 'contextual', lookup: purposeLookup }
    }
  }
  if (/^(?:let['’]s|i (?:want|need) to) (?:continue|resume|get back to) (?:working on )?that project[.!?]?$/iu.test(query)) {
    const source = contextAssertion(input, 'project')
    return source
      ? { intent: 'contextual', lookup: `What do you remember about ${source}?` }
      : { intent: 'contextual', clarify: true }
  }
  const recurring = /^(?:let['’]s|help me) (?:plan|prepare for|set up) my usual ([\p{L}\p{M} ]{1,40}) session[.!?]?$/iu.exec(query)
  if (recurring)
    return { intent: 'contextual', lookup: `What do I prefer for ${recurring[1]}?` }
  if (/^(?:(?:hi|hello|hey)(?:[,!] how are you)?|good (?:morning|afternoon|evening)|thanks|thank you|how are you)[.!?\s]*$/iu.test(query))
    return { intent: 'none' }
  if (mode === 'deliberate' || /\b(?:remember|recall|what did i tell you|previously|formerly|used to)\b/iu.test(query))
    return { intent: input.v5?.history || /\b(?:previously|formerly|used to)\b/iu.test(query) ? 'historical' : 'deliberate' }
  return { intent: /[?？]$/u.test(query) ? 'contextual' : 'none' }
}

export function recallDecision(plan: Plan, result: RecallResult): RecallDecision {
  const base = { version: 'm3/1' as const, intent: plan.intent }
  if (plan.intent === 'mutation')
    return { ...base, reference: 'not-required', reason: 'mutation-intent' }
  if (plan.intent === 'none')
    return { ...base, reference: 'not-required', reason: 'no-intent' }
  if (result.status === 'attachable')
    return { ...base, reference: 'resolved', reason: 'evidence' }
  if (result.status === 'ambiguous')
    return { ...base, reference: 'ambiguous', reason: 'clarification-required' }
  if (plan.clarify || (plan.intent === 'deliberate' && result.trace?.status === 'ungrounded_reference'))
    return { ...base, reference: 'ungrounded', reason: 'clarification-required' }
  return {
    ...base,
    reference: 'ungrounded',
    reason: result.status === 'no-relevant-evidence' || result.status === 'intentional-abstention' ? 'no-relevant-evidence' : 'unavailable',
  }
}
