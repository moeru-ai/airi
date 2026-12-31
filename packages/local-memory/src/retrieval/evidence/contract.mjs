import { Buffer } from 'node:buffer'

import { allowsQuery, historyPolicy, normalizeQuery } from '../system/protocol'

export const runtimeContract = 'local-memory-retrieval/1'
export const lowestTime = -8640000000000000
export const highestTime = 8640000000000000
export const channels = ['dense', 'lexical', 'alias']
export const terminalStatuses = ['ok', 'deadline', 'cancelled', 'overload', 'unavailable', 'stale', 'unauthorized', 'error']

export const sameRoute = (a, b) => JSON.stringify(a) === JSON.stringify(b)
export const recordKey = ({ id, scope, revision }) => JSON.stringify([scope.userId, scope.characterId, id, revision])
export function inScope(scope, query) {
  return scope?.userId === query.userId
    && (scope.characterId === null ? query.scopeMode !== 'exact' : query.scopeMode !== 'global' && scope.characterId === query.characterId)
}

export function wireQuery(input, raw, typed, route, history, topK) {
  const scopeMode = input.scopeMode ?? (route.characterId === null ? 'global' : 'exact')
  const { time } = typed
  const base = { id: raw.id, text: raw.text, userId: route.userId, characterId: scopeMode === 'global' ? null : route.characterId, scopeMode, topK }
  const states = historyPolicy(input.history?.states ?? history.filter(state => route.historicalStates.includes(state)))
  if (time.mode === 'current' && input.history !== undefined)
    return null
  if (input.history?.asOf !== undefined && (!Number.isSafeInteger(input.history.asOf) || input.history.asOf < time.start || input.history.asOf >= time.end))
    return null
  const request = time.mode === 'current'
    ? { lane: 'active', asOf: time.asOf }
    : input.history?.asOf !== undefined
      ? { lane: 'historical', states, asOf: input.history.asOf }
      : { lane: 'historical', states, after: time.start, before: time.end }
  const query = normalizeQuery({ ...base, ...request }, history)
  return allowsQuery(route, query) ? query : null
}

export function wireView(query) {
  return { lane: query.lane, states: query.states, ...(query.asOf === undefined
    ? { after: query.after, before: query.before }
    : { asOf: query.asOf }) }
}

export function inView(candidate, query) {
  if (candidate.lane !== query.lane || !query.states.includes(candidate.state))
    return false
  const { validFrom, validTo } = candidate
  return Number.isSafeInteger(validFrom) && Number.isSafeInteger(validTo) && validFrom >= lowestTime
    && validTo <= highestTime && validFrom < validTo
    && (query.asOf === undefined
      ? validFrom < query.before && query.after < validTo
      : validFrom <= query.asOf && query.asOf < validTo)
}

export function replyMatches(reply, expected, query, route) {
  if (!reply || !terminalStatuses.includes(reply.status)
    || Object.keys(expected).some(key => reply[key] !== expected[key])
    || !Number.isSafeInteger(reply.runtimeRequestId) || reply.runtimeRequestId < 1
    || !sameRoute(reply.route, route)
    || reply.scope?.userId !== query.userId || reply.scope?.characterId !== query.characterId
    || reply.scope?.mode !== query.scopeMode || reply.view?.lane !== query.lane
    || JSON.stringify(reply.view.states) !== JSON.stringify(query.states)
    || ['asOf', 'before', 'after'].some(key => reply.view[key] !== query[key])
    || !Array.isArray(reply.candidates) || reply.candidates.length > 3 * query.topK) {
    return false
  }
  if (reply.status !== 'ok')
    return reply.candidates.length === 0
  const keys = new Set()
  for (const candidate of reply.candidates) {
    if (!candidate || typeof candidate.id !== 'string' || !candidate.id.length || Buffer.byteLength(candidate.id) > 128
      || !Number.isSafeInteger(candidate.revision) || candidate.revision < 1
      || !inScope(candidate.scope, query) || !inView(candidate, query)
      || Object.keys(expected).some(key => !['contract', 'queryId'].includes(key) && candidate[key] !== expected[key])
      || candidate.runtimeRequestId !== reply.runtimeRequestId
      || !channels.some(channel => Number.isFinite(candidate[channel]))) {
      return false
    }
    for (const channel of channels) {
      const score = candidate[channel]
      const rank = candidate.ranks?.[channel]
      if (score === undefined && rank === undefined)
        continue
      if (!Number.isFinite(score) || !Number.isInteger(rank) || rank < 1 || rank > query.topK)
        return false
    }
    const key = recordKey(candidate)
    if (keys.has(key))
      return false
    keys.add(key)
  }
  return true
}

export const reasons = {
  no_recall_intent: 'intentional-abstention',
  ambiguous_reference: 'ambiguous',
  ambiguous_association: 'ambiguous',
  invalid_input: 'invalid-scope',
  invalid_request_identity: 'invalid-scope',
  unauthorized: 'restricted',
  unauthorized_view: 'restricted',
  query_ineligible: 'restricted',
  unavailable: 'worker-unavailable',
  invalid_runtime_reply: 'internal-failure',
  hydration_unavailable: 'stale-revision',
  stale: 'stale-revision',
  source_invalidated: 'stale-revision',
  route_changed: 'route-invalidation',
  tokenizer_unavailable: 'token-authority-unavailable',
  tokenizer_changed: 'token-authority-unavailable',
  counting_failed: 'token-authority-unavailable',
  serialization_denied: 'final-egress-unavailable',
  deadline: 'deadline',
  overload: 'overload',
  cancelled: 'cancelled',
  error: 'internal-failure',
}
