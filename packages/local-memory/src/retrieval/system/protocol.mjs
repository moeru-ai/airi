import { Buffer } from 'node:buffer'

const historical = ['closed', 'superseded', 'contested']
const lifecycle = new Set(['active', ...historical, 'quarantined', 'pending_deletion'])
const maxTime = 8640000000000000

function text(value, limit) {
  if (typeof value !== 'string' || !value.length || Buffer.byteLength(value) > limit)
    throw new RangeError('invalid_string')
  return value
}
function scope(entry) {
  return { id: text(entry.id, 128), userId: text(entry.userId, 128), characterId: entry.characterId === null ? null : text(entry.characterId, 128) }
}
function instant(value) {
  if (!Number.isSafeInteger(value) || Math.abs(value) > maxTime)
    throw new RangeError('invalid_timestamp')
  return value
}
function revision(value) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError('invalid_revision')
  return value
}
export function historyPolicy(value) {
  if (!Array.isArray(value) || value.some(state => !historical.includes(state)) || new Set(value).size !== value.length)
    throw new RangeError('invalid_historical_states')
  return [...value].sort()
}
export function normalizeRemoval(entry) {
  return { ...scope(entry), revision: revision(entry.revision), remove: true }
}
export function normalizeDocument(entry, permitted) {
  const key = normalizeRemoval(entry)
  const { sensitivity, state } = entry
  if (!lifecycle.has(state) || !['normal', 'sensitive', 'unknown'].includes(sensitivity))
    throw new RangeError('explicit_admission_required')
  if (sensitivity !== 'normal' || (state !== 'active' && !permitted.includes(state)))
    return key
  const aliases = entry.aliases ?? []
  const metadata = entry.metadata ?? {}
  if (!Array.isArray(aliases) || aliases.length > 8 || typeof metadata !== 'object' || Array.isArray(metadata))
    throw new RangeError('invalid_document')
  const validFrom = entry.validFrom === undefined ? undefined : instant(entry.validFrom)
  const validTo = entry.validTo === undefined ? undefined : instant(entry.validTo)
  if (validFrom >= validTo || (state !== 'active' && (validTo === undefined || validFrom === undefined)))
    throw new RangeError('invalid_interval')
  return { ...key, remove: false, state, text: text(entry.text, 8192), aliases: aliases.map(alias => text(alias, 128)), metadata: JSON.parse(text(JSON.stringify(metadata), 4096)), validFrom, validTo }
}
export function normalizeQuery(query, permitted) {
  const key = scope(query)
  const { scopeMode, lane } = query
  const topK = query.topK ?? 16
  if (!['global', 'exact', 'both'].includes(scopeMode)
    || (scopeMode === 'global' ? key.characterId !== null : key.characterId === null)) {
    throw new RangeError('invalid_scope_mode')
  }
  if (!Number.isInteger(topK) || topK < 1 || topK > 32)
    throw new RangeError('invalid_topK')
  const base = { ...key, scopeMode, lane, topK, text: text(query.text, 8192) }
  if (lane === 'active') {
    if (query.states !== undefined || query.after !== undefined || query.before !== undefined)
      throw new RangeError('active_lane_requires_instant')
    return { ...base, states: ['active'], asOf: instant(query.asOf) }
  }
  if (lane !== 'historical')
    throw new RangeError('invalid_retrieval_lane')
  const states = historyPolicy(query.states)
  if (!states.length || states.some(state => !permitted.includes(state)))
    throw new RangeError('historical_state_not_authorized')
  if (query.asOf !== undefined) {
    if (query.after !== undefined || query.before !== undefined)
      throw new RangeError('ambiguous_historical_time')
    return { ...base, states, asOf: instant(query.asOf) }
  }
  const after = instant(query.after)
  const before = instant(query.before)
  if (after >= before)
    throw new RangeError('invalid_query_interval')
  return { ...base, states, after, before }
}

export function normalizeRoute(route) {
  if (!route || route.memoryAllowed !== true || !['local', 'cloud'].includes(route.locality)
    || typeof route.allowUserGlobal !== 'boolean' || !Number.isSafeInteger(route.policyEpoch)
    || !Number.isSafeInteger(route.deletionEpoch) || route.policyEpoch < 0 || route.deletionEpoch < 0) {
    throw new RangeError('route_lease_denied')
  }
  return {
    userId: text(route.userId, 128),
    characterId: route.characterId === null ? null : text(route.characterId, 128),
    provider: text(route.provider, 128),
    locality: route.locality,
    policyEpoch: route.policyEpoch,
    deletionEpoch: route.deletionEpoch,
    grantId: text(route.grantId, 128),
    memoryAllowed: true,
    allowUserGlobal: route.allowUserGlobal,
    historicalStates: historyPolicy(route.historicalStates ?? []),
  }
}

export function allowsQuery(route, query) {
  return route.userId === query.userId && (query.scopeMode === 'global' || route.characterId === query.characterId)
    && (query.scopeMode === 'exact' || route.allowUserGlobal)
    && (query.lane === 'active' || query.states.every(state => route.historicalStates.includes(state)))
}
