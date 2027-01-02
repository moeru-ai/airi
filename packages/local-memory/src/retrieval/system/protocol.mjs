import * as v from 'valibot'

const id = v.pipe(v.string(), v.nonEmpty(), v.maxBytes(128))
const scope = v.object({ id, userId: id, characterId: v.nullable(id) })
const instant = v.pipe(v.number(), v.safeInteger(), v.minValue(-8640000000000000), v.maxValue(8640000000000000))
const epoch = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
const history = v.pipe(v.array(v.picklist(['closed', 'superseded', 'contested'])), v.check(states => new Set(states).size === states.length))
const lease = v.object({
  userId: id,
  characterId: v.nullable(id),
  provider: id,
  locality: v.picklist(['local', 'cloud']),
  policyEpoch: epoch,
  deletionEpoch: epoch,
  grantId: id,
  memoryAllowed: v.literal(true),
  allowUserGlobal: v.boolean(),
  historicalStates: v.optional(history, () => []),
})

export function historyPolicy(value) {
  const parsed = v.safeParse(history, value)
  if (!parsed.success)
    throw new RangeError('invalid_historical_states')
  return parsed.output.sort()
}

export function normalizeQuery(query, permitted) {
  const key = v.parse(scope, query)
  const { scopeMode, lane } = query
  const topK = query.topK ?? 16
  if (!['global', 'exact', 'both'].includes(scopeMode)
    || (scopeMode === 'global' ? key.characterId !== null : key.characterId === null)) {
    throw new RangeError('invalid_scope_mode')
  }
  if (!Number.isInteger(topK) || topK < 1 || topK > 32)
    throw new RangeError('invalid_topK')
  const base = { ...key, scopeMode, lane, topK, text: v.parse(v.pipe(v.string(), v.nonEmpty(), v.maxBytes(8192)), query.text) }
  if (lane === 'active') {
    if (query.states !== undefined || query.after !== undefined || query.before !== undefined)
      throw new RangeError('active_lane_requires_instant')
    return { ...base, states: ['active'], asOf: v.parse(instant, query.asOf) }
  }
  if (lane !== 'historical')
    throw new RangeError('invalid_retrieval_lane')
  const states = historyPolicy(query.states)
  if (!states.length || states.some(state => !permitted.includes(state)))
    throw new RangeError('historical_state_not_authorized')
  if (query.asOf !== undefined) {
    if (query.after !== undefined || query.before !== undefined)
      throw new RangeError('ambiguous_historical_time')
    return { ...base, states, asOf: v.parse(instant, query.asOf) }
  }
  const after = v.parse(instant, query.after)
  const before = v.parse(instant, query.before)
  if (after >= before)
    throw new RangeError('invalid_query_interval')
  return { ...base, states, after, before }
}

export function normalizeRoute(route) {
  const parsed = v.safeParse(lease, route)
  if (!parsed.success)
    throw new RangeError('route_lease_denied')
  parsed.output.historicalStates.sort()
  return parsed.output
}

export function allowsQuery(route, query) {
  return route.userId === query.userId && (query.scopeMode === 'global' || route.characterId === query.characterId)
    && (query.scopeMode === 'exact' || route.allowUserGlobal)
    && (query.lane === 'active' || query.states.every(state => route.historicalStates.includes(state)))
}
